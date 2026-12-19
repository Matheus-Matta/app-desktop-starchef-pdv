/**
 * Comandas, mesas e clientes. No StarChef v3 a comanda é um bloco de anotações COMPARTILHADO entre garçons e caixas. Cobrar
 * só online: uma cópia daqui cobraria o que outro caixa já cobrou. Sem servidor dá para LANÇAR e mandar à cozinha: cada
 * lançamento tem UUID e vai para a fila; reenviar não duplica. A venda de balcão nunca depende disto.
 */
import { randomUUID } from "node:crypto";

import type { Command, CommandItem, Customer, CustomerDetail, Table } from "../../shared/ipc.ts";
import { lineTotal } from "../../shared/money.ts";
import { configure, type ItemOptions, parseSale, type Sale, totals } from "../../shared/sale.ts";
import { type ApiClient, ApiError, OfflineError, SessionExpired } from "../backend/api.ts";
import { decimalToCents, getProduct } from "../backend/catalog.ts";
import { loadReference } from "../backend/reference.ts";
import type { Handle } from "../database/index.ts";
import { saleBody } from "../sync/body.ts";
import { audit, DomainError, enqueue, nowIso, type Q } from "./common.ts";
import { loadPeers } from "../lan/peers.ts";
import { cloudClosed, type PeerItem, peerItems, selfOf, voidedByPeers } from "../lan/store.ts";
import { confirmedHere, holderOf, lastPaidAt, paidItems } from "../lan/closing.ts";

export type Ctx = { h: Handle; api: ApiClient; operatorId: string; restaurantId: string };
type Obj = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const cents = (v: unknown) => decimalToCents(v) ?? 0;
const id = (v: unknown) => {
  const s = String(v ?? "");
  if (!/^[0-9a-f-]{32,36}$/i.test(s)) throw new DomainError("Identificador inválido.");
  return s;
};

export async function online<T>(what: Promise<T>): Promise<T> {
  try {
    return await what;
  } catch (e) {
    if (e instanceof OfflineError || e instanceof SessionExpired) throw new DomainError("Sem conexão com o StarChef: comandas, mesas e clientes precisam dele.");
    if (e instanceof ApiError) throw new DomainError(e.message);
    throw e;
  }
}
const list = async (c: Ctx, path: string) => {
  const d = (await online(c.api.request("GET", path))) as { results?: unknown };
  return (Array.isArray(d.results) ? d.results : []) as Obj[];
};

const toCommand = (r: Obj): Command => ({ id: str(r.id), number: str(r.number), code: str(r.code), occupied: r.status === "occupied", customer: str(r.customer_name), table: str(r.current_table_number) || null,
  tableId: str(r.current_table) || null, items: Number(r.pending_items) || 0, totalCents: cents(r.pending_total) });

/** "0.450" → 450. null se não for um milésimo inteiro. */
function milli(v: unknown): number | null {
  const m = /^(\d{1,6})(?:\.(\d{1,3})0*)?$/.exec(str(v));
  return m ? Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0")) : null;
}

/** Só é cobrável com um unitário que reproduza o total do servidor centavo a centavo. */
export function toItem(r: Obj): CommandItem {
  const qty = milli(r.quantity), total = cents(r.total_price);
  const addons = (Array.isArray(r.addons) ? r.addons : []) as Obj[];
  // unit_price e total_price do StarChef já incluem variação e adicionais.
  const unit = qty ? [cents(r.unit_price), Math.round((total * 1000) / qty)].find((u) => lineTotal(u, qty) === total) ?? null : null;
  return { id: str(r.id), productId: str(r.product), description: str(r.product_name) + (addons.length ? ` (${addons.map((a) => `+${str(a.addon_name)}`).join(", ")})` : ""), unit: r.pricing_unit === "kg" ? "KG" : "UN",
    qtyMilli: qty ?? 0, unitCents: unit ?? 0, totalCents: total, note: str(r.customer_note), sent: str(r.status) !== "pending", chargeable: qty !== null && qty > 0 && unit !== null && str(r.product) !== "" };
}

export const isOffline = (e: unknown) => e instanceof OfflineError || e instanceof SessionExpired;

/**
 * A OPERAÇÃO NÃO PERGUNTA NADA AO SERVIDOR. Comanda, mesa, cliente, cupom e pedido saem da cópia baixada no login, no
 * Sincronizar ou pelo canal ao vivo; o que se faz aqui vai pela fila. Rede lenta não trava o caixa: este cliente nunca
 * espera a rede, responde "sem servidor" na hora e cada serviço segue pelo caminho local (o mesmo de sem internet).
 */
export class LocalOnly extends OfflineError { constructor() { super("Operação local: o StarChef recebe pela fila."); } }
const LOCAL_API = { request: () => Promise.reject(new LocalOnly()) } as unknown as ApiClient;
export const local = <T extends Ctx>(c: T): T => ({ ...c, api: LOCAL_API });
/** A operação local de sempre (não uma queda de rede): o cupom da cozinha sai como COMANDA, não "sem conexão". */
const isLocal = (c: Ctx) => c.api === LOCAL_API;
type Queued = { id: string; productId: string; description: string; unit: "UN" | "KG"; qtyMilli: number; unitCents: number; note: string; options: ItemOptions | null };

/**
 * O que este terminal fez e vale (na fila ou já enviado): nem recusado, nem DESCARTADO na F9 (que fica `sent` com o motivo
 * "Descartado:" — o StarChef nunca o recebeu, e a comanda daqui não pode mostrá-lo como feito).
 */
const LIVE = "status<>'blocked' AND coalesce(failure_reason,'') NOT LIKE 'Descartado:%'";
/** Lançamentos daqui que o servidor ainda não confirmou, na ordem. */
function waiting(h: Handle, command: string): Queued[] {
  return (h.raw.prepare("SELECT payload p FROM sync_outbox WHERE event_type='command.items' AND entity_id=? AND status <> 'sent' ORDER BY seq").all(command) as { p: string }[]).map((r) => (JSON.parse(r.p) as { item: Queued }).item);
}
/** Itens de comanda cobrados NESTE terminal em vendas que ainda não chegaram ao StarChef: lá ainda aparecem em aberto. */
function chargedHere(h: Handle): Set<string> {
  const out = new Set<string>();
  for (const r of h.raw.prepare("SELECT payload p FROM sync_outbox WHERE event_type='sale.completed' AND status <> 'sent' AND payload LIKE '%\"command\"%'").all() as { p: string }[]) {
    try { for (const i of (JSON.parse(r.p) as { items?: { cancelled?: boolean; command?: { itemId?: string } }[] }).items ?? []) if (!i.cancelled && i.command?.itemId) out.add(i.command.itemId); } catch { /* payload ilegível: o envio acusa */ }
  }
  return out;
}
const toWaiting = (q: Queued): CommandItem => ({ id: q.id, productId: q.productId, description: q.description, unit: q.unit, qtyMilli: q.qtyMilli, unitCents: q.unitCents, totalCents: lineTotal(q.unitCents, q.qtyMilli), note: q.note, sent: false, chargeable: false, waiting: true });

