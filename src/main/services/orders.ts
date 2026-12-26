/** Consulta de pedidos da loja (todos os terminais). Só leitura. Sem rede valem os últimos 100, guardados aqui. */
import type { OrderDetail, OrderList, OrderSummary } from "../../shared/ipc.ts";
import { decimalToCents } from "../backend/catalog.ts";
import { type Ctx, isOffline, LocalOnly, online } from "./commands.ts";
import { audit, DomainError, nowIso } from "./common.ts";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const cents = (v: unknown) => decimalToCents(v) ?? 0;
const list = (v: unknown) => (Array.isArray(v) ? v : []) as Obj[];

const summary = (o: Obj): OrderSummary => ({ id: str(o.id), number: str(o.sequence), type: str(o.order_type), status: str(o.status), payment: str(o.payment_status), totalCents: cents(o.total),
  customer: str(o.customer_name), command: str(o.command_label) || str(o.command_number), table: str(o.table_number), at: str(o.opened_at) || str(o.created_at), note: o.fiscal && typeof o.fiscal === "object" ? str((o.fiscal as Obj).fiscal_state) : "" });

const KEEP = 100;
type Saved = { at: string; orders: OrderDetail[] };
/** Por operador: quem só pode ver os próprios pedidos não lê, sem rede, os que outro consultou aqui. */
const key = (c: Ctx) => `orders.cache2.${c.operatorId}`;
function saved(c: Ctx): Saved | null {
  const r = c.h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(key(c)) as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as Saved) : null;
}
function keep(c: Ctx, orders: OrderDetail[]) {
  if (c.h.raw.open) c.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(key(c), JSON.stringify({ at: nowIso(), orders: orders.slice(0, KEEP) } satisfies Saved), nowIso());
}
const fold = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const localDay = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const brief = ({ id, number, type, status, payment, totalCents, customer, command, table, at, note }: OrderDetail): OrderSummary => ({ id, number, type, status, payment, totalCents, customer, command, table, at, note });

/**
 * Venda deste terminal cancelada direto no StarChef (o caminho da loja sem senha do restaurante): passa a constar
 * cancelada aqui também, senão a gaveta esperada e o relatório do caixa seguiriam contando o dinheiro devolvido.
 * Devolve as vendas que mudaram (a rede da loja reabre os itens de comanda que elas tinham cobrado).
 */
export function settleCancelled(c: Pick<Ctx, "h" | "operatorId">, orders: OrderDetail[]): string[] {
  if (!c.h.raw.open) return [];
  const q = c.h.raw.prepare("UPDATE sales SET status='cancelled', cancelled_at=?, cancel_reason=? WHERE id=? AND status='completed'");
  const out: string[] = [];
  c.h.raw.transaction(() => {
    for (const o of orders) {
      if (o.status !== "cancelled" || !/^[0-9a-f-]{32,36}$/i.test(o.id)) continue;
      const why = `cancelada no StarChef${o.cancelReason ? `: ${o.cancelReason}` : ""}`.slice(0, 250);
      if (q.run(o.cancelledAt || nowIso(), why, o.id).changes) { audit(c.h.db, "sale.cancelled", "sale", o.id, why, c.operatorId); out.push(o.id); }
    }
  })();
  return out;
}

/** Os últimos 100 pedidos da loja, guardados aqui para consultar sem rede. `onCancelled`: venda daqui cancelada no StarChef. */
export async function refreshOrders(c: Ctx, onCancelled?: (saleId: string) => void): Promise<OrderDetail[]> {
  const d = (await c.api.request("GET", `/orders/?${new URLSearchParams({ restaurant: c.restaurantId, page_size: String(KEEP), ordering: "-opened_at" })}`)) as { results?: unknown };
  const orders = list(d.results).map(detail);
  keep(c, orders);
  for (const id of settleCancelled(c, orders)) onCancelled?.(id);
  return orders;
}

