/**
 * Fechamento da comanda entre os PDVs da loja, sem internet (doc 10, seção 8; Entrega 7).
 *
 * O que precisa ser garantido: a comanda é cobrada UMA vez, por um caixa só, com TODOS os itens que a loja confirmou —
 * mesmo com um caixa desligado ou a rede partida. Para isso, cada "vez" (k) de cada comanda tem duas decisões do grupo:
 *
 *   res:<comanda>:<k>   quem cobra a vez k (o caixa, a tentativa e o conjunto de itens que entram na cobrança)
 *   out:<comanda>:<k>   como a vez k terminou: paga (a venda) ou liberada (o caixa desistiu, ou o gerente liberou)
 *
 * Cada decisão é um Paxos de uma decisão só (prepara/promete, aceita, aprende), com maioria dos membros da loja — este
 * caixa e os colegas da lista (`peers.ts`) — e sem líder fixo: quem quer cobrar propõe. Duas maiorias sempre têm um
 * caixa em comum; por isso nunca há duas decisões diferentes para a mesma chave. O estado de quem promete e aceita fica
 * no SQLite (`lan_paxos`): reiniciar não faz esquecer uma promessa.
 *
 * Itens: um lançamento só conta para a cobrança quando a maioria o ACEITOU (`acked`). Quem promete participar de um
 * fechamento da comanda deixa de aceitar lançamento novo nela até o fechamento terminar (a "cerca"). Como quem cobra
 * junta os itens aceitos que a maioria da promessa conhece, e essa maioria cruza com a de qualquer lançamento aceito,
 * nenhum item confirmado na loja fica de fora. O que chegou durante a cobrança fica para a próxima vez da comanda (e a
 * tela marca para conferir). Promessa abandonada (quem ia cobrar caiu antes de propor) expira em 60 s.
 *
 * Pagamento: a reserva é decidida antes do pagamento. Resultado desconhecido (TEF) NÃO libera a comanda por tempo: só o
 * próprio caixa ("Liberar comanda") ou o gerente, quando o caixa que reservou não responde.
 */
import type { Handle } from "../database/index.ts";
import { nowIso } from "../services/common.ts";
import { closedInCloud, type LanEvent, prunedSlots } from "./store.ts";

/** O grupo: quem são os membros e como perguntar a cada um (o próprio caixa responde direto, sem rede). */
export type Net = {
  self: string;
  members(): string[];
  ask(member: string, body: Record<string, unknown>, ms?: number): Promise<unknown>;
  tell(body: Record<string, unknown>): void;
};

/** Promessa de quem ia cobrar e não chegou a propor: vale até isto. */
const PROMISE_MS = 60_000;
const ROUND_DIGITS = 12;

export const ballot = (round: number, node: string) => `${String(round).padStart(ROUND_DIGITS, "0")}:${node}`;
const roundOf = (b: string | null | undefined) => (b ? Number(b.slice(0, ROUND_DIGITS)) || 0 : 0);
/** Marca de promessa expirada: na mesma rodada, vale mais que qualquer caixa (o aceite atrasado de quem caiu é recusado). */
const EXPIRED = "~expirada";

type Row = { key: string; command: string; promised: string | null; promised_at: string | null; accepted: string | null; value: string | null; decided: string | null };
export type Reservation = { holder: string; attempt: string; at: string; items: { origin: string; seq: number; item: string }[] };
/** `paid`: a venda; `items`: o que ela cobrou da reserva (cobrança parcial: o resto volta a ficar em aberto). */
export type Outcome = { paid?: string; items?: string[]; /** quando a venda foi gravada */ at?: string; released?: string; forced?: boolean };

const commandOf = (key: string) => key.split(":").slice(1, -1).join(":");
const slotOf = (key: string) => Number(key.split(":").at(-1));
const parse = <T>(s: string | null): T | null => { try { return s ? (JSON.parse(s) as T) : null; } catch { return null; } };