/** `last`/`items`: como a comanda estava no último contato com o StarChef. Só para consultar; sem rede nada disto é cobrável. */
type Cached = { id: string; number: string; code: string; last?: Command; items?: CommandItem[]; /** quando os itens vieram do StarChef */ at?: string };
const cached = (h: Handle): Cached[] => {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key='commands.cache'").get() as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as Cached[]) : [];
};
const store = (h: Handle, all: Cached[]) => {
  if (h.raw.open) h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('commands.cache',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify(all), nowIso());
};
/** Todos os cartões da loja. Lista incompleta não substitui a guardada. */
async function fetchCommands(c: Ctx): Promise<Command[]> {
  const all = new Map<string, Command>(), startedAt = nowIso();
  for (let page = 1; ; page++) {
    const d = (await c.api.request("GET", `/commands/?${new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100", ordering: "number", page: String(page) })}`)) as { results?: Obj[]; next?: unknown };
    for (const r of Array.isArray(d.results) ? d.results : []) all.set(str(r.id), toCommand(r));
    if (!d.next) break;
    if (page === 20) return [...all.values()];
  }
  if (c.h.raw.open) {
    // livre e sem nada no StarChef (fechada pelo app do garçom, pela web...): o que a rede achava em aberto nela já não está
    for (const x of all.values()) if (!x.occupied && x.items === 0) cloudClosed(c.h, x.id, new Set(), startedAt);
    const old = new Map(cached(c.h).map((x) => [x.id, x]));
    store(c.h, [...all.values()].map((x) => {
      const o = old.get(x.id);
      const same = o?.items && o.last?.items === x.items && o.last.totalCents === x.totalCents; // mudou: os itens guardados não valem mais
      return { id: x.id, number: x.number, code: x.code, last: x, ...(same ? { items: o.items, ...(o.at ? { at: o.at } : {}) } : {}) };
    }));
  }
  return [...all.values()];
}
/** Os itens que acabaram de vir do StarChef. Comanda que ainda não estava na cópia (achada pela busca) entra nela. */
const saveItems = (h: Handle, id_: string, last: Command, items: CommandItem[]) => {
  if (!h.raw.open) return;
  const all = cached(h), at = nowIso();
  store(h, all.some((x) => x.id === id_) ? all.map((x) => (x.id === id_ ? { ...x, last, items, at } : x)) : [...all, { id: id_, number: last.number, code: last.code, last, items, at }]);
};
/** Guarda as comandas e o que há nas que estão em uso, para consultar e lançar sem rede. */
export async function refreshCommands(c: Ctx): Promise<void> {
  await fetchCommands(c);
  for (const x of c.h.raw.open ? cached(c.h).filter((y) => y.last?.occupied && !y.items).slice(0, 100) : []) {
    if (!c.h.raw.open) return;
    await commandItems(c, x.id).catch(() => undefined);
  }
}
/**
 * O que ESTE terminal lançou e a cópia do StarChef ainda não tem: na fila, ou já enviado depois que a cópia foi baixada
 * (a operação não relê a comanda; a próxima cópia, no Sincronizar ou pelo canal ao vivo, já o traz). Cancelado aqui não entra.
 */
/** Itens cancelados aqui (na fila ou já enviados): a cópia baixada antes de o cancelamento chegar lá ainda os traz. */
const voidedHere = (h: Handle, command: string) =>
  new Set((h.raw.prepare(`SELECT payload p FROM sync_outbox WHERE event_type='command.void' AND entity_id=? AND ${LIVE}`).all(command) as { p: string }[]).map((r) => (JSON.parse(r.p) as { itemId: string }).itemId));
const pendingOf = (h: Handle, x: Cached): (Queued & { up: boolean })[] => {
  const known = new Set((x.items ?? []).map((i) => i.id));
  const voided = voidedHere(h, x.id);
  return (h.raw.prepare(`SELECT payload p, status s, last_attempt_at a FROM sync_outbox WHERE event_type='command.items' AND entity_id=? AND ${LIVE} ORDER BY seq`).all(x.id) as { p: string; s: string; a: string | null }[])
    .filter((r) => r.s !== "sent" || !x.at || (r.a ?? "") >= x.at)
    .map((r) => ({ ...(JSON.parse(r.p) as { item: Queued }).item, up: r.s === "sent" }))
    .filter((q) => !known.has(q.id) && !voided.has(q.id));
};
const offlineCommand = (h: Handle, x: Cached): Command => {
  const paid = paidItems(h, x.id), gone = voidedByPeers(h, x.id), l = x.last;
  const q = pendingOf(h, x).filter((i) => !paid.has(i.id));
  // o lançado em outro caixa da loja (rede da loja) que a cópia daqui não tem também conta; o já cobrado num fechamento
  // da loja e o cancelado em outro caixa, não
  const known = new Set((x.items ?? []).map((i) => i.id)), peers = peerItems(h, x.id).filter((p) => !known.has(p.id) && !paid.has(p.id));
  const kept = x.items?.filter((i) => !paid.has(i.id) && !gone.has(i.id));
  const baseItems = kept ? kept.length : l?.items ?? 0, baseTotal = kept ? kept.reduce((a, i) => a + i.totalCents, 0) : l?.totalCents ?? 0;
  const busy = q.length > 0 || peers.length > 0 || (kept ? kept.length > 0 : l?.occupied === true);
  return { id: x.id, number: x.number, code: x.code, occupied: busy, customer: l?.customer ?? "", table: l?.table ?? null, tableId: l?.tableId ?? null,
    items: baseItems + q.length + peers.length, totalCents: baseTotal + [...q, ...peers].reduce((a, i) => a + lineTotal(i.unitCents, i.qtyMilli), 0), offline: true };
};

