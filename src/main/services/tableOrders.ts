/**
 * PEDIDO DE MESA, sem comanda: a conta é da mesa. O pedido é uma venda guardada AQUI (com ou sem internet) cujo id é o do
 * pedido no StarChef. Ele chega lá pela fila, sempre pelo mesmo UUID (`/orders/submit/`, que só acrescenta o que é novo):
 *
 * - abrir (primeiro item ou número de pessoas): o pedido vazio, com a mesa e as pessoas — a mesa fica ocupada para todos;
 * - enviar à cozinha: imprime aqui, por setor, e manda os itens com a rodada (`kitchen`), já marcada como impressa;
 * - antes da cozinha o item é só daqui: observação e retirada não dependem de ninguém;
 * - depois da cozinha, cancelar vai ao StarChef (`void`, com motivo) e sai o cupom de cancelamento no setor;
 * - cobrar: a venda vai para o PDV; concluída, vai pelo mesmo UUID com os pagamentos — o StarChef fecha e libera a mesa.
 */
import { randomUUID } from "node:crypto";

import type { Table, TableOrderView } from "../../shared/ipc.ts";
import { addItem, cancelItem, configure, type ItemOptions, netOf, newSale, parseSale, type Sale, type SaleItem } from "../../shared/sale.ts";
import { ApiError } from "../backend/api.ts";
import { getProduct } from "../backend/catalog.ts";
import type { Handle } from "../database/index.ts";
import { type Ctx, isOffline, listTables, online, toItem } from "./commands.ts";
import { audit, DomainError, enqueue, nowIso, type Q } from "./common.ts";

type Obj = Record<string, unknown>;
type Info = { id: string; number: string; sector: string; capacity: number };
/** `synced`: a abertura já foi para a fila (o StarChef conhece o pedido, ou vai conhecer). */
type Stored = { table: Info; sale: Sale; openedAt: string; synced: boolean; charging?: boolean };
/** Imprime nos setores o que falta da venda; `remove`: só os cancelamentos. Devolve quantos cupons saíram daqui. */
export type TablePrint = (h: Handle, sale: Sale, label: string, only?: "remove") => number;

const KEY = "table.orders", MAX_GUESTS = 99;
const EVENTS = "('table.order','table.void','table.release')";
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const uuid = (v: unknown) => { const s = str(v); if (!/^[0-9a-f-]{32,36}$/i.test(s)) throw new DomainError("Identificador inválido."); return s; };

const all = (h: Handle): Stored[] => {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(KEY) as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as Stored[]) : [];
};
const save = (h: Handle, list: Stored[]) =>
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(KEY, JSON.stringify(list), nowIso());
const put = (h: Handle, s: Stored) => save(h, [...all(h).filter((x) => x.table.id !== s.table.id), s]);
const drop = (h: Handle, tableId: string) => save(h, all(h).filter((x) => x.table.id !== tableId));


const live = (s: Sale) => s.items.filter((i) => !i.cancelled);
const sent = (s: Sale) => live(s).filter((i) => (s.kitchen?.[i.id] ?? 0) > 0);
const view = (s: Stored, offline?: boolean): TableOrderView => ({ table: s.table, sale: s.sale, guests: s.sale.table?.guests ?? 0, saved: true, charging: s.charging === true, ...(offline ? { offline } : {}) });

/** Eventos da mesa ainda não entregues (na fila ou indo agora). */
const queued = (h: Handle, orderId: string) =>
  (h.raw.prepare(`SELECT count(*) n FROM sync_outbox WHERE event_type IN ${EVENTS} AND entity_id=? AND status NOT IN ('sent','blocked')`).get(orderId) as { n: number }).n > 0;