function row(h: Handle, key: string): Row | undefined {
  return h.raw.prepare("SELECT * FROM lan_paxos WHERE key=?").get(key) as Row | undefined;
}
function save(h: Handle, key: string, patch: Partial<Row>) {
  const r = row(h, key) ?? { key, command: commandOf(key), promised: null, promised_at: null, accepted: null, value: null, decided: null };
  const n = { ...r, ...patch };
  h.raw.prepare(`INSERT INTO lan_paxos (key,command,promised,promised_at,accepted,value,decided,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET promised=excluded.promised, promised_at=excluded.promised_at, accepted=excluded.accepted, value=excluded.value, decided=excluded.decided, updated_at=excluded.updated_at`)
    .run(n.key, n.command, n.promised, n.promised_at, n.accepted, n.value, n.decided, nowIso());
}

// ---------------------------------------------------------------- o que este caixa sabe da comanda

/** As vezes da comanda que este caixa conhece, em ordem: a reserva decidida (ou em andamento) e o desfecho. */
function slots(h: Handle, command: string) {
  const rows = h.raw.prepare("SELECT * FROM lan_paxos WHERE command=?").all(command) as Row[];
  const by = new Map<number, { res?: Row; out?: Row; rea?: Row }>();
  for (const r of rows) {
    const k = slotOf(r.key), s = by.get(k) ?? {};
    if (r.key.startsWith("res:")) s.res = r; else if (r.key.startsWith("out:")) s.out = r; else if (r.key.startsWith("rea:")) s.rea = r;
    by.set(k, s);
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([k, s]) => ({ k, res: s.res, out: s.out, reservation: parse<Reservation>(s.res?.decided ?? null), outcome: parse<Outcome>(s.out?.decided ?? null),
    /** a venda desta vez foi cancelada no StarChef: os itens voltaram a ficar em aberto */ reopened: !!s.rea?.decided }));
}

/** Itens que já foram cobrados numa vez paga da comanda (não voltam a ser cobrados). */
export function paidItems(h: Handle, command: string): Set<string> {
  const out = new Set<string>();
  for (const s of slots(h, command)) {
    if (!s.reservation || !s.outcome?.paid || s.reopened) continue;
    for (const i of Array.isArray(s.outcome.items) ? s.outcome.items : s.reservation.items.map((x) => x.item)) out.add(i);
  }
  return out;
}

/**
 * Quando a última vez paga da comanda foi paga (a venda gravada; antigo: o início da reserva). O que foi lançado antes
 * disso e ficou de fora da cobrança — durante o pagamento, ou com a rede ruim — a tela manda conferir: não é do próximo
 * cliente do cartão.
 */
export function lastPaidAt(h: Handle, command: string): string | null {
  const s = slots(h, command).filter((x) => x.reservation && x.outcome?.paid && !x.reopened).at(-1);
  return s ? s.outcome!.at ?? s.reservation!.at : null;
}

/** A reserva em vigor (decidida e sem desfecho), se houver. */
export function holderOf(h: Handle, command: string): (Reservation & { slot: number }) | null {
  const s = slots(h, command).filter((x) => x.reservation && !x.outcome).at(-1);
  return s ? { ...s.reservation!, slot: s.k } : null;
}

/**
 * A cerca: este caixa prometeu (ou aceitou) uma reserva da comanda que ainda não terminou. Enquanto isso, não aceita
 * lançamento novo nela. Promessa sem aceite há mais de 60 s expira (quem ia cobrar caiu antes de propor).
 */
export function fenced(h: Handle, command: string, now = Date.now()): boolean {
  for (const s of slots(h, command)) {
    if (!s.res || s.outcome) continue;
    if (!s.res.decided && !s.res.accepted && s.res.promised && !s.res.promised.endsWith(EXPIRED) && s.res.promised_at && now - Date.parse(s.res.promised_at) > PROMISE_MS) {
      save(h, s.res.key, { promised: ballot(roundOf(s.res.promised), EXPIRED) });
      continue;
    }
    if (s.res.promised?.endsWith(EXPIRED) && !s.res.accepted && !s.res.decided) continue;
    if (s.res.promised || s.res.accepted || s.res.decided) return true;
  }
  return false;
}