export async function listCommands(c: Ctx, input: { text?: unknown; occupied?: unknown }): Promise<Command[]> {
  const q = new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100", ordering: "number" });
  const text = str(input.text).trim().slice(0, 40);
  if (text) q.set("search", text);
  if (input.occupied === true) q.set("status", "occupied");
  try {
    if (!text) { const all = await fetchCommands(c); return input.occupied === true ? all.filter((x) => x.occupied) : all; }
    const d = (await c.api.request("GET", `/commands/?${q}`)) as { results?: unknown };
    return ((Array.isArray(d.results) ? d.results : []) as Obj[]).map(toCommand);
  } catch (e) {
    if (!isOffline(e)) return online(Promise.reject(e as Error));
    const all = cached(c.h).map((x) => offlineCommand(c.h, x));
    return text ? all.filter((x) => x.code === text || x.number === text) : input.occupied === true ? all.filter((x) => x.occupied) : all;
  }
}

export async function findCommand(c: Ctx, raw: unknown): Promise<Command> {
  const code = str(raw).trim().slice(0, 40);
  if (!code) throw new DomainError("Leia ou digite a comanda.");
  const found = (await listCommands(c, { text: code })).filter((x) => x.code === code || x.number === code);
  if (found.length !== 1) throw new DomainError(found.length ? `Há mais de uma comanda ${code}. Escolha na lista.` : `Comanda ${code} não encontrada.`);
  return found[0]!;
}

// ---------------------------------------------------------------- rede da loja (lan/)

const peerName = (h: Handle, origin: string) => (origin === selfOf(h) ? "este caixa (outra tentativa: libere a comanda)" : loadPeers(h).find((p) => p.id === origin)?.name ?? "outro caixa");
const fromPeer = (h: Handle, p: PeerItem): CommandItem => ({ id: p.id, productId: p.productId, description: p.description, unit: p.unit, qtyMilli: p.qtyMilli, unitCents: p.unitCents,
  totalCents: lineTotal(p.unitCents, p.qtyMilli), note: p.note, sent: false, chargeable: false, waiting: true, from: peerName(h, p.origin) });
function holdText(h: Handle, unseen: PeerItem[]): string {
  const names = [...new Set(unseen.map((p) => peerName(h, p.origin)))].join(", ");
  const one = unseen.length === 1;
  return `${one ? "Há 1 item lançado" : `Há ${unseen.length} itens lançados`} em ${names} que este caixa ainda não tem: cobre esta comanda quando ${one ? "ele chegar" : "eles chegarem"} ao StarChef (com internet) ou no caixa que lançou.`;
}

/** A loja tem colegas na rede e este caixa está sem internet: a comanda só é cobrada com a reserva do grupo. */
const groupOffline = (h: Handle) => loadPeers(h).length > 0 && (h.raw.prepare("SELECT value v FROM settings WHERE key='lan.offline'").get() as { v: string } | undefined)?.v === "1";
const since = (iso: string) => new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

/**
 * A comanda pode ser cobrada aqui com estes itens? null = sim. Não, se: outro caixa a reservou para cobrar (sem
 * internet); este caixa está sem internet com colegas na loja e não a reservou; a venda traz item fora da reserva; ou
 * outro caixa lançou nela algo que a cópia daqui não tem. `extra`: os itens que a venda traz (`sales.ts` confere ao gravar).
 */
export function lanHold(h: Handle, command: string, extra: string[] = []): string | null {
  const held = holderOf(h, command), self = selfOf(h);
  if (held && held.holder !== self) return `Comanda em cobrança em ${peerName(h, held.holder)} desde ${since(held.at)}.`;
  const cachedIds = (cached(h).find((y) => y.id === command)?.items ?? []).map((i) => i.id);
  if (held) {
    const allowed = new Set([...cachedIds, ...held.items.map((i) => i.item)]);
    return extra.some((id) => !allowed.has(id)) ? "Há item na venda que não entrou na reserva desta comanda (chegou depois dela): tire-o e cobre na próxima." : null;
  }
  if (groupOffline(h)) return "Sem internet, os caixas da loja combinam quem cobra cada comanda: reserve a comanda antes de cobrar.";
  const known = new Set([...cachedIds, ...extra]), paid = paidItems(h, command);
  const unseen = peerItems(h, command).filter((p) => !known.has(p.id) && !paid.has(p.id));
  return unseen.length ? holdText(h, unseen) : null;
}

/**
 * Junta à comanda o que outros caixas lançaram, tira o que cancelaram e o que já foi cobrado num fechamento da loja, e
 * aplica o fechamento: reservada aqui, cobra o que entrou na reserva; em outro caixa, nada; sem internet e sem reserva,
 * pede para reservar; com internet e item de outro caixa que este não tem, espera ele chegar ao StarChef.
 */
/** "Salvo neste caixa" ou "confirmado na loja" (a maioria aceitou), para o lançado aqui que o StarChef ainda não tem. */
function lanState(h: Handle, items: CommandItem[]): CommandItem[] {
  const self = selfOf(h), peers = loadPeers(h).length;
  if (!self || !peers) return items;
  const q = h.raw.prepare("SELECT seq FROM lan_events WHERE origin=? AND item=? AND type='items' AND state='local'");
  return items.map((i) => {
    if (!i.waiting || i.from) return i;
    const row = q.get(self, i.id) as { seq: number } | undefined;
    return row ? { ...i, lan: confirmedHere(h, self, row.seq, peers + 1) ? "store" as const : "local" as const } : i;
  });
}