export async function listOrders(c: Ctx, input: { text?: unknown; day?: unknown; pending?: unknown; saved?: unknown }, onCancelled?: (saleId: string) => void): Promise<OrderList> {
  if (input.saved === true) { const s = saved(c); return { items: s?.orders.map(brief) ?? [], savedAt: s?.at ?? null }; }
  const q = new URLSearchParams({ restaurant: c.restaurantId, page_size: String(KEEP), ordering: "-opened_at" });
  const text = str(input.text).trim().slice(0, 60), day = str(input.day), pending = input.pending === true;
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new DomainError("Data inválida.");
  if (text) q.set("search", text);
  if (day) {
    q.set("opened_after", day);
    q.set("opened_before", day);
  }
  if (pending) q.set("payment_pending", "true");
  try {
    if (!text && !day && !pending) return { items: (await refreshOrders(c, onCancelled)).map(brief), savedAt: null };
    const d = (await c.api.request("GET", `/orders/?${q}`)) as { results?: unknown };
    return { items: list(d.results).map(summary), savedAt: null };
  } catch (e) {
    const s = isOffline(e) ? saved(c) : null;
    if (!s) return online(Promise.reject(e as Error));
    const words = fold(text).split(/\s+/).filter(Boolean);
    // A leitura local de sempre não é "sem conexão": o aviso com o horário da cópia é só para a rede que caiu.
    return { savedAt: e instanceof LocalOnly ? null : s.at, items: s.orders.filter((o) => (!day || localDay(o.at) === day) && (!pending || o.payment === "pending" || o.payment === "partial")
      && words.every((w) => fold(`${o.number} ${o.customer} ${o.command} ${o.table}`).includes(w))).map(brief) };
  }
}

function detail(o: Obj): OrderDetail {
  const quantity = (v: unknown) => (str(v).includes(".") ? str(v).replace(/0+$/, "").replace(/\.$/, "") : str(v)).replace(".", ",") || "0";
  const payments = list(o.payments).map((p) => ({ method: str(p.payment_method_name) || str(p.card_subtype), amountCents: cents(p.amount), changeCents: cents(p.change_amount), reference: str((p.metadata as Obj | null)?.reference), status: str(p.status) || "approved" }));
  const paid = payments.filter((p) => p.status === "approved" || p.status === "paid"), fiscal = (o.fiscal ?? {}) as Obj;
  return { ...summary(o), subtotalCents: cents(o.subtotal), discountCents: cents(o.discount) + cents(o.coupon_discount), feeCents: cents(o.service_fee), deliveryCents: cents(o.delivery_fee), operator: str(o.operator_label),
    paidCents: paid.reduce((a, p) => a + p.amountCents, 0), changeCents: paid.reduce((a, p) => a + p.changeCents, 0), document: str(o.fiscal_customer_cpf) || str(o.fiscal_customer_cnpj) || str(o.customer_document),
    closedAt: str(o.closed_at), cancelledAt: str(o.cancelled_at), cancelReason: str(o.cancel_reason), notes: str(o.general_notes), fiscalNumber: str(fiscal.number), fiscalMessage: str(fiscal.error_message),
    items: list(o.items).map((i) => ({ description: str(i.product_name), quantity: quantity(i.quantity), unitCents: cents(i.unit_price), totalCents: cents(i.total_price), cancelled: str(i.status) === "cancelled" && o.status !== "cancelled", note: str(i.customer_note) })), payments };
}

export async function getOrder(c: Ctx, raw: unknown): Promise<OrderDetail> {
  const id = str(raw);
  if (!/^[0-9a-f-]{32,36}$/i.test(id)) throw new DomainError("Identificador inválido.");
  try {
    return detail((await c.api.request("GET", `/orders/${id}/`)) as Obj);
  } catch (e) {
    const o = isOffline(e) ? saved(c)?.orders.find((x) => x.id === id) : undefined;
    return o ?? online(Promise.reject(e as Error));
  }
}