/** Aceita para o grupo os lançamentos que chegaram (ou nasceram aqui), se a comanda não estiver em fechamento. */
export function ackOpen(h: Handle, events: Pick<LanEvent, "origin" | "seq" | "command">[], now = Date.now()): Pick<LanEvent, "origin" | "seq">[] {
  const out: Pick<LanEvent, "origin" | "seq">[] = [];
  const mark = h.raw.prepare("UPDATE lan_events SET acked=1 WHERE origin=? AND seq=? AND acked=0");
  for (const e of events) if (!fenced(h, e.command, now) && mark.run(e.origin, e.seq).changes) out.push({ origin: e.origin, seq: e.seq });
  return out;
}

/** Os que ficaram esperando a cerca: aceitos agora, se ela caiu. */
export function ackPending(h: Handle, now = Date.now()) {
  const rows = h.raw.prepare("SELECT origin, seq, command FROM lan_events WHERE acked=0 AND state<>'removed'").all() as Pick<LanEvent, "origin" | "seq" | "command">[];
  return ackOpen(h, rows, now);
}

/** Os lançamentos aceitos da comanda que ainda não foram cobrados: o que este caixa conta a quem vai fechar. */
export function openEvents(h: Handle, command: string): LanEvent[] {
  const paid = paidItems(h, command);
  // o "fechado no StarChef" (store.ts › publishCloudClosed) conta mesmo durante a cerca: é fato da nuvem, só tira da conta
  return (h.raw.prepare(`SELECT origin, seq, rev, type, command, item, payload, state, at, sig FROM lan_events WHERE command=? AND state<>'removed'
    AND (acked=1 OR (type='void' AND json_extract(payload,'$.reason')='fechado no StarChef'))`).all(command) as (Omit<LanEvent, "payload"> & { payload: string })[])
    .map((r) => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> })).filter((e) => !paid.has(e.item));
}

// ---------------------------------------------------------------- quem promete e aceita (cada caixa)

export function onPrepare(h: Handle, key: string, b: string, now = Date.now()) {
  const r = row(h, key);
  if (r?.decided) return { ok: false, decided: parse(r.decided) };
  if (r?.promised && b <= r.promised) return { ok: false, promised: r.promised };
  save(h, key, { promised: b, promised_at: new Date(now).toISOString() });
  return { ok: true, accepted: r?.accepted ?? null, value: parse(r?.value ?? null), ...(key.startsWith("res:") ? { events: openEvents(h, commandOf(key)) } : {}) };
}

export function onAccept(h: Handle, key: string, b: string, value: unknown) {
  const r = row(h, key);
  if (r?.decided) return { ok: false, decided: parse(r.decided) };
  if (r?.promised && b < r.promised) return { ok: false, promised: r.promised };
  save(h, key, { promised: b, accepted: b, value: JSON.stringify(value) });
  return { ok: true };
}

/** Aprendeu uma decisão do grupo. A mesma chave nunca muda de valor; outro valor seria um defeito (fica registrado). */
export function onLearn(h: Handle, key: string, value: unknown) {
  const r = row(h, key), v = JSON.stringify(value);
  if (r?.decided && r.decided !== v) { console.error(`[rede] decisão divergente em ${key}`); return; }
  if (!r?.decided) save(h, key, { decided: v });
}

/** O que este caixa sabe que foi decidido (para o colega que esteve fora). */
export function decisions(h: Handle, since = Date.now() - 7 * 86_400_000) {
  return (h.raw.prepare("SELECT key, decided FROM lan_paxos WHERE decided IS NOT NULL AND updated_at >= ?").all(new Date(since).toISOString()) as { key: string; decided: string }[])
    .map((r) => ({ key: r.key, value: JSON.parse(r.decided) as unknown }));
}