function withPeers(h: Handle, key: string, command: Command, raw: CommandItem[]): { command: Command; items: CommandItem[] } {
  const items = lanState(h, raw);
  const gone = voidedByPeers(h, key), paid = paidItems(h, key), known = new Set(items.map((i) => i.id)), lateAt = lastPaidAt(h, key);
  const unseen = peerItems(h, key).filter((p) => !known.has(p.id) && !paid.has(p.id));
  // lançado antes do pagamento da vez anterior e fora dela: conferir (não é do próximo cliente do cartão)
  const late = new Set(unseen.filter((p) => lateAt && p.at <= lateAt).map((p) => p.id));
  let list = [...items.filter((i) => !gone.has(i.id) && !paid.has(i.id)), ...unseen.map((p) => ({ ...fromPeer(h, p), ...(late.has(p.id) ? { late: true } : {}) }))];
  const held = holderOf(h, key), self = selfOf(h);
  if (held && held.holder !== self) {
    return { command: { ...command, hold: `Comanda em cobrança em ${peerName(h, held.holder)} desde ${since(held.at)}.`, lan: { holder: peerName(h, held.holder), since: held.at } }, items: list.map((i) => ({ ...i, chargeable: false })) };
  }
  if (held) {
    const reserved = new Set(held.items.map((i) => i.item));
    // de outro caixa ou lançado aqui e ainda não no StarChef: só o que entrou na reserva (o resto fica para a próxima vez)
    list = list.map((i) => (i.from || i.waiting ? { ...i, chargeable: reserved.has(i.id) && i.qtyMilli > 0, ...(reserved.has(i.id) ? {} : { late: true }) } : i));
    return { command: { ...command, lan: { mine: true, since: held.at } }, items: list };
  }
  if (groupOffline(h)) {
    return { command: { ...command, hold: "Sem internet, os caixas da loja combinam quem cobra cada comanda: toque em Reservar para cobrar.", lan: { needsReserve: true } }, items: list.map((i) => ({ ...i, chargeable: false })) };
  }
  if (!unseen.length) return { command, items: list };
  return { command: { ...command, hold: holdText(h, unseen) }, items: list.map((i) => ({ ...i, chargeable: false })) };
}

export async function commandItems(c: Ctx, command: unknown): Promise<{ command: Command; items: CommandItem[] }> {
  const key = id(command);
  try {
    const startedAt = nowIso();
    const d = (await c.api.request("GET", `/commands/${key}/items/`)) as { command?: Obj; items?: unknown };
    const items = ((Array.isArray(d.items) ? d.items : []) as Obj[]).map(toItem), known = new Set(items.map((i) => i.id));
    cloudClosed(c.h, key, known, startedAt); // o que a rede achava em aberto e o StarChef já fechou
    const now = toCommand(d.command ?? {});
    saveItems(c.h, key, now, items);
    const paid = chargedHere(c.h);
    return withPeers(c.h, key, now, withNotes(c.h, key, [...items, ...waiting(c.h, key).filter((q) => !known.has(q.id)).map(toWaiting)]).filter((i) => !paid.has(i.id)));
  } catch (e) {
    const x = cached(c.h).find((y) => y.id === key);
    if (!isOffline(e) || !x) return online(Promise.reject(e as Error));
    // Sem rede cobra pela última cópia (e pelo lançado aqui, que vai antes da venda). Se outro caixa cobrou nesse meio-tempo,
    // o StarChef recusa a venda ao chegar e ela fica na fila (F9) com o motivo.
    const paid = chargedHere(c.h), voided = voidedHere(c.h, key);
    return withPeers(c.h, key, offlineCommand(c.h, x), withNotes(c.h, key, [...(x.items ?? []).filter((i) => !voided.has(i.id)), ...pendingOf(c.h, x).map((q) => ({ ...toWaiting(q), waiting: !q.up, chargeable: q.qtyMilli > 0 }))]).filter((i) => !paid.has(i.id)));
  }
}

/** Comanda reservada para cobrar (fechamento na loja): nada novo entra nela até a cobrança terminar (doc 10, seção 8). */
export function assertOpenForLaunch(h: Handle, command: string) {
  const held = holderOf(h, command);
  if (held) throw new DomainError(`Comanda em cobrança em ${peerName(h, held.holder)}: lance depois que a cobrança terminar (ou libere a comanda lá).`);
}

export async function launch(c: Ctx, command: unknown, input: { productId: unknown; qtyMilli: unknown; options: ItemOptions | null }): Promise<{ offline: boolean }> {
  assertOpenForLaunch(c.h, id(command));
  const p = getProduct(c.h, str(input.productId));
  if (!p) throw new DomainError("Produto não está no catálogo.");
  if (!Number.isSafeInteger(input.qtyMilli) || (input.qtyMilli as number) <= 0 || (p.unit === "UN" && (input.qtyMilli as number) % 1000 !== 0)) throw new DomainError("Quantidade inválida.");
  const o = input.options;
  if (p.requiresVariation && !o?.variationIds.length) throw new DomainError(`${p.description} exige variação.`);
  const item = randomUUID(), key = id(command), qtyMilli = input.qtyMilli as number, chosen = o ? configure(p, o) : { description: p.description, unitCents: p.unitCents };
  const q: Queued = { id: item, productId: p.id, description: chosen.description, unit: p.unit, qtyMilli, unitCents: chosen.unitCents, note: o?.note ?? "", options: o };
  let offline = false;
  try {
    await c.api.request("POST", `/commands/${key}/items/`, launchBody(q));
  } catch (e) {
    if (!isOffline(e) || !cached(c.h).some((x) => x.id === key)) return online(Promise.reject(e as Error));
    if (!c.h.raw.open) throw new DomainError("A sessão mudou. Confira a comanda antes de lançar de novo.");
    // Pode ter chegado e só a resposta se perdido: vai de novo com o MESMO UUID.
    offline = true;
    c.h.db.transaction((tx) => enqueue(tx as unknown as Q, { eventType: "command.items", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { item: q } }));
  }
  if (c.h.raw.open) audit(c.h.db as unknown as Q, offline ? "command.launch.offline" : "command.launch", "command_item", item, p.description.slice(0, 120), c.operatorId);
  return { offline };
}

export const launchBody = (q: Queued) => ({ id: q.id, product: q.productId, quantity: (q.qtyMilli / 1000).toFixed(3), ...(q.options ? { variations: q.options.variationIds, addons: q.options.addonIds } : {}), ...(q.note || q.options ? { customer_note: q.note } : {}) });

