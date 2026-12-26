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
/**
 * Itens de comanda cobrados NESTE terminal que o StarChef, ou a cópia das comandas daqui, ainda mostra em aberto: a venda
 * está na fila, ou já foi enviada DEPOIS que a cópia da comanda foi baixada (o aviso ao vivo pode não ter chegado). Cópia
 * mais nova que o envio manda: se ela traz o item, a venda foi cancelada por lá e ele voltou a ser cobrável.
 */
function chargedHere(h: Handle): Set<string> {
  // Todo cartão: o livre na cópia também mostra o que foi lançado aqui depois dela (`pendingOf`). Cópia com mais de 8
  // dias não convive com venda já enviada.
  const out = new Set<string>(), copy = new Map(cached(h).map((x) => [x.id, copiedAt(x)]));
  const floor = new Date(Date.now() - 8 * 86_400_000).toISOString(), oldest = [...copy.values()].reduce((a, b) => (b < a ? b : a), "9");
  // Em duas partes (as da fila; as enviadas desde a cópia mais velha) para o índice ix_outbox_type (tipo, estado, envio)
  // pular as vendas do ano todo: com o "ou" a busca abria todas (55 ms → 17 ms num restaurante de um ano).
  const rows = h.raw.prepare(`SELECT o.payload p, o.status s, coalesce(o.last_attempt_at,'') a FROM sync_outbox o
    WHERE o.event_type='sale.completed' AND o.status IN ('pending','sending','failed','blocked') AND o.payload LIKE '%"command"%'
    UNION ALL SELECT o.payload p, o.status s, coalesce(o.last_attempt_at,'') a FROM sync_outbox o LEFT JOIN sales v ON v.id = o.entity_id
    WHERE o.event_type='sale.completed' AND o.status='sent' AND o.last_attempt_at >= ? AND o.payload LIKE '%"command"%'
      AND coalesce(v.status,'') <> 'cancelled' AND coalesce(o.failure_reason,'') NOT LIKE 'Descartado:%'`)
    .all(oldest < floor ? floor : oldest) as { p: string; s: string; a: string }[];
  for (const r of rows) {
    try {
      for (const i of (JSON.parse(r.p) as { items?: { cancelled?: boolean; command?: { id?: string; itemId?: string } }[] }).items ?? [])
        if (!i.cancelled && i.command?.itemId && (r.s !== "sent" || r.a >= (copy.get(i.command.id ?? "") ?? ""))) out.add(i.command.itemId);
    } catch { /* payload ilegível: o envio acusa */ }
  }
  return out;
}
const toWaiting = (q: Queued): CommandItem => ({ id: q.id, productId: q.productId, description: q.description, unit: q.unit, qtyMilli: q.qtyMilli, unitCents: q.unitCents, totalCents: lineTotal(q.unitCents, q.qtyMilli), note: q.note, sent: false, chargeable: false, waiting: true });

/** `last`/`items`: como a comanda estava no último contato com o StarChef. Só para consultar; sem rede nada disto é cobrável. */
type Cached = { id: string; number: string; code: string; last?: Command; items?: CommandItem[]; /** quando os itens foram lidos (ou conferidos com a lista) no StarChef */ at?: string;
  /** quando os itens foram LIDOS mesmo (a lista não diz o que já foi à cozinha) */ read?: string; /** `updated_at` do cartão na última lista */ rev?: string;
  /** quando a lista dos cartões foi baixada (com ou sem os itens deste) */ seen?: string;
  /** vinculado a uma mesa daqui DEPOIS de a conta anterior ser toda paga: a mesa da cópia já é a do próximo cliente */ reused?: boolean };
/** Até quando a cópia deste cartão responde pelo que já está no StarChef. "" = cópia antiga, sem horário. */
const copiedAt = (x: Cached) => x.at ?? x.seen ?? "";
const cached = (h: Handle): Cached[] => {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key='commands.cache'").get() as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as Cached[]) : [];
};
const store = (h: Handle, all: Cached[]) => {
  if (h.raw.open) h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('commands.cache',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify(all), nowIso());
};
/**
 * A mesa mudada AQUI que a lista baixada ainda não traz (o vínculo ou a troca está na fila, ou foi enviado depois que a
 * leitura começou): vale a daqui. Senão a comanda voltava para a mesa antiga até a próxima cópia.
 */
