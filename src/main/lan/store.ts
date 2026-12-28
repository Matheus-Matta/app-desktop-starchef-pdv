/**
 * Os eventos da rede da loja (tabela `lan_events`): cada lançamento ou cancelamento de comanda de cada caixa, com o
 * estado — `local` (salvo naquele caixa), `cloud` (o StarChef já recebeu) ou `removed` (saiu antes de chegar lá).
 * (origem, seq) é a operação; `rev` cresce a cada mudança e é o cursor que os colegas pedem ("me dê o que a origem X
 * tem depois da rev N"). Cada evento vai assinado pela origem: um colega pode repassar o de outro (recuperação de
 * pares) sem poder inventar nada em nome dele.
 *
 * As operações deste caixa nascem da fila do StarChef (`sync_outbox`, `command.items` e `command.void`): a rede não
 * cria fila nova, só conta aos colegas o que já está nela.
 */
import type { KeyObject } from "node:crypto";

import type { Handle } from "../database/index.ts";
import { nowIso } from "../services/common.ts";
import { signObject, verifyObject } from "./channel.ts";

export type LanState = "local" | "cloud" | "removed";
export type LanEvent = { origin: string; seq: number; rev: number; type: "items" | "void"; command: string; item: string; payload: Record<string, unknown>; state: LanState; at: string; sig: string };
type Row = Omit<LanEvent, "payload"> & { payload: string };

/** Até onde a rede olha para trás (loja sem internet por dias ainda vê e cobra o que lançou). */
const WINDOW_MS = 7 * 86_400_000;
/** Maior que a janela: a limpeza nunca apaga um evento que a captura pegaria de novo. */
const KEEP_MS = 8 * 86_400_000;
const STATES: LanState[] = ["local", "cloud", "removed"];

const setting = (h: Handle, key: string) => (h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(key) as { v: string } | undefined)?.v ?? null;
const put = (h: Handle, key: string, value: string) =>
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(key, value, nowIso());

/** A instalação deste caixa na rede (gravada ao ligar a rede nesta loja). */
export const selfOf = (h: Handle) => setting(h, "lan.self");

/**
 * O próximo número das operações deste caixa na rede: cresce sempre, também depois de um backup antigo restaurado
 * (o contador do banco voltaria atrás e os colegas, que já têm aqueles números, ignorariam os lançamentos novos). Por
 * isso nunca fica abaixo do relógio em milissegundos.
 */
function next(h: Handle): number {
  const n = Math.max(Number(setting(h, "lan.counter") ?? "0") + 1, Date.now());
  put(h, "lan.counter", String(n));
  return n;
}

const signed = (e: Omit<LanEvent, "sig">) => ({ origin: e.origin, seq: e.seq, rev: e.rev, type: e.type, command: e.command, item: e.item, payload: e.payload, state: e.state, at: e.at });
const toEvent = (r: Row): LanEvent => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> });