/** Observações trocadas aqui que o StarChef ainda não recebeu: item → observação. */
function notesHere(h: Handle, command: string): Map<string, string> {
  const out = new Map<string, string>();
  // Também a já enviada: a cópia daqui só é relida no Sincronizar ou pelo canal ao vivo.
  for (const r of h.raw.prepare(`SELECT payload p FROM sync_outbox WHERE event_type='command.note' AND entity_id=? AND ${LIVE} ORDER BY seq`).all(command) as { p: string }[]) {
    const p = JSON.parse(r.p) as { itemId: string; note: string };
    out.set(p.itemId, p.note);
  }
  return out;
}
/** O que este terminal fez e o StarChef ainda não sabe: observação trocada e rodada já mandada à cozinha (sai como enviado). */
const withNotes = (h: Handle, command: string, items: CommandItem[]) => {
  const n = notesHere(h, command);
  const sent = new Set((h.raw.prepare(`SELECT payload p FROM sync_outbox WHERE event_type='command.kitchen' AND entity_id=? AND ${LIVE}`).all(command) as { p: string }[]).flatMap((r) => (JSON.parse(r.p) as { itemIds?: string[] }).itemIds ?? []));
  return n.size || sent.size ? items.map((i) => ({ ...i, ...(n.has(i.id) ? { note: n.get(i.id)! } : {}), ...(sent.has(i.id) ? { sent: true } : {}) })) : items;
};

/**
 * A observação do item ("sem cebola"), só enquanto ele não foi para a cozinha. O lançamento não pergunta nada; a
 * observação vem editando a linha. Lançado aqui e ainda na fila: muda na própria fila. Sem rede: vai pela fila depois
 * do lançamento, e o cupom da cozinha impresso aqui já sai com ela.
 */
export async function editNote(c: Ctx, command: unknown, item: unknown, raw: unknown): Promise<{ offline: boolean }> {
  const key = id(command), itemId = id(item), note = str(raw).trim().slice(0, 500);
  // Já foi à cozinha — pela cópia do StarChef ou por uma rodada que ESTE terminal mandou (ainda na fila ou já enviada):
  // o cupom saiu com a observação de antes, e o StarChef recusaria a troca.
  const sentHere = (c.h.raw.prepare(`SELECT payload p FROM sync_outbox WHERE event_type='command.kitchen' AND entity_id=? AND ${LIVE}`).all(key) as { p: string }[])
    .some((r) => ((JSON.parse(r.p) as { itemIds?: string[] }).itemIds ?? []).includes(itemId));
  if (sentHere || cached(c.h).find((y) => y.id === key)?.items?.some((i) => i.id === itemId && i.sent)) throw new DomainError("Este item já foi para a cozinha: a observação não muda mais.");
  const queued = c.h.raw.prepare("SELECT id FROM sync_outbox WHERE event_type='command.items' AND entity_id=? AND status IN ('pending','failed') AND json_extract(payload,'$.item.id')=?").get(key, itemId) as { id: string } | undefined;
  if (queued) {
    c.h.raw.prepare("UPDATE sync_outbox SET payload=json_set(payload,'$.item.note',?) WHERE id=?").run(note, queued.id);
    audit(c.h.db as unknown as Q, "command.note", "command_item", itemId, note.slice(0, 120), c.operatorId);
    return { offline: true };
  }
  let offline = false;
  try {
    await c.api.request("PATCH", `/commands/${key}/items/${itemId}/note/`, { customer_note: note });
  } catch (e) {
    if (!isOffline(e) || !cached(c.h).some((x) => x.id === key)) return online(Promise.reject(e as Error));
    offline = true;
    enqueue(c.h.db as unknown as Q, { eventType: "command.note", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { itemId, note } });
  }
  audit(c.h.db as unknown as Q, offline ? "command.note.offline" : "command.note", "command_item", itemId, note.slice(0, 120), c.operatorId);
  return { offline };
}

export type OfflineTicket = (h: Handle, o: { label: string; serial: string; online?: boolean; items: { productId: string; qtyMilli: number; unit: "UN" | "KG"; description: string; note: string }[] }) => boolean;

/**
 * Manda a rodada à cozinha e imprime AQUI, por setor, nas impressoras do cadastro (com ou sem rede). O StarChef recebe a
 * rodada já impressa (`offline_printed`) e não manda outro cupom; sem nada impresso aqui, quem imprime é ele.
 */
export async function sendToKitchen(c: Ctx, command: unknown, print: OfflineTicket): Promise<{ offline: boolean; printed: boolean }> {
  const key = id(command), serial = randomUUID();
  // Há lançamento novo na fila: a rodada segue pela mesma fila, depois dele. Senão, é a rodada do que está no servidor.
  const done = new Set((c.h.raw.prepare("SELECT payload p FROM sync_outbox WHERE event_type='command.kitchen' AND entity_id=?").all(key) as { p: string }[]).flatMap((r) => (JSON.parse(r.p) as { itemIds?: string[] }).itemIds ?? []));
  const fresh = waiting(c.h, key).filter((q) => !done.has(q.id));
  if (fresh.length === 0) {
    let d: { command?: Obj; items?: unknown };
    try {
      d = (await c.api.request("GET", `/commands/${key}/items/`)) as { command?: Obj; items?: unknown };
    } catch (e) {
      // Sem rede: a rodada é o que estava pendente no último contato (e ainda não saiu por este terminal).
      const x = cached(c.h).find((y) => y.id === key);
      if (!isOffline(e) || !x) return online(Promise.reject(e as Error));
      const pending = withNotes(c.h, key, (x.items ?? []).filter((i) => !i.sent && !done.has(i.id)));
      if (pending.length === 0) throw new DomainError("Não há itens pendentes para enviar à cozinha.");
      return c.h.db.transaction((tx) => {
        const printed = print(c.h, { label: x.number, serial, online: e instanceof LocalOnly, items: pending.map((i) => ({ productId: i.productId, qtyMilli: i.qtyMilli, unit: i.unit, description: i.description, note: i.note })) });
        enqueue(tx as unknown as Q, { eventType: "command.kitchen", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { serial, printed, itemIds: pending.map((i) => i.id) } });
        audit(tx as unknown as Q, "command.kitchen.offline", "command", key, printed ? "impresso aqui" : "aguarda servidor", c.operatorId);
        return { offline: true, printed };
      });
    }
    const pending = withNotes(c.h, key, ((Array.isArray(d.items) ? d.items : []) as Obj[]).filter((r) => str(r.status) === "pending").map(toItem));
    if (pending.length === 0) throw new DomainError("Não há itens pendentes para enviar à cozinha.");
    const label = str(d.command?.number) || (cached(c.h).find((x) => x.id === key)?.number ?? "");
    const printed = print(c.h, { label, serial, online: true, items: pending.map((i) => ({ productId: i.productId, qtyMilli: i.qtyMilli, unit: i.unit, description: i.description, note: i.note })) });
    try {
      await c.api.request("POST", `/commands/${key}/send-to-kitchen/`, { client_batch_serial: serial, offline_printed: printed });
    } catch (e) {
      // Caiu depois de imprimir: o aviso vai pela fila (o papel já saiu; o StarChef não imprime de novo).
      if (!isOffline(e)) return online(Promise.reject(e));
      enqueue(c.h.db as unknown as Q, { eventType: "command.kitchen", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { serial, printed, itemIds: pending.map((i) => i.id) } });
      audit(c.h.db as unknown as Q, "command.kitchen.offline", "command", key, printed ? "impresso aqui" : "aguarda servidor", c.operatorId);
      return { offline: true, printed };
    }
    return { offline: false, printed };
  }
  const label = cached(c.h).find((x) => x.id === key)?.number ?? "";
  return c.h.db.transaction((tx) => {
    const printed = print(c.h, { label, serial, online: isLocal(c), items: fresh });
    enqueue(tx as unknown as Q, { eventType: "command.kitchen", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { serial, printed, itemIds: fresh.map((q) => q.id) } });
    audit(tx as unknown as Q, "command.kitchen.offline", "command", key, printed ? "impresso aqui" : "aguarda servidor", c.operatorId);
    return { offline: true, printed };
  });
}