/** O estado da mesa para o StarChef: as pessoas e o que já foi à cozinha (o resto ainda é só daqui). */
function snapshot(c: Ctx, s: Stored, kitchen?: { serial: string; printed: boolean }) {
  const t = s.sale.table!;
  // Uma foto mais nova substitui a que ainda nem saiu (sem rodada de cozinha): a fila não manda estados velhos.
  const old = "event_type='table.order' AND entity_id=? AND status IN ('pending','failed') AND json_extract(payload,'$.kitchen') IS NULL";
  // A foto trocada já foi tentada sem resposta (pode ter aberto a mesa lá): a nova herda as tentativas, e liberar a mesa
  // continua avisando o StarChef.
  const tried = (c.h.raw.prepare(`SELECT max(attempts) n FROM sync_outbox WHERE ${old}`).get(s.sale.id) as { n: number | null }).n ?? 0;
  c.h.raw.prepare(`DELETE FROM sync_outbox WHERE ${old}`).run(s.sale.id);
  enqueue(c.h.db as unknown as Q, { eventType: "table.order", entityType: "table_order", entityId: s.sale.id, operatorId: c.operatorId,
    payload: { tableId: t.id, number: t.number, guests: t.guests, items: sent(s.sale), ...(kitchen ? { kitchen } : {}) } });
  if (tried) c.h.raw.prepare("UPDATE sync_outbox SET attempts=? WHERE seq=(SELECT max(seq) FROM sync_outbox WHERE event_type='table.order' AND entity_id=?)").run(tried, s.sale.id);
  s.synced = true;
}

async function tableInfo(c: Ctx, tableId: string): Promise<Table> {
  const t = (await listTables(c)).find((x) => x.id === tableId);
  if (!t) throw new DomainError("Mesa não encontrada. Sincronize o terminal.");
  return t;
}

/** Item do StarChef (pedido aberto em outro terminal, ou lançado lá) como linha da venda daqui, já contada como na cozinha. */
function fromServer(h: Handle, r: Obj, seq: number): SaleItem | null {
  if (["cancelled", "comped"].includes(str(r.status))) return null;
  const i = toItem(r);
  if (!i.qtyMilli || !i.productId) return null;
  return { id: i.id, productId: i.productId, seq, code: getProduct(h, i.productId)?.code || "-", description: i.description.slice(0, 180) || "Item", unit: i.unit, qtyMilli: i.qtyMilli,
    unitCents: i.chargeable ? i.unitCents : Math.round((i.totalCents * 1000) / i.qtyMilli), discountCents: 0, surchargeCents: 0, cancelled: false, options: i.note ? { variationIds: [], addonIds: [], note: i.note } : null };
}
/**
 * Os pedidos de mesa abertos, como o StarChef os tem: baixados no login, no Sincronizar e pelo canal ao vivo. Também os
 * abertos AQUI: o garçom lança no mesmo pedido pelo app, e é por esta cópia que os itens dele entram na conta daqui.
 */