function seatedHere(h: Handle, since: string): (x: Cached) => boolean {
  const rows = h.raw.prepare(`SELECT event_type t, entity_id e, payload p FROM sync_outbox WHERE event_type IN ('command.link','command.transfer') AND ${LIVE} AND (status<>'sent' OR last_attempt_at >= ?)`).all(since) as { t: string; e: string; p: string }[];
  const cards = new Set(rows.filter((r) => r.t === "command.link").map((r) => r.e));
  const tables = new Set(rows.filter((r) => r.t === "command.transfer").map((r) => (JSON.parse(r.p) as { to: string }).to));
  return (x) => !!x.last && (cards.has(x.id) || (!!x.last.tableId && tables.has(x.last.tableId)));
}
/** Todos os cartões da loja. Lista incompleta não substitui a guardada. */
async function fetchCommands(c: Ctx): Promise<Command[]> {
  const all = new Map<string, Command>(), revs = new Map<string, string>(), startedAt = nowIso();
  for (let page = 1; ; page++) {
    const d = (await c.api.request("GET", `/commands/?${new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100", ordering: "number", page: String(page) })}`)) as { results?: Obj[]; next?: unknown };
    for (const r of Array.isArray(d.results) ? d.results : []) { all.set(str(r.id), toCommand(r)); revs.set(str(r.id), str(r.updated_at)); }
    if (!d.next) break;
    if (page === 20) return [...all.values()];
  }
  if (c.h.raw.open) {
    // livre e sem nada no StarChef (fechada pelo app do garçom, pela web...): o que a rede achava em aberto nela já não está
    for (const x of all.values()) if (!x.occupied && x.items === 0) cloudClosed(c.h, x.id, new Set(), startedAt);
    const old = new Map(cached(c.h).map((x) => [x.id, x])), charged = chargedHere(c.h), mine = seatedHere(c.h, startedAt);
    store(c.h, [...all.values()].map((x) => {
      const o = old.get(x.id), seat = o && mine(o) ? o : null;
      const rev = revs.get(x.id) || undefined;
      // Mudou: os itens guardados não valem mais. Quantidade e total iguais não bastam: o cartão pode ter sido fechado e
      // reusado com o mesmo prato (o `updated_at` muda ao fechar), ou trazer item que já foi cobrado aqui.
      const same = o?.items && o.last?.items === x.items && o.last.totalCents === x.totalCents && (!o.rev || o.rev === rev) && !o.items.some((i) => charged.has(i.id));
      // Livre e sem nada lá: a cópia sabe que está vazio. Sem isso, o que ESTE caixa já tinha lançado (e cobrado) nele
      // voltava a aparecer, e o cartão pago ficava "em uso" e cobrável de novo.
      const empty = !x.occupied && x.items === 0;
      return { id: x.id, number: x.number, code: x.code, last: seat ? { ...x, tableId: seat.last!.tableId, table: seat.last!.table } : x, seen: startedAt, ...(seat?.reused ? { reused: true } : {}), ...(rev ? { rev } : {}), ...(empty ? { items: [], at: startedAt, read: startedAt } : same ? { items: o.items, at: startedAt, ...(o.read ? { read: o.read } : {}) } : {}) };
    }));
  }
  return [...all.values()];
}
/** Os itens que acabaram de vir do StarChef. Comanda que ainda não estava na cópia (achada pela busca) entra nela. */
const saveItems = (h: Handle, id_: string, last: Command, items: CommandItem[], /** quando a leitura COMEÇOU: o que chegou lá no meio dela pode não ter entrado */ at: string) => {
  if (!h.raw.open) return;
  // A mesa trocada aqui e ainda a caminho vale sobre a que veio do StarChef, como na lista (`fetchCommands`).
  const all = cached(h), mine = seatedHere(h, at);
  store(h, all.some((x) => x.id === id_) ? all.map((x) => (x.id === id_ ? { ...x, last: mine(x) ? { ...last, tableId: x.last!.tableId, table: x.last!.table } : last, items, at, read: at } : x)) : [...all, { id: id_, number: last.number, code: last.code, last, items, at, read: at }]);
};
/**
 * A rede da loja diz que um colega lançou algo que JÁ está no StarChef e a cópia daqui não tem: ela está velha (o aviso
 * ao vivo não chegou) e a comanda ficaria travada para cobrar até alguém sincronizar. Quem chama baixa a cópia de novo.
 */
export function copyBehindLan(h: Handle): boolean {
  if (!h.raw.open || !selfOf(h)) return false;
  const open = h.raw.prepare("SELECT DISTINCT command c FROM lan_events WHERE type='items' AND state='cloud' AND origin<>?").all(selfOf(h)) as { c: string }[];
  if (!open.length) return false;
  const copy = new Map(cached(h).map((x) => [x.id, new Set((x.items ?? []).map((i) => i.id))]));
  return open.some(({ c }) => {
    const known = copy.get(c);
    if (!known) return false; // cartão que esta loja não lista: baixar de novo não muda nada
    const paid = paidItems(h, c);
    return peerItems(h, c).some((p) => p.state === "cloud" && !known.has(p.id) && !paid.has(p.id));
  });
}
/**
 * Guarda as comandas e o que há nas que estão em uso, para consultar e lançar sem rede. Devolve true quando ficou item
 * "não enviado" lido há pouco demais para reler agora, ou comanda em uso ainda sem os itens (são 100 por vez, ou a rede
 * caiu no meio): quem chama confere de novo em 30 s.
 */
