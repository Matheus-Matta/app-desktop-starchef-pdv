/**
 * Cupom de desconto, como no PDV do StarChef: só online. Limite, "um por CPF" e grupo de clientes só o banco do StarChef
 * sabe, então a conferência vai a ele (POST /promotions/coupons/validate/, com os números da venda, sem criar pedido). O
 * desconto que volta entra na venda; o envio leva o código e o StarChef aplica de verdade e confere o total.
 */
import type { CouponSuggestion } from "../../shared/ipc.ts";
import { couponKey, parseSale, type Sale, totals } from "../../shared/sale.ts";
import { ApiError, OfflineError, SessionExpired } from "../backend/api.ts";
import { decimalToCents } from "../backend/catalog.ts";
import { money } from "../sync/body.ts";
import type { Ctx } from "./commands.ts";
import { DomainError } from "./common.ts";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

async function ask<T>(what: Promise<T>): Promise<T> {
  try {
    return await what;
  } catch (e) {
    if (e instanceof OfflineError || e instanceof SessionExpired) throw new DomainError("Sem conexão com o StarChef: o cupom precisa dele para ser conferido.");
    if (e instanceof ApiError) throw new DomainError(e.message);
    throw e;
  }
}

/** Os vigentes mais usados (ou os que batem com o digitado), para aplicar num toque. */
export async function suggestCoupons(c: Ctx, text: unknown): Promise<CouponSuggestion[]> {
  const q = typeof text === "string" ? text.trim().slice(0, 60) : "";
  const d = (await ask(c.api.request("GET", `/promotions/coupons/?${new URLSearchParams({ vigentes: "1", ordering: "-total_resgates", page_size: "5", ...(q ? { search: q } : {}) })}`))) as { results?: unknown };
  return ((Array.isArray(d.results) ? d.results : []) as Obj[]).filter((r) => str(r.code)).map((r) => ({ code: str(r.code), name: str(r.name) }));
}

/** Confere o cupom contra a venda como ela está agora. Recusado, a frase do StarChef ("Este CPF já usou este cupom"). */
export async function checkCoupon(c: Ctx, code: unknown, raw: unknown): Promise<{ code: string; cents: number; name: string; key: string }> {
  const typed = typeof code === "string" ? code.trim().toUpperCase().slice(0, 60) : "";
  if (!typed) throw new DomainError("Informe o código do cupom.");
  let sale: Sale;
  try { sale = parseSale(raw); } catch (e) { throw new DomainError(e instanceof Error ? e.message : "Venda inválida."); }
  const t = totals(sale);
  if (t.count === 0) throw new DomainError("Passe os itens antes do cupom.");
  const r = (await ask(c.api.request("POST", "/promotions/coupons/validate/", {
    code: typed, subtotal: money(t.subtotal), delivery_fee: "0.00", order_type: sale.service?.kind ?? "counter",
    cpf: sale.document?.length === 11 ? sale.document : "", restaurant: c.restaurantId,
    products: [...new Set(sale.items.filter((i) => !i.cancelled && i.productId).map((i) => i.productId!))],
  }))) as Obj;
  if (r.valid !== true) throw new DomainError(str(r.reason) || "Cupom recusado.");
  const coupon = (r.coupon ?? {}) as Obj;
  const cents = decimalToCents(r.discount) ?? 0;
  if (cents <= 0) throw new DomainError("Este cupom não dá desconto nesta venda.");
  return { code: str(coupon.code) || typed, cents, name: str(coupon.name), key: couponKey(sale) };
}