const REMOTE = "tables.remote";
const remotes = (h: Handle): Record<string, Obj> => {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(REMOTE) as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as Record<string, Obj>) : {};
};
/** O pedido fechado em outro lugar (cobrado ou cancelado no StarChef, ou por outro caixa). */
const CLOSED = ["paid", "cancelled", "refunded"];
/** A mesa daqui cujo pedido acabou lá fora sai deste terminal. Só o que ainda nem foi à cozinha fica, num pedido novo. */
function closeElsewhere(c: Ctx, orderId: string, status: string) {
  c.h.db.transaction(() => {
    const s = all(c.h).find((x) => x.sale.id === orderId); // relido: o caixa pode ter mexido na mesa durante a consulta
    if (!s || s.charging || queued(c.h, orderId)) return;
    const left = live(s.sale).filter((i) => (s.sale.kitchen?.[i.id] ?? 0) === 0);
    drop(c.h, s.table.id);
    if (left.length) put(c.h, { table: s.table, openedAt: nowIso(), synced: false, sale: { ...newSale(randomUUID()), table: s.sale.table, items: left } });
    audit(c.h.db as unknown as Q, "table.closed_elsewhere", "table_order", orderId, `mesa ${s.table.number}: ${status}${left.length ? `, ${left.length} item(ns) não enviado(s) em pedido novo` : ""}`, c.operatorId);
  });
}
/** As mesas (guardadas) e o pedido de cada uma. Sem rede no meio: fica a cópia anterior. Pedido que fechou no meio: fica fora. */
export async function refreshTableOrders(c: Ctx): Promise<void> {
  const out: Record<string, Obj> = {};
  const tables = await listTables(c);
  for (const t of tables) {
    if (!t.order) continue;
    try {
      out[t.order.id] = (await c.api.request("GET", `/orders/${t.order.id}/`)) as Obj;
    } catch (e) {
      if (isOffline(e) || !(e instanceof ApiError)) throw e;
    }
  }
  if (!c.h.raw.open) return;
  c.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(REMOTE, JSON.stringify(out), nowIso());
  // As mesas abertas aqui cujo pedido não está mais em mesa nenhuma: cobrado ou cancelado por outro caixa. Sem isto a
  // conta paga seguia aberta neste terminal para sempre. Quem responde é o pedido (a lista pode ser de antes de ele chegar).
  for (const s of all(c.h)) {
    if (!s.synced || s.charging || out[s.sale.id] || queued(c.h, s.sale.id)) continue;
    try {
      const status = str(((await c.api.request("GET", `/orders/${s.sale.id}/`)) as Obj).status);
      if (!c.h.raw.open) return;
      if (CLOSED.includes(status)) closeElsewhere(c, s.sale.id, status);
    } catch (e) {
      if (isOffline(e) || !(e instanceof ApiError)) throw e; // recusado ou desconhecido lá: a conta daqui fica como está
    }
  }
}
/** O pedido como o StarChef o tem: a cópia guardada (a operação não pergunta ao servidor). */
async function remoteOrder(c: Ctx, orderId: string): Promise<Obj | null> {
  try {
    return (await c.api.request("GET", `/orders/${orderId}/`)) as Obj;
  } catch (e) {
    if (!isOffline(e)) throw e;
    return remotes(c.h)[orderId] ?? null;
  }
}

/** O que está no StarChef e não está aqui (outro terminal lançou): entra, como já enviado. */
async function merge(c: Ctx, s: Stored): Promise<boolean> {
  const d = await remoteOrder(c, s.sale.id);
  if (!d) return false;
  const known = new Set(s.sale.items.map((i) => i.id));
  let seq = s.sale.items.reduce((m, i) => Math.max(m, i.seq), 0), changed = false;
  for (const r of (Array.isArray(d.items) ? d.items : []) as Obj[]) {
    if (known.has(str(r.id))) {
      // Cancelado no StarChef (garçom, outro caixa): sai da conta. Sem marca de cozinha: o cupom de cancelamento é de quem cancelou.
      const mine = s.sale.items.find((i) => i.id === str(r.id))!;
      if (mine.cancelled || !["cancelled", "comped"].includes(str(r.status))) continue;
      const { [mine.id]: _gone, ...kitchen } = s.sale.kitchen ?? {};
      s.sale = { ...cancelItem(s.sale, mine.id, "Cancelado no StarChef"), kitchen };
      changed = true;
      continue;
    }
    const item = fromServer(c.h, r, seq + 1);
    if (!item) continue;
    seq++; changed = true;
    s.sale = { ...s.sale, items: [...s.sale.items, item], kitchen: { ...s.sale.kitchen, [item.id]: item.qtyMilli } };
  }
  return changed;
}

/** O mapa de mesas: as do StarChef (ou as guardadas, sem rede) com os pedidos deste terminal por cima — inclusive o ainda não enviado. */
export async function tablesMap(c: Ctx): Promise<Table[]> {
  const mine = new Map(all(c.h).map((s) => [s.table.id, s]));
  return (await listTables(c)).map((t) => {
    const s = mine.get(t.id);
    if (!s) return t;
    const items = live(s.sale);
    return { ...t, status: "occupied", order: { id: s.sale.id, guests: s.sale.table?.guests ?? 0, totalCents: items.reduce((a, i) => a + netOf(i), 0), items: items.length, here: true, ...(s.charging ? { charging: true } : {}) } };
  });
}