/** O pedido de um colega (ou deste próprio caixa). */
export function answer(h: Handle, body: Record<string, unknown>) {
  const key = typeof body.key === "string" && /^(res|out|rea):.+:\d+$/.test(body.key) ? body.key : null;
  if (body.t === "prepare" && key && typeof body.b === "string") return onPrepare(h, key, body.b);
  if (body.t === "accept" && key && typeof body.b === "string") return onAccept(h, key, body.b, body.value);
  if (body.t === "learn" && key) { onLearn(h, key, body.value); return { ok: true }; }
  if (body.t === "slots" && typeof body.command === "string") return missing(h, body.command, body.have);
  if (body.t === "decisions" && Array.isArray(body.list)) {
    for (const d of body.list as { key?: unknown; value?: unknown }[]) if (typeof d.key === "string" && /^(res|out|rea):.+:\d+$/.test(d.key)) onLearn(h, d.key, d.value);
    return { ok: true };
  }
  // "aceitei estas operações": o caixa de origem conta quantos confirmaram ("confirmado na loja" = maioria)
  if (body.t === "acked" && typeof body.by === "string" && Array.isArray(body.list)) {
    const self = (h.raw.prepare("SELECT value v FROM settings WHERE key='lan.self'").get() as { v: string } | undefined)?.v;
    const add = h.raw.prepare("INSERT OR IGNORE INTO lan_acks (origin, seq, member) VALUES (?,?,?)");
    for (const x of body.list as { origin?: unknown; seq?: unknown }[]) if (x.origin === self && Number.isSafeInteger(x.seq)) add.run(self, x.seq, body.by);
    return { ok: true };
  }
  return null;
}

/** Operação deste caixa confirmada na loja: a maioria (contando este) aceitou. */
export function confirmedHere(h: Handle, origin: string, seq: number, members: number): boolean {
  const n = (h.raw.prepare("SELECT count(*) n FROM lan_acks WHERE origin=? AND seq=?").get(origin, seq) as { n: number }).n;
  const mine = (h.raw.prepare("SELECT acked a FROM lan_events WHERE origin=? AND seq=?").get(origin, seq) as { a: number } | undefined)?.a ? 1 : 0;
  return n + mine >= majority(members);
}

// ---------------------------------------------------------------- quem propõe

const majority = (n: number) => Math.floor(n / 2) + 1;

type Promise1 = { ok: boolean; accepted?: string | null; value?: unknown; decided?: unknown; promised?: string; events?: LanEvent[] };

/** Com a maioria já respondida, quanto ainda se espera pelos outros (o colega sem energia ainda parece conectado). */
const GRACE_MS = 250;

/**
 * Pergunta a todos e junta as respostas. Termina quando todos responderam, quando `final` reconhece uma resposta que
 * encerra o assunto, ou `GRACE_MS` depois de `enough` — quem protege o dinheiro é a maioria, não a resposta de todos.
 */
function gather<T>(net: Net, members: string[], body: Record<string, unknown>, enough: (got: T[]) => boolean, final: (r: T) => boolean = () => false): Promise<T[]> {
  return new Promise((resolve) => {
    const got: T[] = [];
    let left = members.length, timer: NodeJS.Timeout | null = null;
    const end = () => { if (timer) clearTimeout(timer); resolve([...got]); };
    for (const m of members) void net.ask(m, body).catch(() => null).then((r) => {
      left--;
      if (r) got.push(r as T);
      if (!left || (r && final(r as T))) return end();
      if (!timer && enough(got)) timer = setTimeout(end, GRACE_MS);
    });
  });
}
const isDecided = (r: Promise1) => r.decided !== undefined && r.decided !== null;

export type Decision = { decided: unknown } | { fail: "quorum" | "contention" | "open" };