export async function refreshCommands(c: Ctx): Promise<boolean> {
  await fetchCommands(c);
  if (!c.h.raw.open) return false;
  const busy = cached(c.h).filter((y) => y.last?.occupied), old = new Date(Date.now() - 30_000).toISOString();
  // Ir à cozinha não muda a quantidade nem o total do cartão: com item "não enviado" na cópia, relê (a mais antiga
  // primeiro, poucas por vez). Senão a rodada que o garçom já mandou pelo app sairia de novo na impressora daqui.
  const unsent = busy.filter((y) => y.items?.some((i) => !i.sent) && (y.read ?? "") < old).sort((a, b) => ((a.read ?? "") < (b.read ?? "") ? -1 : 1)).slice(0, 20);
  const unread = busy.filter((y) => !y.items);
  for (const x of [...unread.slice(0, 100), ...unsent]) {
    if (!c.h.raw.open) return false;
    // A rede caiu no meio: `commandItems` responde com a cópia. O que faltou ler fica para daqui a 30 s.
    const r = await commandItems(c, x.id).catch(() => null);
    if (r?.command.offline) return true;
  }
  return unread.length > 100 || busy.some((y) => y.items?.some((i) => !i.sent) && (y.read ?? "") >= old);
}
/**
 * O que ESTE terminal lançou e a cópia do StarChef ainda não tem: na fila, ou já enviado depois que a cópia foi baixada
 * (a operação não relê a comanda; a próxima cópia, no Sincronizar ou pelo canal ao vivo, já o traz). Cancelado aqui não entra.
 */
/** Itens cancelados aqui (na fila ou já enviados): a cópia baixada antes de o cancelamento chegar lá ainda os traz. */
const voidedHere = (h: Handle, command: string) =>
  new Set((h.raw.prepare(`SELECT payload p FROM sync_outbox WHERE event_type='command.void' AND entity_id=? AND ${LIVE}`).all(command) as { p: string }[]).map((r) => (JSON.parse(r.p) as { itemId: string }).itemId));
/** `voided`: o `voidedHere` deste cartão, quando quem chama já o leu. */
const pendingOf = (h: Handle, x: Cached, voided = voidedHere(h, x.id)): (Queued & { up: boolean })[] => {
  const known = new Set((x.items ?? []).map((i) => i.id));
  // O cartão é reusado todo dia: em um ano são milhares de lançamentos enviados. Só os da fila e os enviados depois da
  // cópia interessam, e o índice ix_outbox_entity (cartão, tipo, estado, envio) entrega só esses (0,75 s → 20 ms em 200 cartões).
  const at = copiedAt(x), w = `entity_id=? AND event_type='command.items' AND ${LIVE}`;
  const rows = (at
    ? h.raw.prepare(`SELECT payload p, status s, seq FROM sync_outbox WHERE ${w} AND status IN ('pending','sending','failed')
        UNION ALL SELECT payload p, status s, seq FROM sync_outbox WHERE ${w} AND status='sent' AND last_attempt_at >= ? ORDER BY seq`).all(x.id, x.id, at)
    : h.raw.prepare(`SELECT payload p, status s FROM sync_outbox WHERE ${w} ORDER BY seq`).all(x.id)) as { p: string; s: string }[];
  return rows
    .map((r) => ({ ...(JSON.parse(r.p) as { item: Queued }).item, up: r.s === "sent" }))
    .filter((q) => !!q.id && !known.has(q.id) && !voided.has(q.id)); // sem id: corpo já esvaziado pela retenção (90 dias)
};
/**
 * Tudo o que a cópia trazia (ou, sem nada nela, o que foi lançado aqui) já foi pago ou cancelado, e algo foi pago.
 * `gone`/`pending`: o cancelado (aqui e nos colegas) e o `pendingOf` deste cartão, quando quem chama já os leu.
 */