/** A mesa na tela do pedido. Livre: um pedido novo, que só passa a existir com o primeiro item ou as pessoas. */
export async function openTable(c: Ctx, raw: unknown): Promise<TableOrderView> {
  const tableId = uuid(raw), here = all(c.h).find((x) => x.table.id === tableId);
  if (here) {
    if (here.charging || !here.synced || queued(c.h, here.sale.id)) return view(here); // no pagamento a cópia guardada não muda
    try {
      if (await merge(c, here)) put(c.h, here);
      return view(here);
    } catch (e) {
      if (isOffline(e) || (e instanceof ApiError && e.status === 404)) return view(here, isOffline(e) || undefined);
      throw e;
    }
  }
  const t = await tableInfo(c, tableId);
  const info: Info = { id: t.id, number: t.number, sector: t.sector, capacity: t.capacity };
  if (t.commands.length) throw new DomainError(`A mesa ${t.number} está com comanda${t.commands.length > 1 ? "s" : ""}: abra pela comanda (F4).`);
  if (t.order) {
    // Aberta em outro terminal: este passa a atender também, com o que já está lá.
    const d = await remoteOrder(c, t.order.id);
    if (!d) throw new DomainError(`A mesa ${t.number} está aberta em outro terminal e o pedido dela ainda não chegou a este: use Sincronizar (Ctrl + R).`);
    if (str(d.status) !== "open") throw new DomainError(`O pedido da mesa ${t.number} já está em pagamento ou fechado. Atualize as mesas.`);
    const s: Stored = { table: info, openedAt: nowIso(), synced: true, sale: { ...newSale(t.order.id), table: { id: t.id, number: t.number, guests: Number(d.guests) || 0 } } };
    await merge(c, s);
    put(c.h, s);
    audit(c.h.db as unknown as Q, "table.adopt", "table_order", s.sale.id, `mesa ${t.number}`, c.operatorId);
    return view(s);
  }
  const s: Stored = { table: info, openedAt: nowIso(), synced: false, sale: { ...newSale(randomUUID()), table: { id: t.id, number: t.number, guests: 0 } } };
  return { ...view(s), saved: false };
}

/** O pedido guardado da mesa; sem ele, abre (consulta a mesa, com ou sem rede). */
async function stored(c: Ctx, tableId: string): Promise<Stored> {
  const here = all(c.h).find((x) => x.table.id === tableId);
  if (here) {
    if (here.charging) throw new DomainError(`A mesa ${here.table.number} está no pagamento: conclua ou volte à mesa pela tela de venda.`);
    return here;
  }
  const v = await openTable(c, tableId);
  const s = all(c.h).find((x) => x.table.id === tableId);
  return s ?? { table: v.table, sale: v.sale, openedAt: nowIso(), synced: false };
}
const ensureOpen = (c: Ctx, s: Stored) => { if (!s.synced) snapshot(c, s); };

export async function launchTable(c: Ctx, raw: unknown, input: { productId: unknown; qtyMilli: unknown; options: ItemOptions | null }): Promise<TableOrderView> {
  const p = getProduct(c.h, str(input.productId));
  if (!p) throw new DomainError("Produto não está no catálogo.");
  const q = input.qtyMilli as number;
  if (!Number.isSafeInteger(q) || q <= 0 || (p.unit === "UN" && q % 1000 !== 0)) throw new DomainError("Quantidade inválida.");
  const o = input.options;
  if (p.requiresVariation && !o?.variationIds.length) throw new DomainError(`${p.description} exige variação.`);
  const s = await stored(c, uuid(raw)), chosen = o ? configure(p, o) : { description: p.description, unitCents: p.unitCents };
  s.sale = addItem(s.sale, { productId: p.id, code: p.code || "-", description: chosen.description.slice(0, 180), unit: p.unit, unitCents: chosen.unitCents, qtyMilli: q, options: o }, randomUUID());
  c.h.db.transaction(() => { ensureOpen(c, s); put(c.h, s); });
  return view(s);
}