/** O que vai aos colegas de cada operação da fila (sem nada além do que a comanda mostra). */
function payloadOf(type: string, raw: string, operator: string | null, by: string): { type: "items" | "void"; item: string; payload: Record<string, unknown> } | null {
  let p: Record<string, unknown>;
  try { p = JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
  if (type === "command.items") {
    const i = p.item as Record<string, unknown> | undefined, w = p.weighing as Record<string, unknown> | undefined;
    if (!i || typeof i.id !== "string") return null;
    // operador e opções: quem cobrar num caixa sem internet repassa ao StarChef igual ao original (`closing.ts`)
    return { type: "items", item: i.id, payload: { id: i.id, productId: i.productId, description: i.description, unit: i.unit, qtyMilli: i.qtyMilli, unitCents: i.unitCents, note: i.note ?? "",
      options: i.options ?? null, operator: operator ?? null, ...(by ? { by: by.slice(0, 60) } : {}), ...(w ? { weighing: { grams: w.grams } } : {}) } };
  }
  if (type === "command.void" && typeof p.itemId === "string") return { type: "void", item: p.itemId, payload: { itemId: p.itemId } };
  return null;
}

/**
 * Transforma as operações novas (e as que mudaram de estado) da fila deste caixa em eventos assinados. Devolve os
 * eventos novos ou mudados, para mandar já aos colegas conectados.
 */
export function captureOwn(h: Handle, me: { id: string; key: KeyObject }, now = Date.now(), nameOf: (operator: string) => string = () => ""): LanEvent[] {
  if (!h.raw.open) return [];
  if (selfOf(h) !== me.id) put(h, "lan.self", me.id);
  const out: LanEvent[] = [];
  h.raw.transaction(() => {
    const since = new Date(now - WINDOW_MS).toISOString();
    // A cada 2 s: pelo tipo e pela data (índice da migração 24), e o corpo só é lido de quem ainda não virou evento. Pelo
    // tipo sozinho vinham todos os lançamentos de comanda já feitos (550 mil num restaurante de um ano): 170 ms a cada 2 s.
    const fresh = h.raw.prepare(`SELECT o.id, o.event_type t, o.entity_id c, o.payload p, o.status s, coalesce(o.failure_reason,'') f, o.created_at at, o.operator_id op FROM sync_outbox o INDEXED BY ix_outbox_type_created
      WHERE o.event_type IN ('command.items','command.void') AND o.created_at >= ?
      AND CASE WHEN EXISTS (SELECT 1 FROM lan_events e WHERE e.ref = o.id) THEN 0 ELSE json_extract(o.payload,'$.delegated') IS NULL END
      ORDER BY o.seq LIMIT 500`).all(since) as { id: string; t: string; c: string; p: string; s: string; f: string; at: string; op: string | null }[];
    const insert = h.raw.prepare("INSERT INTO lan_events (origin,seq,rev,type,command,item,payload,state,at,sig,received_at,ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const r of fresh) {
      const p = payloadOf(r.t, r.p, r.op, r.op ? nameOf(r.op) : "");
      if (!p) continue;
      const n = next(h), state: LanState = r.s === "sent" ? (r.f.startsWith("Descartado:") ? "removed" : "cloud") : "local";
      const e = { origin: me.id, seq: n, rev: n, type: p.type, command: r.c, item: p.item, payload: p.payload, state, at: r.at };
      const sig = signObject(signed(e), me.key);
      insert.run(e.origin, e.seq, e.rev, e.type, e.command, e.item, JSON.stringify(e.payload), e.state, e.at, sig, nowIso(), r.id);
      out.push({ ...e, sig });
    }
    // Mudou de estado na fila: chegou ao StarChef, foi descartada na F9, ou saiu da fila (lançamento cancelado antes de ir).
    const open = h.raw.prepare(`SELECT e.*, o.status s, coalesce(o.failure_reason,'') f, o.id oid FROM lan_events e LEFT JOIN sync_outbox o ON o.id = e.ref
      WHERE e.origin = ? AND e.state = 'local' AND e.ref IS NOT NULL`).all(me.id) as (Row & { s: string | null; f: string; oid: string | null })[];
    // received_at = quando este caixa soube do estado (o "chegou à nuvem" vale de quando: `cloudClosed`)
    const update = h.raw.prepare("UPDATE lan_events SET state=?, rev=?, sig=?, received_at=? WHERE origin=? AND seq=?");
    for (const r of open) {
      const state: LanState | null = !r.oid ? "removed" : r.s === "sent" ? (r.f.startsWith("Descartado:") ? "removed" : "cloud") : null;
      if (!state) continue;
      const e = { ...toEvent(r), rev: next(h), state };
      const sig = signObject(signed(e), me.key);
      update.run(state, e.rev, sig, nowIso(), e.origin, e.seq);
      out.push({ ...signed(e), sig } as LanEvent);
    }
  })();
  return out;
}

/**
 * Os cursores SEGUROS deste caixa: para cada origem, até que rev ele tem TUDO (a versão mais nova de cada operação
 * com rev até ali). Evento que chega empurrado ou repassado entra, mas não avança o cursor — senão um colega que
 * perdeu os eventos 5 a 9 e repassou o 10 faria este caixa achar que tem até o 10 e nunca mais pedir os do meio. O
 * cursor avança pela resposta a um pedido: da própria origem, ou de um colega que garante ter tudo até ali (`safe`).
 */
export function cursors(h: Handle): Record<string, number> {
  let safe: Record<string, number> = {};
  try { safe = JSON.parse(setting(h, "lan.safe") ?? "{}") as Record<string, number>; } catch { /* recomeça do zero */ }
  const self = selfOf(h);
  if (self) safe[self] = Number(setting(h, "lan.counter") ?? "0"); // de si mesmo, este caixa tem tudo
  return safe;
}

/** Avança o cursor seguro de uma origem (nunca volta). */
export function advance(h: Handle, origin: string, to: number) {
  if (!h.raw.open || origin === selfOf(h) || !Number.isSafeInteger(to)) return;
  const now = cursors(h);
  if ((now[origin] ?? 0) >= to) return;
  delete now[selfOf(h) ?? ""];
  put(h, "lan.safe", JSON.stringify({ ...now, [origin]: to }));
}

/**
 * O que o colega ainda não tem (por origem, depois do cursor seguro dele), até `limit` eventos, e até onde a resposta
 * garante completude para cada origem enviada (`safe`): esgotou o que há depois do cursor, vale o cursor seguro deste
 * caixa; parou no limite, vale a última rev mandada (se dentro do cursor seguro deste caixa).
 */
export function eventsSince(h: Handle, theirs: Record<string, number>, limit = 200, known?: Set<string>): { events: LanEvent[]; safe: Record<string, number>; more: boolean } {
  const out: LanEvent[] = [], safe: Record<string, number> = {}, mine = cursors(h);
  let more = false;
  const q = h.raw.prepare("SELECT origin, seq, rev, type, command, item, payload, state, at, sig FROM lan_events WHERE origin=? AND rev>? ORDER BY rev LIMIT ?");
  const origins = new Set([...(h.raw.prepare("SELECT DISTINCT origin o FROM lan_events").all() as { o: string }[]).map((r) => r.o), ...Object.keys(mine)]);
  for (const o of [...origins].sort()) {
    if (known && !known.has(o)) continue; // caixa que o colega não conhece (revogado, trocado): ele recusaria tudo
    const room = limit - out.length;
    if (room <= 0) { more = true; break; }
    const after = Number.isSafeInteger(theirs[o]) ? theirs[o]! : 0, mineSafe = mine[o] ?? 0;
    const rows = (q.all(o, after, room) as (Omit<LanEvent, "payload"> & { payload: string })[]).map((r) => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> }));
    out.push(...rows);
    if (rows.length < room) { if (mineSafe > after) safe[o] = mineSafe; }
    else { more = true; const last = rows.at(-1)!.rev; if (Math.min(last, mineSafe) > after) safe[o] = Math.min(last, mineSafe); }
  }
  return { events: out, safe, more };
}

