/**
 * Cupom de desconto, conferido AQUI com a cópia baixada no login, no Sincronizar ou pelo canal ao vivo: o caixa não
 * espera a rede. Vale o que o cadastro do cupom diz (ativo, validade, usos que restavam, valor mínimo, tipo de pedido,
 * CPF obrigatório) e o desconto é calculado como no StarChef (`Coupon.desconto_para`). O que só o banco de lá sabe
 * (limite por CPF, primeira compra, grupo de clientes) é conferido lá quando a venda chega, e a venda assinada pelo
 * terminal entra com o desconto que o cliente recebeu aqui (a divergência fica registrada lá).
 */
import type { CouponSuggestion } from "../../shared/ipc.ts";
import { couponKey, parseSale, type Sale, totals } from "../../shared/sale.ts";
import { decimalToCents } from "../backend/catalog.ts";
import type { Ctx } from "./commands.ts";
import { DomainError, nowIso } from "./common.ts";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const KEY = "coupons.cache";

export type SavedCoupon = {
  code: string; name: string; kind: "percent" | "amount" | "free_delivery"; value: number; maxCents: number | null; minCents: number;
  enabled: boolean; startsAt: string | null; endsAt: string | null; orderTypes: string[]; requiresDocument: boolean;
  /** Restrito a clientes/grupos, limitado por cliente ou só primeira compra: precisa do CPF (o StarChef confere a pessoa). */
  byPerson: boolean; remaining: number | null; uses: number;
};

const toSaved = (r: Obj): SavedCoupon => ({
  code: str(r.code).toUpperCase(), name: str(r.name), kind: r.discount_kind === "amount" ? "amount" : r.discount_kind === "free_delivery" ? "free_delivery" : "percent",
  value: Number(r.discount_value) || 0, maxCents: r.max_discount_amount == null ? null : decimalToCents(r.max_discount_amount), minCents: decimalToCents(r.minimum_order_value) ?? 0,
  enabled: r.is_enabled !== false && r.is_active !== false, startsAt: str(r.starts_at) || null, endsAt: str(r.ends_at) || null,
  orderTypes: Array.isArray(r.order_types) ? r.order_types.map(str) : [], requiresDocument: r.requires_document === true,
  byPerson: (Array.isArray(r.customers) && r.customers.length > 0) || (Array.isArray(r.customer_groups) && r.customer_groups.length > 0)
    || r.single_use_per_customer === true || Number(r.usage_limit_per_customer) > 0 || r.first_purchase_only === true,
  remaining: r.remaining_uses == null ? null : Number(r.remaining_uses), uses: Number(r.usage_count) || 0,
});

function saved(c: Ctx): SavedCoupon[] {
  const r = c.h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(KEY) as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as SavedCoupon[]) : [];
}

/**
 * Os usos que a cópia ainda não conhece: as vendas daqui com o cupom feitas depois da cópia, ou que ainda não chegaram ao
 * StarChef. Sem isto, sem internet, o cupom com 1 uso restante valia em todas as vendas seguidas deste caixa.
 */
function left(c: Ctx, x: SavedCoupon): SavedCoupon {
  if (x.remaining === null) return x;
  const at = (c.h.raw.prepare("SELECT updated_at a FROM settings WHERE key=?").get(KEY) as { a: string } | undefined)?.a ?? "";
  const used = (c.h.raw.prepare(`SELECT count(*) n FROM sales s WHERE s.coupon_code=? AND s.status='completed' AND (s.completed_at > ?
    OR EXISTS (SELECT 1 FROM sync_outbox o WHERE o.event_type='sale.completed' AND o.entity_id=s.id AND o.status<>'sent'))`).get(x.code, at) as { n: number }).n;
  return used ? { ...x, remaining: x.remaining - used } : x;
}

/**
 * Os cupons desta loja (e os da conta toda), para conferir sem perguntar ao StarChef. Lista que não chegou ao fim (mais
 * de 5 mil vigentes) não apaga os guardados que ficaram de fora: um cupom válido não pode virar "não encontrado".
 */
export async function refreshCoupons(c: Ctx): Promise<void> {
  const all: SavedCoupon[] = [];
  let complete = false;
  for (let page = 1; page <= 50 && !complete; page++) {
    const d = (await c.api.request("GET", `/promotions/coupons/?${new URLSearchParams({ restaurant: c.restaurantId, vigentes: "1", page_size: "100", ordering: "-total_resgates", page: String(page) })}`)) as { results?: unknown; next?: unknown };
    for (const r of (Array.isArray(d.results) ? d.results : []) as Obj[]) if (str(r.code) && (!r.restaurant || r.restaurant === c.restaurantId)) all.push(toSaved(r));
    complete = !d.next;
  }
  if (!complete) { const seen = new Set(all.map((x) => x.code)); all.push(...saved(c).filter((x) => !seen.has(x.code))); }
  if (c.h.raw.open) c.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(KEY, JSON.stringify(all), nowIso());
}