/** Pessoas sentadas: o salão vê as cadeiras ocupadas. Vai ao StarChef pela fila. */
export async function setGuests(c: Ctx, raw: unknown, n: unknown): Promise<TableOrderView> {
  if (!Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > MAX_GUESTS) throw new DomainError(`Pessoas entre 0 e ${MAX_GUESTS}.`);
  const s = await stored(c, uuid(raw));
  if (s.sale.table!.guests === n && s.synced) return view(s);
  s.sale = { ...s.sale, table: { ...s.sale.table!, guests: n as number } };
  c.h.db.transaction(() => { snapshot(c, s); put(c.h, s); });
  return view(s);
}

/** Observação ("sem cebola") do item que ainda não foi para a cozinha: é só daqui, muda sem rede. */
export async function noteTable(c: Ctx, raw: unknown, item: unknown, text: unknown): Promise<TableOrderView> {
  const s = await stored(c, uuid(raw)), id = str(item), note = str(text).trim().slice(0, 500);
  const i = live(s.sale).find((x) => x.id === id);
  if (!i) throw new DomainError("Item não encontrado.");
  if ((s.sale.kitchen?.[id] ?? 0) > 0) throw new DomainError("Este item já foi para a cozinha: a observação não muda mais.");
  s.sale = { ...s.sale, items: s.sale.items.map((x) => (x.id === id ? { ...x, options: { ...(x.options ?? { variationIds: [], addonIds: [] }), note } } : x)) };
  put(c.h, s);
  return view(s);
}

/**
 * Cancelar um item, sempre com motivo. Antes da cozinha: só daqui (fica cancelado na conta, com o motivo). Depois: o
 * StarChef cancela e o setor recebe o cupom de cancelamento. Sem rede, ou com envio da mesa na fila, vai depois dele.
 */
export async function voidTableItem(c: Ctx, raw: unknown, item: unknown, input: { reason: unknown; cashPassword: unknown }, print: TablePrint): Promise<TableOrderView> {
  const s = await stored(c, uuid(raw)), id = str(item);
  const i = live(s.sale).find((x) => x.id === id);
  if (!i) throw new DomainError("Item não encontrado.");
  const reason = str(input.reason).replace(/\s+/g, " ").trim().slice(0, 200);
  if (reason.length < 3) throw new DomainError("Informe o motivo do cancelamento.");
  if ((s.sale.kitchen?.[id] ?? 0) === 0) {
    s.sale = cancelItem(s.sale, id, reason);
    c.h.db.transaction(() => { audit(c.h.db as unknown as Q, "table.item.cancel", "table_order_item", id, `${i.description}: ${reason}`.slice(0, 250), c.operatorId); put(c.h, s); });
    return view(s);
  }
  // Com a abertura do caixa ainda na fila, o StarChef não libera o cancelamento sem senha: vai pela fila, depois dela.
  let offline = queued(c.h, s.sale.id) || !!c.h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='cash.opened' AND status NOT IN ('sent','blocked')").get();
  if (!offline) {
    try {
      const password = str(input.cashPassword).slice(0, 200);
      await c.api.request("DELETE", `/orders/${s.sale.id}/items/${id}/void/`, { reason, offline_printed: true, checkout: true, ...(password ? { cash_password: password } : {}) });
    } catch (e) {
      if (!isOffline(e)) return online(Promise.reject(e as Error));
      offline = true;
    }
  }
  s.sale = cancelItem(s.sale, id, reason);
  c.h.db.transaction(() => {
    print(c.h, s.sale, `MESA ${s.table.number}`, "remove");
    const { [id]: _gone, ...kitchen } = s.sale.kitchen ?? {};
    s.sale = { ...s.sale, kitchen };
    if (offline) enqueue(c.h.db as unknown as Q, { eventType: "table.void", entityType: "table_order", entityId: s.sale.id, operatorId: c.operatorId, payload: { itemId: id, reason } });
    audit(c.h.db as unknown as Q, offline ? "table.void.offline" : "table.void", "table_order_item", id, `${i.description}: ${reason}`.slice(0, 250), c.operatorId);
    put(c.h, s);
  });
  return view(s);
}