/**
 * Guarda os eventos que chegaram de um colega. Só de origem conhecida, com a assinatura dela conferida e mais novos
 * que o que já há; o estado só anda para frente. Devolve os aceitos (para repassar aos outros colegas).
 */
export function acceptRemote(h: Handle, events: unknown, keyOf: (origin: string) => KeyObject | null, rejected?: Set<string>): LanEvent[] {
  if (!Array.isArray(events) || !h.raw.open) return [];
  const self = selfOf(h), out: LanEvent[] = [];
  const get = h.raw.prepare("SELECT rev, state FROM lan_events WHERE origin=? AND seq=?");
  const upsert = h.raw.prepare(`INSERT INTO lan_events (origin,seq,rev,type,command,item,payload,state,at,sig,received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(origin, seq) DO UPDATE SET rev=excluded.rev, state=excluded.state, sig=excluded.sig, received_at=excluded.received_at`);
  h.raw.transaction(() => {
    for (const raw of events.slice(0, 1000) as Record<string, unknown>[]) {
      const e = raw as LanEvent;
      if (!e || typeof e.origin !== "string" || e.origin === self || !Number.isSafeInteger(e.seq) || !Number.isSafeInteger(e.rev) || (e.type !== "items" && e.type !== "void")
        || typeof e.command !== "string" || typeof e.item !== "string" || !e.payload || typeof e.payload !== "object" || !STATES.includes(e.state) || typeof e.at !== "string" || typeof e.sig !== "string") continue;
      const key = keyOf(e.origin);
      if (!key || !verifyObject(signed(e), e.sig, key)) { rejected?.add(e.origin); continue; }
      const had = get.get(e.origin, e.seq) as { rev: number; state: LanState } | undefined;
      if (had && (had.rev >= e.rev || STATES.indexOf(e.state) < STATES.indexOf(had.state))) continue;
      upsert.run(e.origin, e.seq, e.rev, e.type, e.command, e.item, JSON.stringify(e.payload), e.state, e.at, e.sig, nowIso());
      out.push(e);
    }
  })();
  return out;
}

export type PeerItem = { id: string; productId: string; description: string; unit: "UN" | "KG"; qtyMilli: number; unitCents: number; note: string; origin: string; state: "local" | "cloud"; at: string; /** Nome de quem lançou ("" se o caixa não mandou). */ by: string };