/**
 * Decide `key` no grupo. `propose` monta o valor deste caixa a partir das promessas (só usado se nenhuma delas trouxer
 * valor já aceito); sem `propose`, só RECUPERA: termina a decisão de um valor que alguém já aceitou, ou desiste ("open")
 * — é o que se faz com o desfecho da cobrança de outro caixa (nunca se inventa o desfecho dele). Devolve o valor
 * decidido (que pode ser o de outro caixa), ou por que não deu: sem a maioria, ou disputa sem fim com outro caixa.
 */
export async function decide(h: Handle, net: Net, key: string, propose?: (promises: Promise1[]) => unknown): Promise<Decision> {
  const members = net.members(), need = majority(members.length);
  let round = roundOf(row(h, key)?.promised) + 1;
  for (let attempt = 0; attempt < 6; attempt++) {
    const b = ballot(round, net.self);
    const p1 = await gather<Promise1>(net, members, { t: "prepare", key, b }, (g) => g.filter((r) => r.ok).length >= need, isDecided);
    const done = p1.find(isDecided);
    if (done) { onLearn(h, key, done.decided); return { decided: done.decided }; }
    const ok = p1.filter((r) => r.ok);
    if (ok.length < need) {
      if (p1.length < need) return { fail: "quorum" }; // sem a maioria dos caixas: não há o que tentar
      round = Math.max(...p1.map((r) => roundOf(r.promised)), round) + 1;
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 40) * (attempt + 1))); // dois propondo juntos: um espera
      continue;
    }
    const prior = ok.filter((r) => r.accepted).sort((a, c) => (a.accepted! < c.accepted! ? 1 : -1))[0];
    if (!prior && !propose) return { fail: "open" };
    const value = prior ? prior.value : propose!(ok);
    const p2 = await gather<Promise1>(net, members, { t: "accept", key, b, value }, (g) => g.filter((r) => r.ok).length >= need, isDecided);
    const decidedByOther = p2.find(isDecided);
    if (decidedByOther) { onLearn(h, key, decidedByOther.decided); return { decided: decidedByOther.decided }; }
    if (p2.filter((r) => r.ok).length >= need) {
      onLearn(h, key, value);
      net.tell({ t: "learn", key, value });
      return { decided: value };
    }
    if (p2.length < need) return { fail: "quorum" };
    round = Math.max(...p2.map((r) => roundOf(r.promised)), round) + 1;
  }
  return { fail: "contention" };
}

// ---------------------------------------------------------------- reservar e terminar

export type ReserveResult = { ok: true; slot: number; items: LanEvent[] } | { ok: false; reason: string; holder?: string };

/** Quantas decisões vão numa resposta (o cartão usado o mês inteiro tem centenas de vezes; o quadro da rede tem limite). */
const PAGE = 200;

/**
 * As vezes que este caixa já tem completas (reserva e desfecho), em faixas [de, até]; as reabertas que conhece; e as que a
 * limpeza tirou daqui (`pruned`), que ele não quer de volta.
 */
function complete(h: Handle, command: string): { ranges: [number, number][]; reopened: number[]; pruned: [number, number][]; reserved: number[] } {
  const ranges: [number, number][] = [], reopened: number[] = [], reserved: number[] = [];
  for (const s of slots(h, command)) {
    if (s.reopened) reopened.push(s.k);
    if (s.reservation && !s.outcome) reserved.push(s.k); // a reserva já está aqui: sem isto voltaria em toda página
    if (!s.reservation || !s.outcome) continue;
    const last = ranges.at(-1);
    if (last && last[1] === s.k - 1) last[1] = s.k; else ranges.push([s.k, s.k]);
  }
  return { ranges, reopened, pruned: prunedSlots(h, command), reserved };
}