/** Rodada da cozinha: imprime aqui, por setor (com ou sem rede), e o StarChef recebe os itens já como impressos. */
export async function tableKitchen(c: Ctx, raw: unknown, print: TablePrint): Promise<{ view: TableOrderView; printed: boolean }> {
  const s = await stored(c, uuid(raw));
  const fresh = live(s.sale).filter((i) => i.productId && (s.sale.kitchen?.[i.id] ?? 0) < i.qtyMilli);
  if (fresh.length === 0) throw new DomainError("Não há itens novos para enviar à cozinha.");
  return c.h.db.transaction(() => {
    const printed = print(c.h, s.sale, `MESA ${s.table.number}`) > 0;
    const kitchen: Record<string, number> = { ...s.sale.kitchen };
    for (const i of live(s.sale)) if (i.productId) kitchen[i.id] = i.qtyMilli;
    s.sale = { ...s.sale, kitchen };
    snapshot(c, s, { serial: randomUUID(), printed });
    audit(c.h.db as unknown as Q, "table.kitchen", "table_order", s.sale.id, `mesa ${s.table.number}: ${fresh.length} item(ns)${printed ? ", impresso aqui" : ""}`, c.operatorId);
    put(c.h, s);
    return { view: view(s), printed };
  });
}

/** Leva a conta da mesa para a venda do PDV. A mesa fica "no pagamento" até concluir ou voltar. */
export async function takeTable(c: Ctx, raw: unknown): Promise<Sale> {
  const s = await stored(c, uuid(raw));
  // O que o garçom lançou (ou cancelou) com a tela aberta entra na conta que vai para o pagamento.
  if (s.synced && !queued(c.h, s.sale.id)) await merge(c, s).catch(() => false);
  if (live(s.sale).length === 0) throw new DomainError("A mesa ainda não tem consumo.");
  s.charging = true;
  c.h.db.transaction(() => { ensureOpen(c, s); put(c.h, s); });
  return s.sale;
}

/**
 * Itens cancelados no pagamento que o StarChef conhece: o que a mesa já tinha mandado (pela cópia guardada dela, que não
 * muda durante o pagamento) ou o que foi aos setores com a venda no PDV. Só a marca da venda não basta: "Enviar para os
 * setores" depois de cancelar tira o item dela, e o cancelamento nunca chegaria ao StarChef.
 */
const cancelledAtPay = (sale: Sale, old: Stored | undefined) =>
  sale.items.filter((i) => i.cancelled && Math.max(sale.kitchen?.[i.id] ?? 0, old?.sale.kitchen?.[i.id] ?? 0) > 0);

/** Desistiu do pagamento: a venda (com o que mudou no PDV) volta a ser o pedido da mesa. */
export function giveBackTable(c: Ctx, raw: unknown, print: TablePrint): null {
  const h = c.h;
  let sale: Sale;
  try { sale = parseSale(raw); } catch (e) { throw new DomainError(e instanceof Error ? e.message : "Venda inválida."); }
  if (!sale.table) throw new DomainError("Esta venda não é de mesa.");
  if (sale.payments.length) throw new DomainError("Remova os pagamentos antes de voltar à mesa.");
  const old = all(h).find((x) => x.sale.id === sale.id);
  const { coupon: _c, approval: _a, ...back } = sale;
  const s: Stored = { table: old?.table ?? { id: sale.table.id, number: sale.table.number, sector: "", capacity: 4 }, openedAt: old?.openedAt ?? nowIso(), synced: old?.synced ?? true, sale: back };
  h.db.transaction(() => {
    // Cancelado no pagamento depois de enviado: cancela também no StarChef e no setor, como na tela da mesa. Sem isto a
    // mesa ficava com consumo que não aparece: não cobrava ("sem consumo") nem liberava ("tem consumo").
    const gone = cancelledAtPay(sale, old);
    if (gone.length) {
      print(h, sale, `MESA ${s.table.number}`, "remove"); // só o que o setor ainda não recebeu como cancelado
      const kitchen = { ...sale.kitchen };
      for (const i of gone) {
        delete kitchen[i.id];
        enqueue(h.db as unknown as Q, { eventType: "table.void", entityType: "table_order", entityId: sale.id, operatorId: c.operatorId, payload: { itemId: i.id, reason: i.cancelReason ?? "Cancelado no pagamento" } });
        audit(h.db as unknown as Q, "table.void.offline", "table_order_item", i.id, `${i.description}: ${i.cancelReason ?? "cancelado no pagamento"}`.slice(0, 250), c.operatorId);
      }
      s.sale = { ...s.sale, kitchen };
    }
    // Lançado e mandado aos setores com a conta no PDV: o StarChef recebe a rodada, já impressa aqui.
    if (old && sent(s.sale).some((i) => !((old.sale.kitchen?.[i.id] ?? 0) > 0))) snapshot(c, s, { serial: randomUUID(), printed: true });
    put(h, s);
  });
  return null;
}