/** Os itens que OUTROS caixas lançaram nesta comanda (e não foram cancelados em caixa nenhum). */
export function peerItems(h: Handle, command: string): PeerItem[] {
  const self = selfOf(h);
  if (!self || !h.raw.open) return [];
  const rows = h.raw.prepare("SELECT origin, type, item, payload, state, at FROM lan_events WHERE command=? AND state<>'removed'").all(command) as { origin: string; type: string; item: string; payload: string; state: "local" | "cloud"; at: string }[];
  const voided = new Set(rows.filter((r) => r.type === "void").map((r) => r.item));
  return rows.filter((r) => r.type === "items" && r.origin !== self && !voided.has(r.item)).map((r) => {
    const p = JSON.parse(r.payload) as Record<string, unknown>;
    return { id: r.item, productId: String(p.productId ?? ""), description: String(p.description ?? ""), unit: p.unit === "KG" ? "KG" : "UN", qtyMilli: Number(p.qtyMilli) || 0,
      unitCents: Number(p.unitCents) || 0, note: String(p.note ?? ""), origin: r.origin, state: r.state, at: r.at, by: typeof p.by === "string" ? p.by.slice(0, 60) : "" };
  });
}

/**
 * Itens cancelados nesta comanda em OUTRO caixa (a cópia do StarChef daqui pode ainda trazê-los). O aviso "fechado no
 * StarChef" não conta aqui: contra a lista que veio do próprio StarChef vale a lista (a venda que fechou pode ter sido
 * cancelada e os itens reabertos) — ele só tira da conta o que existe apenas na rede (`peerItems`).
 */
export function voidedByPeers(h: Handle, command: string): Set<string> {
  const self = selfOf(h);
  if (!self || !h.raw.open) return new Set();
  return new Set((h.raw.prepare(`SELECT item FROM lan_events WHERE command=? AND type='void' AND state<>'removed' AND origin<>?
    AND coalesce(json_extract(payload,'$.reason'),'') <> 'fechado no StarChef'`).all(command, self) as { item: string }[]).map((r) => r.item));
}

/**
 * As vezes de cada comanda que a limpeza tirou deste caixa, em faixas [de, até]. Ele não as pede de novo aos colegas:
 * sem isto cada reserva trazia de volta o que foi limpo, um caixa reensinava o outro e o histórico nunca saía.
 */
export function prunedSlots(h: Handle, command: string): [number, number][] {
  try {
    const v = JSON.parse(setting(h, `lan.pruned:${command}`) ?? "[]") as unknown;
    return Array.isArray(v) ? (v.filter((r) => Array.isArray(r) && Number.isSafeInteger(r[0]) && Number.isSafeInteger(r[1])) as [number, number][]) : [];
  } catch { return []; }
}
function addRanges(list: [number, number][], ks: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...list, ...ks.map((k) => [k, k] as [number, number])].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}

/**
 * As vezes de comanda terminadas há mais de 30 dias. Sai a vez INTEIRA (reserva, desfecho e reabertura juntos: só a
 * reserva fora faria a mesma vez ser reusada já "paga"); fica a última de cada comanda (o número da vez nunca volta) e
 * a que ainda tem um lançamento aqui — o do PC que quebrou fica `local` para sempre e, sem a vez que o cobrou, voltaria
 * a aparecer em aberto para o próximo cliente do cartão.
 */
function pruneSlots(h: Handle, before: string) {
  const old = h.raw.prepare("SELECT DISTINCT command c FROM lan_paxos WHERE updated_at < ?").all(before) as { c: string }[];
  const has = h.raw.prepare("SELECT 1 FROM lan_events WHERE command=? AND item=? LIMIT 1"), del = h.raw.prepare("DELETE FROM lan_paxos WHERE key=?");
  h.raw.transaction(() => {
    for (const { c } of old) {
      const by = new Map<number, { key: string; decided: string | null; updated_at: string }[]>();
      for (const r of h.raw.prepare("SELECT key, decided, updated_at FROM lan_paxos WHERE command=?").all(c) as { key: string; decided: string | null; updated_at: string }[]) {
        const k = Number(r.key.split(":").at(-1));
        by.set(k, [...(by.get(k) ?? []), r]);
      }
      const top = Math.max(...by.keys()), gone: number[] = [];
      for (const [k, rows] of by) {
        const res = rows.find((r) => r.key.startsWith("res:") && r.decided), out = rows.find((r) => r.key.startsWith("out:") && r.decided);
        if (k === top || !res || !out || rows.some((r) => r.updated_at >= before)) continue;
        let items: { item: string }[] = [];
        try { items = (JSON.parse(res.decided!) as { items: { item: string }[] }).items ?? []; } catch { continue; }
        if (!items.some((i) => has.get(c, i.item))) { for (const r of rows) del.run(r.key); gone.push(k); }
      }
      if (gone.length) put(h, `lan.pruned:${c}`, JSON.stringify(addRanges(prunedSlots(h, c), gone)));
    }
  })();
}