/** O que este caixa sabe da comanda e quem perguntou (`have`) não tem: as decisões, e as chaves aceitas ainda sem decisão. */
function missing(h: Handle, command: string, have: unknown) {
  const x = (have ?? {}) as { ranges?: unknown; reopened?: unknown; pruned?: unknown; reserved?: unknown };
  const ranges = (Array.isArray(x.ranges) ? x.ranges : []) as [number, number][], reopened = new Set(Array.isArray(x.reopened) ? x.reopened : []);
  const reserved = new Set(Array.isArray(x.reserved) ? x.reserved : []);
  const pruned = (Array.isArray(x.pruned) ? x.pruned : []).filter((r): r is [number, number] => Array.isArray(r) && Number.isSafeInteger(r[0]) && Number.isSafeInteger(r[1]));
  const within = (list: [number, number][], k: number) => list.some(([a, b]) => k >= a && k <= b);
  const rows = (h.raw.prepare("SELECT key, decided FROM lan_paxos WHERE command=? AND (decided IS NOT NULL OR accepted IS NOT NULL)").all(command) as { key: string; decided: string | null }[])
    .filter((r) => { const k = slotOf(r.key); return !within(pruned, k) && (r.key.startsWith("rea:") ? !reopened.has(k) : !within(ranges, k) && !(r.key.startsWith("res:") && reserved.has(k))); })
    .sort((a, b) => slotOf(a.key) - slotOf(b.key));
  const decided = rows.filter((r) => r.decided);
  return { ok: true, decided: decided.slice(0, PAGE).map((r) => ({ key: r.key, value: parse(r.decided) })), open: rows.filter((r) => !r.decided).map((r) => r.key), more: decided.length > PAGE };
}

/**
 * Põe este caixa em dia com tudo o que o grupo decidiu sobre a comanda, antes de reservar. Quem ficou fora pode conhecer
 * a vez 5 e não a 3: sem fechar o buraco, os itens pagos na 3 pareceriam em aberto e seriam cobrados de novo. Pergunta a
 * todos; com a maioria respondendo, toda decisão tomada aparece (quem a aceitou está entre eles) — a aceita e ainda não
 * aprendida por ninguém é terminada aqui. false = sem a maioria.
 */
async function catchUp(h: Handle, net: Net, command: string): Promise<boolean> {
  type Reply = { decided?: { key: string; value: unknown }[]; open?: string[]; more?: boolean };
  const members = net.members(), open = new Set<string>();
  const valid = (key: unknown): key is string => typeof key === "string" && /^(res|out|rea):.+:\d+$/.test(key) && commandOf(key) === command;
  for (let page = 0; ; page++) {
    const have = complete(h, command);
    const replies = await gather<Reply>(net, members, { t: "slots", command, have }, (g) => g.length >= majority(members.length));
    if (replies.length < majority(members.length)) return false;
    for (const r of replies) {
      for (const d of r.decided ?? []) if (valid(d.key)) onLearn(h, d.key, d.value);
      for (const k of r.open ?? []) if (valid(k)) open.add(k);
    }
    if (!replies.some((r) => r.more)) break;
    if (page >= 50) return false; // não pode continuar com um buraco
  }
  for (const key of open) {
    if (row(h, key)?.decided) continue;
    const r = await decide(h, net, key);
    if ("fail" in r && r.fail === "quorum") return false;
  }
  return true;
}

/**
 * Reserva a comanda para este caixa cobrar (a tentativa `attempt`). Devolve os itens que entram na cobrança — os
 * aceitos pela loja e ainda não cobrados. `accept`: guarda localmente os eventos que vieram nas promessas (assinados).
 */