const settledCopy = (h: Handle, x: Cached, paid: Set<string>, gone = new Set([...voidedByPeers(h, x.id), ...voidedHere(h, x.id)]), pending?: () => Queued[]): boolean => {
  if (!x.items && (x.last?.items ?? 0) > 0) return false; // os itens da cópia não chegaram: não se sabe o que falta pagar
  const ids = x.items?.length ? x.items.map((i) => i.id) : (pending?.() ?? pendingOf(h, x)).map((q) => q.id);
  return ids.some((i) => paid.has(i)) && ids.every((i) => paid.has(i) || gone.has(i));
};
/** `here`: o cobrado neste terminal (`chargedHere`), lido uma vez para a lista toda. */
const offlineCommand = (h: Handle, x: Cached, here = chargedHere(h)): Command => {
  // cada leitura uma vez só por cartão: a lista inteira é relida a cada aviso de pedido da rede da loja
  const voided = voidedHere(h, x.id), all = pendingOf(h, x, voided);
  const paid = new Set([...paidItems(h, x.id), ...here]), gone = new Set([...voidedByPeers(h, x.id), ...voided]), l = x.last;
  const q = all.filter((i) => !paid.has(i.id));
  // o lançado em outro caixa da loja (rede da loja) que a cópia daqui não tem também conta; o já cobrado num fechamento
  // da loja e o cancelado em outro caixa, não
  const known = new Set((x.items ?? []).map((i) => i.id)), peers = peerItems(h, x.id).filter((p) => !known.has(p.id) && !paid.has(p.id));
  const kept = x.items?.filter((i) => !paid.has(i.id) && !gone.has(i.id));
  const baseItems = kept ? kept.length : l?.items ?? 0, baseTotal = kept ? kept.reduce((a, i) => a + i.totalCents, 0) : l?.totalCents ?? 0;
  const busy = q.length > 0 || peers.length > 0 || (kept ? kept.length > 0 : l?.occupied === true);
  // A conta da cópia foi toda paga: o cliente e a mesa dela saíram do cartão, como no StarChef. O que há nele é do próximo.
  const over = settledCopy(h, x, paid, gone, () => all);
  return { id: x.id, number: x.number, code: x.code, occupied: busy, customer: over ? "" : l?.customer ?? "", table: over && !x.reused ? null : l?.table ?? null, tableId: over && !x.reused ? null : l?.tableId ?? null,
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
    const here = chargedHere(c.h), all = cached(c.h).map((x) => offlineCommand(c.h, x, here));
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
/** "por Maria em Terminal 5b53a47a": o nome de quem lançou diz ao operador qual PC é, mesmo sem nome no StarChef. */
const launchedBy = (h: Handle, p: PeerItem) => (p.by && p.origin !== selfOf(h) ? `por ${p.by} em ${peerName(h, p.origin)}` : `em ${peerName(h, p.origin)}`);
const fromPeer = (h: Handle, p: PeerItem): CommandItem => ({ id: p.id, productId: p.productId, description: p.description, unit: p.unit, qtyMilli: p.qtyMilli, unitCents: p.unitCents,
  totalCents: lineTotal(p.unitCents, p.qtyMilli), note: p.note, sent: false, chargeable: false, waiting: true, from: peerName(h, p.origin) });
function holdText(h: Handle, unseen: PeerItem[]): string {
  const names = [...new Set(unseen.map((p) => launchedBy(h, p)))].join(", ");
  const one = unseen.length === 1;
  return `${one ? "Há 1 item lançado" : `Há ${unseen.length} itens lançados`} ${names} que o StarChef ainda não tem: toque em Reservar para cobrar aqui (este caixa leva ${one ? "o item" : "os itens"} ao StarChef junto com a venda), ou cobre no caixa que lançou.`;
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
  const here = extra.length ? chargedHere(h) : null;
  if (here && extra.some((id) => here.has(id))) return "Há item de comanda na venda que já foi cobrado neste terminal: retire os itens da comanda e inclua de novo.";
  // já cobrado num fechamento da loja (a venda do outro caixa pode nem ter chegado ao StarChef): nunca de novo
  const charged = paidItems(h, command);
  if (extra.length && extra.every((id) => charged.has(id))) return "Esta comanda já foi cobrada em outro caixa da loja: não cobre de novo. Tire os pagamentos e cancele esta venda (botão Cancelar).";
  if (extra.some((id) => charged.has(id))) return "Há item na venda que outro caixa da loja já cobrou: retire os itens da comanda e inclua de novo.";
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
  // Com internet, o lançado num colega que ainda não chegou ao StarChef (o PC da Balança Rápida sem internet, por exemplo):
  // reservada no grupo, a comanda é cobrada aqui e a venda leva esses itens antes dela (`delegations`, como sem internet).
  return { command: { ...command, hold: holdText(h, unseen), lan: { needsReserve: true } }, items: list.map((i) => ({ ...i, chargeable: false })) };
}

const MISSING_HOLD = "Falta baixar do StarChef o que já estava nesta comanda: sincronize (Ctrl + R) antes de cobrar.";
/** A cópia local desta comanda está sem os itens (a lista mudou e a releitura deles ainda não veio): com internet, baixa já. */
export const missingItems = (r: { command: Command }) => r.command.hold === MISSING_HOLD;

export async function commandItems(c: Ctx, command: unknown): Promise<{ command: Command; items: CommandItem[] }> {
  const key = id(command);
  try {
    const startedAt = nowIso();
    const d = (await c.api.request("GET", `/commands/${key}/items/`)) as { command?: Obj; items?: unknown };
    const items = ((Array.isArray(d.items) ? d.items : []) as Obj[]).map(toItem), known = new Set(items.map((i) => i.id));
    cloudClosed(c.h, key, known, startedAt); // o que a rede achava em aberto e o StarChef já fechou
    const fresh = toCommand(d.command ?? {});
    saveItems(c.h, key, fresh, items, startedAt);
    // A mesa trocada aqui e ainda na fila vale sobre a do StarChef: a tela mostra o mesmo que a cópia guardou.
    const now = cached(c.h).find((y) => y.id === key)?.last ?? fresh;
    const paid = chargedHere(c.h);
    return withPeers(c.h, key, now, withNotes(c.h, key, [...items, ...waiting(c.h, key).filter((q) => !known.has(q.id)).map(toWaiting)]).filter((i) => !paid.has(i.id)));
  } catch (e) {
    const x = cached(c.h).find((y) => y.id === key);
    if (!isOffline(e) || !x) return online(Promise.reject(e as Error));
    // Sem rede cobra pela última cópia (e pelo lançado aqui, que vai antes da venda). Se outro caixa cobrou nesse meio-tempo,
    // o StarChef recusa a venda ao chegar e ela fica na fila (F9) com o motivo.
    const paid = chargedHere(c.h), voided = voidedHere(c.h, key);
    const missing = !x.items && (x.last?.items ?? 0) > 0; // a lista chegou e os itens não (a rede caiu no meio da carga)
    const r = withPeers(c.h, key, offlineCommand(c.h, x), withNotes(c.h, key, [...(x.items ?? []).filter((i) => !voided.has(i.id)), ...pendingOf(c.h, x).map((q) => ({ ...toWaiting(q), waiting: !q.up, chargeable: q.qtyMilli > 0 }))]).filter((i) => !paid.has(i.id)));
    // sem internet de verdade, "sincronize" não resolve: cobra num caixa que já abriu esta comanda, ou espera a internet
    const cut = (c.h.raw.prepare("SELECT value v FROM settings WHERE key='lan.offline'").get() as { v: string } | undefined)?.v === "1";
    const hold = !cut ? MISSING_HOLD
      : "Este caixa não chegou a baixar do StarChef o que já estava nesta comanda: cobre num caixa que já a abriu, ou espere a internet voltar.";
    return missing && !r.command.hold ? { ...r, command: { ...r.command, hold } } : r;
  }
}

/**
 * Item que a venda traz e a comanda não tem mais: cobrado ou cancelado em outro lugar (ou aqui) depois de incluído. É o
 * caso da venda guardada e retomada mais tarde. Só responde quando a cópia tem os itens da comanda; sem eles não se sabe.
 */
export function goneFromCommand(h: Handle, command: string, ids: string[]): boolean {
  const x = cached(h).find((y) => y.id === command);
  if (!x?.items) return false;
  const gone = voidedByPeers(h, command);
  const open = new Set([...x.items.map((i) => i.id), ...pendingOf(h, x).map((q) => q.id), ...peerItems(h, command).map((p) => p.id), ...(holderOf(h, command)?.items ?? []).map((i) => i.item)].filter((i) => !gone.has(i)));
  return ids.some((i) => !open.has(i));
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
  // Também a já enviada, até a cópia daqui ser relida (Sincronizar ou canal ao vivo): depois disso vale a do StarChef, que
  // pode ser mais nova (o garçom trocou a observação pelo app).
  const read = cached(h).find((x) => x.id === command)?.read ?? "";
  for (const r of h.raw.prepare(`SELECT payload p FROM sync_outbox WHERE event_type='command.note' AND entity_id=? AND ${LIVE} AND (status<>'sent' OR coalesce(last_attempt_at,'') >= ?) ORDER BY seq`).all(command, read) as { p: string }[]) {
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
  const queued = c.h.raw.prepare("SELECT id, status s, attempts n FROM sync_outbox WHERE event_type='command.items' AND entity_id=? AND status IN ('pending','failed') AND json_extract(payload,'$.item.id')=?").get(key, itemId) as { id: string; s: string; n: number } | undefined;
  if (queued) {
    c.h.db.transaction((tx) => {
      c.h.raw.prepare("UPDATE sync_outbox SET payload=json_set(payload,'$.item.note',?) WHERE id=?").run(note, queued.id);
      // Já tentado: pode ter chegado lá com a observação de antes, e o StarChef ignora o resto de um lançamento repetido.
      // A troca vai também por conta própria, depois dele.
      if (queued.s === "failed" || queued.n > 0) enqueue(tx as unknown as Q, { eventType: "command.note", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { itemId, note } });
      audit(tx as unknown as Q, "command.note", "command_item", itemId, note.slice(0, 120), c.operatorId);
    });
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

export type OfflineTicket = (h: Handle, o: { label: string; serial: string; online?: boolean; /** "CANCELAMENTO"; sem ele, a rodada */ header?: string; items: { productId: string; qtyMilli: number; unit: "UN" | "KG"; description: string; note: string }[] }) => boolean;

/**
 * Manda a rodada à cozinha e imprime AQUI, por setor, nas impressoras do cadastro (com ou sem rede). O StarChef recebe a
 * rodada já impressa (`offline_printed`) e não manda outro cupom; sem nada impresso aqui, quem imprime é ele.
 */
export async function sendToKitchen(c: Ctx, command: unknown, print: OfflineTicket): Promise<{ offline: boolean; printed: boolean }> {
  const key = id(command), serial = randomUUID();
  // Há lançamento novo na fila: a rodada segue pela mesma fila, depois dele. Senão, é a rodada do que está no servidor.
  // A rodada recusada e descartada que não saiu em papel nenhum pode ir de novo; a impressa, não (o setor já a recebeu).
  // A rodada é UMA: o lançado aqui (na fila, ou já enviado e ainda fora da cópia) e o que a cópia traz sem enviar. Item
  // do StarChef fora dela faria a nuvem imprimir tudo de novo (só vale "já impresso" se a rodada cobre o pendente lá).
  const done = new Set((c.h.raw.prepare(`SELECT payload p FROM sync_outbox WHERE event_type='command.kitchen' AND entity_id=? AND (${LIVE} OR status='blocked' OR json_extract(payload,'$.printed')=1)`).all(key) as { p: string }[]).flatMap((r) => (JSON.parse(r.p) as { itemIds?: string[] }).itemIds ?? []));
  const x = cached(c.h).find((y) => y.id === key);
  const gone = new Set([...voidedHere(c.h, key), ...voidedByPeers(c.h, key), ...chargedHere(c.h), ...paidItems(c.h, key)]); // cancelado ou já cobrado não vai à cozinha
  const fits = (i: { id: string }) => !done.has(i.id) && !gone.has(i.id);
  const fresh = waiting(c.h, key).filter(fits);
  const round = (): CommandItem[] => {
    const all = new Map<string, CommandItem>();
    for (const i of [...(x?.items ?? []).filter((y) => !y.sent), ...(x ? pendingOf(c.h, x).filter((q) => q.up) : []).map(toWaiting), ...fresh.map(toWaiting)]) if (fits(i)) all.set(i.id, i);
    return withNotes(c.h, key, [...all.values()]);
  };
  const ticket = (items: CommandItem[]) => items.map((i) => ({ productId: i.productId, qtyMilli: i.qtyMilli, unit: i.unit, description: i.description, note: i.note }));
  if (fresh.length === 0) {
    let d: { command?: Obj; items?: unknown };
    try {
      d = (await c.api.request("GET", `/commands/${key}/items/`)) as { command?: Obj; items?: unknown };
    } catch (e) {
      // Sem rede: a rodada é o que estava pendente no último contato (e ainda não saiu por este terminal).
      if (!isOffline(e) || !x) return online(Promise.reject(e as Error));
      const pending = round();
      if (pending.length === 0) throw new DomainError("Não há itens pendentes para enviar à cozinha.");
      return c.h.db.transaction((tx) => {
        const printed = print(c.h, { label: x.number, serial, online: e instanceof LocalOnly, items: ticket(pending) });
        enqueue(tx as unknown as Q, { eventType: "command.kitchen", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { serial, printed, itemIds: pending.map((i) => i.id) } });
        audit(tx as unknown as Q, "command.kitchen.offline", "command", key, printed ? "impresso aqui" : "aguarda servidor", c.operatorId);
        return { offline: true, printed };
      });
    }
    const pending = withNotes(c.h, key, ((Array.isArray(d.items) ? d.items : []) as Obj[]).filter((r) => str(r.status) === "pending").map(toItem));
    if (pending.length === 0) throw new DomainError("Não há itens pendentes para enviar à cozinha.");
    const label = str(d.command?.number) || (x?.number ?? "");
    const printed = print(c.h, { label, serial, online: true, items: ticket(pending) });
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
  const label = x?.number ?? "", items = round();
  return c.h.db.transaction((tx) => {
    const printed = print(c.h, { label, serial, online: isLocal(c), items: ticket(items) });
    enqueue(tx as unknown as Q, { eventType: "command.kitchen", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { serial, printed, itemIds: items.map((q) => q.id) } });
    audit(tx as unknown as Q, "command.kitchen.offline", "command", key, printed ? "impresso aqui" : "aguarda servidor", c.operatorId);
    return { offline: true, printed };
  });
}

/** Cancelar item da comanda. Quem autoriza é a senha do restaurante (o StarChef só pede se o item já foi para a cozinha). */
export async function voidItem(c: Ctx, command: unknown, item: unknown, input: { reason: unknown; cashPassword: unknown }, print?: OfflineTicket): Promise<void> {
  const reason = str(input.reason).replace(/\s+/g, " ").trim().slice(0, 200);
  if (reason.length < 3) throw new DomainError("Informe o motivo.");
  const key = id(command), itemId = id(item);
  // o cliente está pagando este item em outro caixa: tirá-lo agora faria a venda de lá cobrar o que não existe mais
  const held = holderOf(c.h, key);
  if (held && held.holder !== selfOf(c.h)) throw new DomainError(`Comanda em cobrança em ${peerName(c.h, held.holder)}: cancele o item lá, ou espere a cobrança terminar.`);
  if (voidedHere(c.h, key).has(itemId)) return; // já cancelado aqui (tela antiga, clique dobrado): um cancelamento só
  if (chargedHere(c.h).has(itemId)) throw new DomainError("Este item já foi cobrado neste terminal: para devolver, cancele a venda em Pedidos (F2).");
  c.h.db.transaction((tx) => {
    // Lançado aqui e ainda na fila: sai da fila e nada vai ao StarChef (lá ele nunca existiu). Já tentado sem resposta
    // ("failed", ou de volta à fila pelo Reenviar, com a tentativa contada): pode ter chegado lá, então vai o cancelamento
    // também (se não chegou, o StarChef responde "não existe").
    const queued = c.h.raw.prepare("SELECT id, status s, attempts n, payload p FROM sync_outbox WHERE event_type='command.items' AND entity_id=? AND status IN ('pending','failed','blocked') AND json_extract(payload,'$.item.id')=?").get(key, itemId) as { id: string; s: string; n: number; p: string } | undefined;
    if (queued) {
      // Já saiu no papel do setor pela rodada feita aqui (que espera este lançamento na fila): o StarChef não vai saber do
      // item, então não manda o cancelamento. Sai daqui, senão a cozinha prepara o que ninguém vai pagar.
      const printed = c.h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='command.kitchen' AND entity_id=? AND status<>'sent' AND json_extract(payload,'$.printed')=1 AND EXISTS (SELECT 1 FROM json_each(json_extract(payload,'$.itemIds')) WHERE value=?)").get(key, itemId);
      if (printed && print) {
        const q = (JSON.parse(queued.p) as { item: Queued }).item;
        print(c.h, { label: cached(c.h).find((x) => x.id === key)?.number ?? "", serial: randomUUID(), online: isLocal(c), header: "CANCELAMENTO",
          items: [{ productId: q.productId, qtyMilli: q.qtyMilli, unit: q.unit, description: q.description, note: reason }] });
      }
      if (queued.s === "failed" || queued.n > 0) enqueue(tx as unknown as Q, { eventType: "command.void", entityType: "command", entityId: key, operatorId: c.operatorId, payload: { itemId, reason } });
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

/**
 * Mesa cujo pedido já foi cobrado AQUI (a venda tem o id do pedido): livre, mesmo que o StarChef ainda não tenha recebido
 * a venda ou que a cópia das mesas seja de antes dela. Senão a conta paga voltaria à tela, e a mesa não abriria de novo.
 */
const settledHere = (h: Handle, tables: Table[]): Table[] => {
  const sold = h.raw.prepare("SELECT 1 FROM sales WHERE id=?");
  return tables.map((t) => (t.order && sold.get(t.order.id) ? { ...t, order: null, status: t.status === "occupied" && !t.commands.some((x) => x.occupied) ? "free" : t.status } : t));
};
/**
 * O mapa que veio do StarChef com as comandas que mudaram de mesa AQUI e ainda estão a caminho (`seatedHere`): saem da mesa
 * antiga e entram na nova. Senão a comanda desvinculada voltava para a mesa, e a vazia vinculada sumia da nova.
 */
const reseat = (h: Handle, tables: Table[], since: string): Table[] => {
  const moved = new Map(cached(h).filter(seatedHere(h, since)).map((x) => [x.id, x]));
  if (moved.size === 0) return tables;
  const here = chargedHere(h);
  return tables.map((t) => {
    const kept = t.commands.filter((x) => { const m = moved.get(x.id); return !m || m.last!.tableId === t.id; }), has = new Set(kept.map((x) => x.id));
    const came = [...moved.values()].filter((m) => m.last!.tableId === t.id && !has.has(m.id)).map((m) => offlineCommand(h, m, here)).filter((x) => x.tableId === t.id);
    if (came.length === 0 && kept.length === t.commands.length) return t;
    const commands = [...kept, ...came];
    return { ...t, commands, status: came.some((x) => x.occupied) ? "occupied" : t.status === "occupied" && commands.length === 0 && !t.order ? "free" : t.status };
  });
};
/** Mesas da loja. Sem rede: as do último contato, com as comandas como estão aqui (lançado sem rede incluído). */
export async function listTables(c: Ctx): Promise<Table[]> {
  const q = new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100", ordering: "number" }), startedAt = nowIso();
  try {
    // Todas as páginas: casa com mais de 100 mesas não perde as últimas no mapa (nem a conta delas aqui).
    const rows: Obj[] = [];
    for (let page = 1; page <= 10; page++) {
      q.set("page", String(page));
      const d = (await c.api.request("GET", `/tables/?${q}`)) as { results?: unknown; next?: unknown };
      rows.push(...((Array.isArray(d.results) ? d.results : []) as Obj[]));
      if (!d.next) break;
    }
    const listed = rows.map((r): Table => {
      const o = r.current_order as Obj | null | undefined;
      return { id: str(r.id), number: str(r.number), sector: str(r.sector_name), status: str(r.status), capacity: Number(r.capacity) > 0 ? Math.min(Number(r.capacity), 99) : 4,
        commands: ((Array.isArray(r.active_commands) ? r.active_commands : []) as Obj[]).map(toCommand),
        order: o && str(o.id) ? { id: str(o.id), guests: Number(o.guests) || 0, totalCents: cents(o.total), items: 0, here: false } : null };
    });
    if (!c.h.raw.open) return listed;
    const tables = reseat(c.h, listed, startedAt);
    save(c.h, "tables.cache", tables);
    return settledHere(c.h, tables);
  } catch (e) {
    const old = isOffline(e) ? saved<Table[]>(c.h, "tables.cache") : null;
    if (!old) return online(Promise.reject(e as Error));
    const here = chargedHere(c.h), copy = cached(c.h), cards = copy.map((x) => offlineCommand(c.h, x, here)), cut = !(e instanceof LocalOnly); // a cópia de sempre não é "sem conexão"
    const listedAt = new Map(copy.map((x) => [x.id, x.last?.tableId ?? null]));
    return settledHere(c.h, old).map((t) => {
      const here = cards.filter((x) => x.tableId === t.id && x.occupied);
      // a que estava em uso e já foi cobrada (ou foi para outra mesa) saiu desta; a vinculada ainda vazia fica
      const rest = here.length ? here : t.commands.map((x) => ({ was: x, now: cards.find((y) => y.id === x.id) ?? { ...x, offline: true } }))
        .filter(({ was, now }) => (now.occupied || !was.occupied) && (now.tableId === t.id || (!now.tableId && listedAt.get(now.id) !== t.id))).map(({ now }) => now);
      const left = t.status === "occupied" && !t.order && t.commands.length > 0 && rest.length === 0;
      return { ...t, capacity: t.capacity || 4, order: t.order ? { ...t.order, ...(cut ? { offline: true } : {}) } : null, status: here.length ? "occupied" : left ? "free" : t.status, commands: rest };
    });
  }
}
/** Mesa da comanda na cópia daqui: a lista e o mapa mostram já; o StarChef recebe pela fila. */
const moveCards = (h: Handle, pick: (x: Cached) => boolean, tableId: string | null) => {
  const tables = saved<Table[]>(h, "tables.cache"), t = tableId ? tables?.find((y) => y.id === tableId) : null;
  const here = chargedHere(h), moved = new Set<string>();
  store(h, cached(h).map((x) => {
    if (!pick(x) || !x.last) return x;
    moved.add(x.id);
    return { ...x, reused: settledCopy(h, x, new Set([...paidItems(h, x.id), ...here])), last: { ...x.last, tableId, table: t?.number ?? null } };
  }));
  // O mapa guardado também: a comanda sai da mesa antiga (que fica livre se era a única) e, vazia, aparece na nova.
  if (!tables || moved.size === 0) return;
  const cards = cached(h).filter((x) => moved.has(x.id)).map((x) => offlineCommand(h, x, here));
  save(h, "tables.cache", tables.map((y) => {
    const kept = (y.commands ?? []).filter((x) => !moved.has(x.id)); // cópia antiga ou incompleta: sem a lista
    if (y.id === tableId) return { ...y, status: cards.some((x) => x.occupied) ? "occupied" : y.status, commands: [...kept, ...cards] };
    if (kept.length === (y.commands ?? []).length) return y;
    return { ...y, commands: kept, status: y.status === "occupied" && kept.length === 0 && !y.order ? "free" : y.status };
  }));
};
/** Os cartões que estão nesta mesa agora, com o que foi cobrado e trocado aqui. */
const cardsAt = (h: Handle, tableId: string): Command[] => {
  const here = chargedHere(h);
  return cached(h).filter((x) => x.last?.tableId === tableId).map((x) => offlineCommand(h, x, here)).filter((x) => x.tableId === tableId);
};
/**
 * "Comandas por mesa" do restaurante (0 = sem limite), conferido na cópia daqui como o StarChef confere lá: vincular
 * além do limite seria recusado depois, pela fila. `moving`: as comandas que estão indo para a mesa.
 */
function seats(h: Handle, tableId: string, moving: string[]) {
  const limit = loadReference(h).maxCommandsPerTable ?? 0;
  if (limit <= 0) return;
  // só as em uso AGORA: a comanda já cobrada (até a venda ainda na fila) não pode barrar (o StarChef confere de novo)
  const seated = cardsAt(h, tableId).filter((x) => x.occupied && !moving.includes(x.id)).length;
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
  const a = id(from), b = id(to), going = new Set(cardsAt(c.h, a).map((x) => x.id));
  seats(c.h, b, [...going]);
  c.h.db.transaction((tx) => {
    enqueue(tx as unknown as Q, { eventType: "command.transfer", entityType: "table", entityId: a, operatorId: c.operatorId, payload: { to: b } });
    moveCards(c.h, (x) => going.has(x.id), b);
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
  // Por nome e criação: só por nome, homônimos trocavam de página entre uma leitura e outra (um repetia, outro faltava).
  const all = new Map<string, SavedCustomer>();
  for (let page = 1; all.size < MAX_SAVED && page <= 500; page++) {
    const d = (await c.api.request("GET", `/customers/?${new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100", ordering: "name,created_at", page: String(page) })}`)) as { results?: unknown; next?: unknown };
    for (const x of ((Array.isArray(d.results) ? d.results : []) as Obj[]).map(toSaved)) all.set(x.id, x);
    if (!d.next) break;
  }
  save(c.h, CUSTOMERS, [...all.values()].slice(0, MAX_SAVED));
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