/** Limpa o que passou da janela (o StarChef já tem, ou a operação morreu). */
export function prune(h: Handle, now = Date.now()) {
  if (!h.raw.open) return;
  h.raw.prepare("DELETE FROM lan_events WHERE at < ? AND state <> 'local'").run(new Date(now - KEEP_MS).toISOString());
  pruneSlots(h, new Date(now - 30 * 86_400_000).toISOString());
  h.raw.prepare("DELETE FROM lan_acks WHERE NOT EXISTS (SELECT 1 FROM lan_events e WHERE e.origin = lan_acks.origin AND e.seq = lan_acks.seq)").run();
}

/**
 * A comanda veio do StarChef sem itens que a rede da loja sabia estarem LÁ antes desta leitura começar: foram fechados
 * na nuvem (pagos pelo app do garçom, pela web ou por um PDV sem a rede; ou cancelados). Fica anotado para o nó deste
 * caixa avisar o grupo (`publishCloudClosed`) — senão continuariam "em aberto" na rede, e um caixa sem internet
 * cobraria do próximo cliente do cartão. Só conta o que já estava na nuvem antes de `startedAt`: o que chegou lá
 * durante a leitura pode simplesmente não ter entrado nela.
 */
export function cloudClosed(h: Handle, command: string, fetched: Set<string>, startedAt: string) {
  if (!h.raw.open || !selfOf(h)) return;
  const rows = h.raw.prepare("SELECT item, type FROM lan_events WHERE command=? AND state<>'removed'").all(command) as { item: string; type: string }[];
  const voided = new Set(rows.filter((r) => r.type === "void").map((r) => r.item));
  const gone = (h.raw.prepare("SELECT DISTINCT item FROM lan_events WHERE command=? AND type='items' AND state='cloud' AND received_at < ?").all(command, startedAt) as { item: string }[])
    .map((r) => r.item).filter((i) => !fetched.has(i) && !voided.has(i));
  if (!gone.length) return;
  const raw = setting(h, "lan.cloudclosed");
  let list: { command: string; item: string }[] = [];
  try { list = raw ? (JSON.parse(raw) as typeof list) : []; } catch { /* recomeça */ }
  for (const item of gone) if (!list.some((x) => x.command === command && x.item === item)) list.push({ command, item });
  put(h, "lan.cloudclosed", JSON.stringify(list.slice(-500)));
}

/**
 * Os itens desta comanda que ESTE caixa já viu fechados no StarChef e ainda vai avisar ao grupo (`publishCloudClosed`, na
 * próxima captura). Contam como fechados desde já: senão a leitura que percebeu mostrava o item de volta "de um colega",
 * pedindo reserva, e a reserva feita antes do aviso o levaria para ser cobrado de novo.
 */
export function closedInCloud(h: Handle, command: string): Set<string> {
  const raw = h.raw.open ? setting(h, "lan.cloudclosed") : null;
  try { return new Set((raw ? (JSON.parse(raw) as { command: string; item: string }[]) : []).filter((x) => x.command === command).map((x) => x.item)); } catch { return new Set(); }
}

/** Avisa o grupo (eventos assinados por este caixa, como um cancelamento) dos itens fechados na nuvem. */
export function publishCloudClosed(h: Handle, me: { id: string; key: KeyObject }): LanEvent[] {
  const raw = h.raw.open ? setting(h, "lan.cloudclosed") : null;
  if (!raw) return [];
  let list: { command: string; item: string }[] = [];
  try { list = JSON.parse(raw) as typeof list; } catch { /* nada */ }
  const out: LanEvent[] = [];
  h.raw.transaction(() => {
    const insert = h.raw.prepare("INSERT INTO lan_events (origin,seq,rev,type,command,item,payload,state,at,sig,received_at,ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)");
    for (const x of list) {
      const n = next(h), at = nowIso();
      const e = { origin: me.id, seq: n, rev: n, type: "void" as const, command: x.command, item: x.item, payload: { itemId: x.item, reason: "fechado no StarChef" }, state: "cloud" as LanState, at };
      const sig = signObject(signed(e), me.key);
      insert.run(e.origin, e.seq, e.rev, e.type, e.command, e.item, JSON.stringify(e.payload), e.state, e.at, sig, at);
      out.push({ ...e, sig });
    }
    h.raw.prepare("DELETE FROM settings WHERE key='lan.cloudclosed'").run();
  })();
  return out;
}