export async function reserve(h: Handle, net: Net, command: string, attempt: string, accept: (events: LanEvent[]) => void): Promise<ReserveResult> {
  const members = net.members(), quorum = `sem a maioria dos caixas da loja (${Math.floor(members.length / 2) + 1} de ${members.length})`;
  for (let tries = 0; tries < 8; tries++) {
    if (!(await catchUp(h, net, command))) return { ok: false, reason: quorum };
    const all = slots(h, command);
    // Toda vez anterior tem de ter desfecho conhecido AQUI: o "paga" que este caixa não aprendeu deixaria os itens dela
    // parecendo em aberto (e cobrados de novo). Recupera do grupo; não decidido em lugar nenhum = ainda em cobrança.
    const unknown = all.filter((s) => s.reservation && !s.outcome && !(s.reservation.holder === net.self && s.reservation.attempt === attempt));
    if (unknown.length) {
      const s = unknown[0]!, r = await decide(h, net, `out:${command}:${s.k}`);
      if ("decided" in r) continue;
      if (r.fail === "quorum") return { ok: false, reason: quorum };
      return { ok: false, reason: "em cobrança", holder: s.reservation!.holder };
    }
    const last = all.at(-1);
    if (last?.reservation && !last.outcome) return { ok: true, slot: last.k, items: itemsOf(h, last.reservation) }; // esta tentativa, já reservada
    // próxima vez; se a última reserva ainda não foi decidida (em andamento ou abandonada), termina de decidir ela
    const k = !last ? 1 : last.reservation ? last.k + 1 : last.k;
    const r = await decide(h, net, `res:${command}:${k}`, (promises) => {
      const events = promises.flatMap((p) => p.events ?? []);
      accept(events);
      const paid = paidItems(h, command), closed = closedInCloud(h, command);
      const voids = new Set(events.filter((e) => e.type === "void").map((e) => e.item));
      const seen = new Map<string, { origin: string; seq: number; item: string }>();
      for (const e of events) if (e.type === "items" && !voids.has(e.item) && !paid.has(e.item) && !closed.has(e.item)) seen.set(e.item, { origin: e.origin, seq: e.seq, item: e.item });
      return { holder: net.self, attempt, at: nowIso(), items: [...seen.values()] } satisfies Reservation;
    });
    if (!("decided" in r)) return { ok: false, reason: r.fail === "quorum" ? quorum : "outro caixa está reservando esta comanda agora; tente de novo" };
    const decided = r.decided as Reservation;
    if (decided.holder === net.self && decided.attempt === attempt) return { ok: true, slot: k, items: itemsOf(h, decided) };
    // a vez k é de outro caixa: a volta seguinte recupera o desfecho dela (ou diz que está em cobrança)
  }
  return { ok: false, reason: "a comanda mudou várias vezes seguidas; tente de novo" };
}

function itemsOf(h: Handle, r: Reservation): LanEvent[] {
  const q = h.raw.prepare("SELECT origin, seq, rev, type, command, item, payload, state, at, sig FROM lan_events WHERE origin=? AND seq=?");
  return r.items.map((i) => q.get(i.origin, i.seq) as (Omit<LanEvent, "payload"> & { payload: string }) | undefined).filter((x) => !!x)
    .map((x) => ({ ...x!, payload: JSON.parse(x!.payload) as Record<string, unknown> }));
}

/** Termina a vez `slot`: paga (a venda) ou liberada. Devolve o desfecho decidido (pode ser outro, se alguém chegou antes). */
export async function finish(h: Handle, net: Net, command: string, slot: number, outcome: Outcome): Promise<Outcome | null> {
  const r = await decide(h, net, `out:${command}:${slot}`, () => outcome);
  return "decided" in r ? (r.decided as Outcome) : null;
}