/** Cancelar item da comanda. Quem autoriza é a senha do restaurante (o StarChef só pede se o item já foi para a cozinha). */
export async function voidItem(c: Ctx, command: unknown, item: unknown, input: { reason: unknown; cashPassword: unknown }): Promise<void> {
  const reason = str(input.reason).replace(/\s+/g, " ").trim().slice(0, 200);
  if (reason.length < 3) throw new DomainError("Informe o motivo.");
  const key = id(command), itemId = id(item);
  c.h.db.transaction((tx) => {
    // Lançado aqui e ainda na fila: sai da fila e nada vai ao StarChef (lá ele nunca existiu).
    const queued = c.h.raw.prepare("SELECT id FROM sync_outbox WHERE event_type='command.items' AND entity_id=? AND status IN ('pending','failed','blocked') AND json_extract(payload,'$.item.id')=?").get(key, itemId) as { id: string } | undefined;
    if (queued) {
      c.h.raw.prepare("DELETE FROM sync_outbox WHERE id=? OR (event_type='command.note' AND entity_id=? AND status<>'sent' AND json_extract(payload,'$.itemId')=?)").run(queued.id, key, itemId);
      audit(tx as unknown as Q, "command.item.cancel", "command_item", itemId, reason, c.operatorId);
      return;
    }
    enqueue(tx as unknown as Q, { eventType: "command.void", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { itemId, reason } });
    // A cópia daqui já mostra sem o item: a lista e a cobrança não esperam o StarChef.
    store(c.h, cached(c.h).map((x) => {
      const gone = x.id === key ? x.items?.find((i) => i.id === itemId) : undefined;
      return gone ? { ...x, items: x.items!.filter((i) => i.id !== itemId), ...(x.last ? { last: { ...x.last, items: Math.max(0, x.last.items - 1), totalCents: Math.max(0, x.last.totalCents - gone.totalCents) } } : {}) } : x;
    }));
    audit(tx as unknown as Q, "command.void", "command_item", itemId, reason, c.operatorId);
  });
}

const saved = <T>(h: Handle, k: string): T | null => {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(k) as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as T) : null;
};
const save = (h: Handle, k: string, v: unknown) => {
  if (h.raw.open) h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(k, JSON.stringify(v), nowIso());
};

/** Mesas da loja. Sem rede: as do último contato, com as comandas como estão aqui (lançado sem rede incluído). */
export async function listTables(c: Ctx): Promise<Table[]> {
  const q = new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100" });
  try {
    const d = (await c.api.request("GET", `/tables/?${q}`)) as { results?: unknown };
    const tables = ((Array.isArray(d.results) ? d.results : []) as Obj[]).map((r): Table => {
      const o = r.current_order as Obj | null | undefined;
      return { id: str(r.id), number: str(r.number), sector: str(r.sector_name), status: str(r.status), capacity: Number(r.capacity) > 0 ? Math.min(Number(r.capacity), 99) : 4,
        commands: ((Array.isArray(r.active_commands) ? r.active_commands : []) as Obj[]).map(toCommand),
        order: o && str(o.id) ? { id: str(o.id), guests: Number(o.guests) || 0, totalCents: cents(o.total), items: 0, here: false } : null };
    });
    save(c.h, "tables.cache", tables);
    return tables;
  } catch (e) {
    const old = isOffline(e) ? saved<Table[]>(c.h, "tables.cache") : null;
    if (!old) return online(Promise.reject(e as Error));
    const cards = cached(c.h).map((x) => offlineCommand(c.h, x)), cut = !(e instanceof LocalOnly); // a cópia de sempre não é "sem conexão"
    return old.map((t) => {
      const here = cards.filter((x) => x.tableId === t.id && x.occupied);
      return { ...t, capacity: t.capacity || 4, order: t.order ? { ...t.order, ...(cut ? { offline: true } : {}) } : null, status: here.length ? "occupied" : t.status, commands: here.length ? here : t.commands.map((x) => cards.find((y) => y.id === x.id) ?? { ...x, offline: true }) };
    });
  }
}
/** Mesa da comanda na cópia daqui: a lista e o mapa mostram já; o StarChef recebe pela fila. */
const moveCards = (h: Handle, pick: (x: Cached) => boolean, tableId: string | null) => {
  const t = tableId ? saved<Table[]>(h, "tables.cache")?.find((y) => y.id === tableId) : null;
  store(h, cached(h).map((x) => (pick(x) && x.last ? { ...x, last: { ...x.last, tableId, table: t?.number ?? null } } : x)));
};
/**
 * "Comandas por mesa" do restaurante (0 = sem limite), conferido na cópia daqui como o StarChef confere lá: vincular
 * além do limite seria recusado depois, pela fila. `moving`: as comandas que estão indo para a mesa.
 */