/** Os mais usados (ou os que batem com o digitado), para aplicar num toque. */
export async function suggestCoupons(c: Ctx, text: unknown): Promise<CouponSuggestion[]> {
  const q = typeof text === "string" ? text.trim().toUpperCase().slice(0, 60) : "";
  const now = Date.now();
  // só o que pode valer agora: vencido, esgotado ou de entrega grátis (a venda do caixa não cobra frete) só dava recusa no toque
  const usable = (x: SavedCoupon) => x.enabled && x.kind !== "free_delivery" && !(x.startsAt && now < Date.parse(x.startsAt)) && !(x.endsAt && now > Date.parse(x.endsAt)) && !(x.remaining !== null && x.remaining <= 0);
  // o texto e as regras baratas primeiro, já na ordem; os usos restantes (uma consulta por cupom) só até achar os 5: com o
  // campo vazio a lista guardada inteira (até 5 mil) batia, e cada abertura do cupom consultava todos
  const out: CouponSuggestion[] = [];
  for (const x of saved(c).filter((x) => (!q || x.code.includes(q) || x.name.toUpperCase().includes(q)) && usable(x)).sort((a, b) => b.uses - a.uses)) {
    if (usable(left(c, x))) out.push({ code: x.code, name: x.name });
    if (out.length === 5) break;
  }
  return out;
}

const when = (iso: string) => new Date(iso).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
const reais = (cents: number) => `R$ ${(cents / 100).toFixed(2).replace(".", ",")}`;

/** O desconto como no StarChef: nunca mais que a base; percentual com teto; entrega grátis abate o frete. */
export function couponCents(x: SavedCoupon, subtotalCents: number, deliveryCents = 0): number {
  if (x.kind === "free_delivery") return deliveryCents;
  if (x.kind === "amount") return Math.min(Math.round(x.value * 100), subtotalCents);
  const raw = Math.round((subtotalCents * x.value) / 100);
  return Math.min(x.maxCents === null ? raw : Math.min(raw, x.maxCents), subtotalCents);
}

/** Por que o cupom não vale nesta venda (como as frases do StarChef), ou null. */
export function refusal(x: SavedCoupon, sale: { subtotalCents: number; orderType: string; cpf: string }, now = Date.now()): string | null {
  if (!x.enabled) return "Este cupom está desativado.";
  if (x.startsAt && now < Date.parse(x.startsAt)) return `Este cupom começa a valer em ${when(x.startsAt)}.`;
  if (x.endsAt && now > Date.parse(x.endsAt)) return `Este cupom venceu em ${when(x.endsAt).slice(0, 10)}.`;
  if (x.remaining !== null && x.remaining <= 0) return "Este cupom já atingiu o limite de usos.";
  if (x.minCents && sale.subtotalCents < x.minCents) return `Este cupom vale a partir de ${reais(x.minCents)} em produtos (sem taxa de serviço e sem entrega).`;
  if (x.orderTypes.length && !x.orderTypes.includes(sale.orderType)) return "Este cupom não vale para este tipo de pedido.";
  if (!sale.cpf && x.requiresDocument) return "Este cupom exige o CPF do cliente na nota.";
  if (!sale.cpf && x.byPerson) return "Este cupom é limitado por cliente: informe o CPF na nota.";
  return null;
}

/** O tipo que o pedido terá no StarChef (`venda_inteira._pedido`): com comanda é "command"; a mesa, "table"; senão o atendimento. */
export const orderTypeOf = (sale: Sale) =>
  sale.items.some((i) => i.command && !i.cancelled) ? "command" : sale.table ? "table" : sale.service?.kind ?? "counter";

/** Confere o cupom contra a venda como ela está agora, só com o que está guardado aqui. */
export async function checkCoupon(c: Ctx, code: unknown, raw: unknown): Promise<{ code: string; cents: number; name: string; key: string }> {
  const typed = typeof code === "string" ? code.trim().toUpperCase().slice(0, 60) : "";
  if (!typed) throw new DomainError("Informe o código do cupom.");
  let sale: Sale;
  try { sale = parseSale(raw); } catch (e) { throw new DomainError(e instanceof Error ? e.message : "Venda inválida."); }
  const t = totals(sale);
  if (t.count === 0) throw new DomainError("Passe os itens antes do cupom.");
  const found = saved(c).find((y) => y.code === typed), x = found && left(c, found);
  if (!x) throw new DomainError("Cupom não encontrado neste terminal. Se ele foi criado agora no StarChef, use Sincronizar (Ctrl + R).");
  const why = refusal(x, { subtotalCents: t.subtotal, orderType: orderTypeOf(sale), cpf: sale.document?.length === 11 ? sale.document : "" });
  if (why) throw new DomainError(why);
  if (x.kind === "free_delivery") throw new DomainError("Este cupom dá entrega grátis, e a venda do caixa não cobra taxa de entrega: não há o que descontar.");
  const cents = couponCents(x, t.subtotal);
  if (cents <= 0) throw new DomainError("Este cupom não dá desconto nesta venda.");
  return { code: x.code, cents, name: x.name, key: couponKey(sale) };
}