/** As vendas gravadas aqui cuja vez ainda não foi levada ao grupo como paga (e o desfecho, se já conhecido). */
export function unfinishedPaid(h: Handle, _self?: string): { command: string; slot: number; sale: string; items?: string[]; at?: string; known: Outcome | null }[] {
  const raw = h.raw.prepare("SELECT value v FROM settings WHERE key='lan.paying'").get() as { v: string } | undefined;
  const list = parse<{ command: string; slot: number; sale: string; items?: string[]; at?: string }[]>(raw?.v ?? null) ?? [];
  return list.map((x) => ({ ...x, known: parse<Outcome>(row(h, `out:${x.command}:${x.slot}`)?.decided ?? null) }));
}
export function rememberPaying(h: Handle, entry: { command: string; slot: number; sale: string; items?: string[]; at?: string } | null, done?: { command: string; slot: number }) {
  const raw = h.raw.prepare("SELECT value v FROM settings WHERE key='lan.paying'").get() as { v: string } | undefined;
  let list = parse<{ command: string; slot: number; sale: string; items?: string[]; at?: string }[]>(raw?.v ?? null) ?? [];
  if (entry) {
    // Duas vendas na mesma vez (a conta dividida, antes de o grupo saber da primeira): a vez termina paga com os itens das
    // duas. A segunda por cima da primeira deixaria os itens dela como não cobrados nos outros caixas.
    const before = list.find((x) => x.command === entry.command && x.slot === entry.slot && x.sale !== entry.sale);
    const both = before && { ...before, at: entry.at ?? before.at, items: before.items && entry.items ? [...new Set([...before.items, ...entry.items])] : undefined };
    list = [...list.filter((x) => !(x.command === entry.command && x.slot === entry.slot)), both || entry];
  }
  if (done) list = list.filter((x) => !(x.command === done.command && x.slot === done.slot));
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.paying',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify(list), nowIso());
}

/**
 * Os lançamentos de OUTROS caixas que esta venda cobra e que o StarChef ainda não tem: quem cobra os repassa (com o
 * id, o autor e a assinatura da origem) antes da venda, para o StarChef conhecer o item que ela cita — mesmo que o caixa
 * de origem nunca mais volte. Quando ele voltar e mandar o dele, o StarChef reconhece o mesmo id e não duplica.
 */
export function delegations(h: Handle, held: Reservation, ids: string[], self: string): { item: Record<string, unknown>; delegated: { origin: string; event: LanEvent } }[] {
  const want = new Set(ids), out: { item: Record<string, unknown>; delegated: { origin: string; event: LanEvent } }[] = [];
  for (const e of itemsOf(h, held)) {
    if (e.origin === self || !want.has(e.item) || e.state === "cloud") continue;
    const p = e.payload;
    out.push({ item: { id: e.item, productId: p.productId, description: p.description, unit: p.unit, qtyMilli: p.qtyMilli, unitCents: p.unitCents, note: p.note ?? "", options: p.options ?? null }, delegated: { origin: e.origin, event: e } });
  }
  return out;
}

/** As vezes desta comanda pagas pela venda `sale` (para reabrir quando ela for cancelada no StarChef). */
export function slotsPaidBy(h: Handle, sale: string): { command: string; slot: number }[] {
  const rows = h.raw.prepare("SELECT key, decided FROM lan_paxos WHERE key LIKE 'out:%' AND decided IS NOT NULL").all() as { key: string; decided: string }[];
  return rows.filter((r) => parse<Outcome>(r.decided)?.paid === sale).map((r) => ({ command: commandOf(r.key), slot: slotOf(r.key) }));
}

/** A venda que pagou esta vez foi cancelada: os itens dela voltam a ficar em aberto em todos os caixas. */
export async function reopen(h: Handle, net: Net, command: string, slot: number, sale: string): Promise<boolean> {
  const r = await decide(h, net, `rea:${command}:${slot}`, () => ({ reopened: sale, at: nowIso() }));
  return "decided" in r;
}

/** Comandas reservadas por este caixa e ainda sem desfecho (sair do app as deixa "em cobrança" para os colegas). */
export function heldBy(h: Handle, self: string): number {
  // Só as comandas com uma reserva sem desfecho (a bandeja pergunta a cada 20 s): ler todas as decisões de 30 dias de todas
  // as comandas levava 40 ms. O desfecho ilegível não conta como desfecho, como em `slots`.
  const commands = (h.raw.prepare(`SELECT DISTINCT r.command FROM lan_paxos r WHERE r.key LIKE 'res:%' AND r.decided IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM lan_paxos o WHERE o.key = 'out:' || substr(r.key, 5) AND json_valid(o.decided) AND o.decided <> 'null')`).all() as { command: string }[]).map((r) => r.command);
  return commands.filter((c) => holderOf(h, c)?.holder === self).length;
}