function seats(h: Handle, tableId: string, moving: string[]) {
  const limit = loadReference(h).maxCommandsPerTable ?? 0;
  if (limit <= 0) return;
  // só as em uso: cópia antiga com comanda já cobrada não pode barrar (folga aqui é segura, o StarChef confere de novo)
  const seated = cached(h).filter((x) => x.last?.tableId === tableId && x.last.occupied !== false && !moving.includes(x.id)).length;
  if (seated + moving.length <= limit) return;
  const number = saved<Table[]>(h, "tables.cache")?.find((t) => t.id === tableId)?.number ?? "";
  throw new DomainError(`A mesa ${number} já tem ${seated} comanda(s); o limite do restaurante é ${limit} por mesa. Ajuste em Restaurantes > Operação ou use outra mesa.`);
}
export async function linkTable(c: Ctx, command: unknown, table: unknown): Promise<void> {
  const key = id(command), tableId = table === null ? null : id(table);
  if (tableId) seats(c.h, tableId, [key]);
  c.h.db.transaction((tx) => {
    enqueue(tx as unknown as Q, { eventType: "command.link", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { tableId } });
    moveCards(c.h, (x) => x.id === key, tableId);
    audit(tx as unknown as Q, tableId ? "command.link" : "command.unlink", "command", key, tableId ?? "", c.operatorId);
  });
}
export async function transferTable(c: Ctx, from: unknown, to: unknown): Promise<void> {
  const a = id(from), b = id(to);
  seats(c.h, b, cached(c.h).filter((x) => x.last?.tableId === a).map((x) => x.id));
  c.h.db.transaction((tx) => {
    enqueue(tx as unknown as Q, { eventType: "command.transfer", entityType: "table", entityId: a, operatorId: c.operatorId, payload: { to: b } });
    moveCards(c.h, (x) => x.last?.tableId === a, b);
    audit(tx as unknown as Q, "table.transfer", "table", a, b, c.operatorId);
  });
}

const toCustomer = (r: Obj): Customer => ({ id: str(r.id), name: str(r.name), phone: str(r.phone), addresses: ((Array.isArray(r.addresses) ? r.addresses : []) as Obj[]).map((a) => ({ id: str(a.id),
  text: [[str(a.street), str(a.number)].filter(Boolean).join(", "), str(a.complement), str(a.district), [str(a.city), str(a.state)].filter(Boolean).join("/"), str(a.reference)].filter(Boolean).join(" - ").slice(0, 200),
  parts: { street: str(a.street), number: str(a.number), complement: str(a.complement), district: str(a.district), city: str(a.city), state: str(a.state).toUpperCase(), zip: str(a.zip_code), reference: str(a.reference) } })) });

/** Clientes guardados para vender sem rede (entrega e retirada precisam do cliente e do endereço). */
type SavedCustomer = Customer & { email: string; document: string; notes: string; groups: string[]; raw: Obj[] };
const CUSTOMERS = "customers.cache", MAX_SAVED = 5000;
const toSaved = (r: Obj): SavedCustomer => ({ ...toCustomer(r), email: str(r.email), document: str(r.document), notes: str(r.internal_notes), groups: Array.isArray(r.group_names) ? r.group_names.map(str) : [],
  raw: ((Array.isArray(r.addresses) ? r.addresses : []) as Obj[]).map((a) => ({ id: a.id, label: a.label, street: a.street, number: a.number, complement: a.complement, district: a.district, city: a.city, state: a.state, zip_code: a.zip_code, reference: a.reference, is_default: a.is_default })) });
const savedCustomers = (h: Handle) => saved<SavedCustomer[]>(h, CUSTOMERS) ?? [];
const plain = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
function findSaved(h: Handle, text: string): SavedCustomer[] {
  const words = plain(text).split(/\s+/).filter(Boolean), digits = text.replace(/\D/g, "");
  return savedCustomers(h).filter((x) => words.every((w) => plain(`${x.name} ${x.phone} ${x.email} ${x.document}`).includes(w)) || (digits.length >= 4 && x.phone.replace(/\D/g, "").includes(digits)));
}
const brief = ({ id: i, name, phone, addresses }: SavedCustomer): Customer => ({ id: i, name, phone, addresses });
/** Atualiza a cópia dos clientes da loja (até 5 mil, por nome). Falhou no meio: fica a guardada. */
export async function refreshCustomers(c: Ctx): Promise<void> {
  const all: SavedCustomer[] = [];
  for (let page = 1; all.length < MAX_SAVED; page++) {
    const d = (await c.api.request("GET", `/customers/?${new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100", ordering: "name", page: String(page) })}`)) as { results?: unknown; next?: unknown };
    all.push(...((Array.isArray(d.results) ? d.results : []) as Obj[]).map(toSaved));
    if (!d.next) break;
  }
  save(c.h, CUSTOMERS, all.slice(0, MAX_SAVED));
}
const remember = (h: Handle, x: SavedCustomer) => save(h, CUSTOMERS, [x, ...savedCustomers(h).filter((y) => y.id !== x.id)].slice(0, MAX_SAVED));