/**
 * Ao abrir o PDV: mesa "no pagamento" sem a venda dela guardada (queda entre levar a conta e gravar o rascunho, ou
 * rascunho ilegível) volta a ser só uma mesa aberta. Sem isto ela ficava presa: não aceitava item nem cobrança.
 */
export function freeStuckTables(h: Handle, drafts: { current: Sale | null; suspended: Sale[] }) {
  const list = all(h), kept = new Set([drafts.current, ...drafts.suspended].map((s) => s?.id));
  if (!list.some((s) => s.charging && !kept.has(s.sale.id))) return;
  save(h, list.map((s) => (s.charging && !kept.has(s.sale.id) ? { ...s, charging: false } : s)));
}

/** Mesa aberta por engano (sem consumo): libera aqui e no StarChef. */
export async function releaseTable(c: Ctx, raw: unknown): Promise<null> {
  const s = await stored(c, uuid(raw));
  if (s.sale.items.some((i) => !i.cancelled) || Object.keys(s.sale.kitchen ?? {}).length) throw new DomainError("A mesa tem consumo: cobre, ou cancele os itens antes de liberar.");
  c.h.db.transaction(() => {
    // Nada saiu ainda: some da fila e o StarChef nem fica sabendo. Senão (ou se uma tentativa ficou sem resposta: pode
    // ter chegado), o pedido vazio é descartado lá.
    const tried = !!c.h.raw.prepare(`SELECT 1 FROM sync_outbox WHERE event_type IN ${EVENTS} AND entity_id=? AND (status='failed' OR attempts > 0)`).get(s.sale.id);
    c.h.raw.prepare(`DELETE FROM sync_outbox WHERE event_type IN ${EVENTS} AND entity_id=? AND status IN ('pending','failed')`).run(s.sale.id);
    const reached = tried || (c.h.raw.prepare(`SELECT count(*) n FROM sync_outbox WHERE event_type IN ${EVENTS} AND entity_id=?`).get(s.sale.id) as { n: number }).n > 0;
    if (reached) enqueue(c.h.db as unknown as Q, { eventType: "table.release", entityType: "table_order", entityId: s.sale.id, operatorId: c.operatorId, payload: { tableId: s.table.id, reason: "Mesa liberada sem consumo" } });
    audit(c.h.db as unknown as Q, "table.release", "table_order", s.sale.id, `mesa ${s.table.number}`, c.operatorId);
    drop(c.h, s.table.id);
  });
  return null;
}

/**
 * Na transação da venda concluída: o que foi cancelado no pagamento depois de ir à cozinha é cancelado no StarChef antes
 * da venda chegar (senão o total lá não fecha), e a mesa deixa de ser deste terminal.
 */
export function settleTableSale(h: Handle, q: Q, sale: Sale, operatorId: string | null) {
  if (!sale.table) return;
  for (const i of cancelledAtPay(sale, all(h).find((x) => x.sale.id === sale.id))) {
    enqueue(q, { eventType: "table.void", entityType: "table_order", entityId: sale.id, operatorId, payload: { itemId: i.id, reason: i.cancelReason ?? "Cancelado no pagamento" } });
  }
  save(h, all(h).filter((x) => x.sale.id !== sale.id));
}