export async function searchCustomers(c: Ctx, raw: unknown): Promise<Customer[]> {
  const text = str(raw).trim().slice(0, 60);
  if (text.length < 2) return [];
  try {
    const d = (await c.api.request("GET", `/customers/?${new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "20", search: text })}`)) as { results?: unknown };
    return ((Array.isArray(d.results) ? d.results : []) as Obj[]).map(toCustomer);
  } catch (e) {
    if (!isOffline(e)) return online(Promise.reject(e as Error));
    return findSaved(c.h, text).slice(0, 20).map(brief);
  }
}
/** Todos os clientes da loja, por página de 100. Sem rede: os guardados neste terminal. */
export async function listCustomers(c: Ctx, input: { text?: unknown; page?: unknown }): Promise<{ items: Customer[]; total: number; offline?: boolean }> {
  const text = str(input.text).trim().slice(0, 60), page = Number.isSafeInteger(input.page) && (input.page as number) > 0 ? (input.page as number) : 1;
  try {
    const d = (await c.api.request("GET", `/customers/?${new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100", ordering: "name", page: String(page), ...(text ? { search: text } : {}) })}`)) as { results?: unknown; count?: unknown };
    return { items: ((Array.isArray(d.results) ? d.results : []) as Obj[]).map(toCustomer), total: Number(d.count) || 0 };
  } catch (e) {
    if (!isOffline(e) || saved(c.h, CUSTOMERS) === null) return online(Promise.reject(e as Error)); // nunca guardou: precisa do StarChef
    const found = text ? findSaved(c.h, text) : savedCustomers(c.h);
    return { items: found.slice((page - 1) * 100, page * 100).map(brief), total: found.length, ...(e instanceof LocalOnly ? {} : { offline: true }) };
  }
}
export async function createCustomer(c: Ctx, raw: unknown): Promise<Customer> {
  const v = (raw ?? {}) as Obj, f = (k: string, max: number) => str(v[k]).trim().slice(0, max);
  if (!f("name", 180) || f("phone", 32).replace(/\D/g, "").length < 8) throw new DomainError("Informe nome e telefone.");
  const address = f("street", 180) ? { label: "Principal", street: f("street", 180), number: f("number", 20), complement: f("complement", 120), district: f("district", 120), city: f("city", 120), state: f("state", 2).toUpperCase(), zip_code: f("zip", 16), reference: f("reference", 200), is_default: true } : null;
  if (address && (!address.city || address.state.length !== 2)) throw new DomainError("Informe cidade e UF do endereço.");
  const d = (await online(c.api.request("POST", "/customers/", { restaurant: c.restaurantId, name: f("name", 180), phone: f("phone", 32), ...(address ? { address } : {}) }))) as Obj;
  remember(c.h, toSaved(d));
  return toCustomer(d);
}

/** Cadastro completo do cliente, para a página de detalhes. */
export async function getCustomer(c: Ctx, raw: unknown): Promise<CustomerDetail> {
  const key = id(raw);
  let r: Obj;
  try {
    r = (await c.api.request("GET", `/customers/${key}/`)) as Obj;
    if (str(r.id)) remember(c.h, toSaved(r));
  } catch (e) {
    const x = isOffline(e) ? savedCustomers(c.h).find((y) => y.id === key) : undefined;
    if (!x) return online(Promise.reject(e as Error));
    r = { id: x.id, name: x.name, phone: x.phone, email: x.email, document: x.document, internal_notes: x.notes, group_names: x.groups, addresses: x.raw };
  }
  const base = toCustomer(r), list = (Array.isArray(r.addresses) ? r.addresses : []) as Obj[];
  return { ...base, email: str(r.email), document: str(r.document), notes: str(r.internal_notes), groups: Array.isArray(r.group_names) ? r.group_names.map(str) : [],
    addresses: list.map((a, n) => ({ id: str(a.id), text: base.addresses[n]?.text ?? "", label: str(a.label), street: str(a.street), number: str(a.number), complement: str(a.complement), district: str(a.district),
      city: str(a.city), state: str(a.state), zip: str(a.zip_code), reference: str(a.reference), isDefault: a.is_default === true })) };
}

/** Edita nome, contato, CPF, observações e o endereço principal (o StarChef valida CPF e endereço). */
export async function updateCustomer(c: Ctx, rawId: unknown, raw: unknown): Promise<CustomerDetail> {
  const v = (raw ?? {}) as Obj, f = (k: string, max: number) => str(v[k]).trim().slice(0, max);
  if (!f("name", 180)) throw new DomainError("Informe o nome.");
  if (f("phone", 32).replace(/\D/g, "").length < 8) throw new DomainError("Informe o telefone.");
  if (f("email", 254) && !/^\S+@\S+\.\S+$/.test(f("email", 254))) throw new DomainError("E-mail inválido.");
  const address = f("street", 180) ? { street: f("street", 180), number: f("number", 20), complement: f("complement", 120), district: f("district", 120), city: f("city", 120), state: f("state", 2).toUpperCase(), zip_code: f("zip", 16), reference: f("reference", 255) } : null;
  if (address && (!address.city || address.state.length !== 2)) throw new DomainError("Informe cidade e UF do endereço.");
  const customer = id(rawId);
  await online(c.api.request("PATCH", `/customers/${customer}/`, { name: f("name", 180), phone: f("phone", 32), email: f("email", 254), document: f("document", 20), internal_notes: f("notes", 2000), ...(address ? { address } : {}) }));
  audit(c.h.db as unknown as Q, "customer.update", "customer", customer, "", c.operatorId);
  return getCustomer(c, customer);
}

/** Antes de gravar uma venda com comandas: outro caixa pode ter cobrado a mesma comanda há um minuto. */
export async function verifyCommands(c: Ctx, raw: unknown): Promise<void> {
  const sale: Sale = parseSale(raw);
  if (!sale.items.some((i) => i.command && !i.cancelled) || c.h.raw.prepare("SELECT 1 FROM sales WHERE id=?").get(sale.id)) return;
  const t = totals(sale);
  const paid = chargedHere(c.h);
  const again = sale.items.find((i) => i.command && !i.cancelled && paid.has(i.command.itemId));
  if (again) throw new DomainError(`${again.description} (comanda ${again.command!.label}) já foi cobrado neste terminal.`);
  const queued = sale.items.find((i) => i.command && !i.cancelled && waiting(c.h, i.command.id).length > 0);
  const body = saleBody({ id: sale.id, document: sale.document, totals: t, items: sale.items, payments: [], completedAt: "", service: sale.service ?? null, ...(sale.coupon ? { coupon: sale.coupon.code } : {}) }, c.restaurantId, "", loadReference(c.h));
  let d: { order?: Obj };
  try {
    // Lançado sem rede e ainda não enviado: o StarChef não conhece o item, a conferência só vale depois do envio.
    if (queued) await c.api.request("GET", `/commands/${queued.command!.id}/items/`);
    else d = (await c.api.request("POST", "/orders/submit/", { ...body, simular: true })) as { order?: Obj };
  } catch (e) {
    if (isOffline(e)) return; // sem rede: cobra pela última cópia; o StarChef confere quando a venda chegar
    return online(Promise.reject(e as Error));
  }
  if (queued) throw new DomainError(`A comanda ${queued.command!.label} tem lançamentos feitos sem rede que ainda não chegaram ao StarChef. Espere o envio (alguns segundos), ou descarte o recusado (F9), antes de cobrar.`);
  const total = decimalToCents(d!.order?.total);
  if (total !== t.total) throw new DomainError("A comanda mudou desde que foi incluída (item cobrado em outro caixa ou alterado). Retire os itens dela e inclua de novo.");
}
