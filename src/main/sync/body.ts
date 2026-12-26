/** Corpo de POST /orders/submit/ a partir da venda gravada aqui. */
import type { Reference } from "../../shared/ipc.ts";
import type { Payment, SaleItem, Service, TableRef, Totals } from "../../shared/sale.ts";
import { methodFor } from "../backend/reference.ts";

export type SalePayload = { id: string; number?: number; cashSessionId?: string; document: string | null; totals: Totals; items: SaleItem[]; payments: Payment[]; completedAt: string; service?: Service | null; /** Código do cupom: o StarChef confere e refaz o desconto dele. */ coupon?: string; /** Desconto liberado pela senha do restaurante: ela vai junto no envio. */ approved?: boolean; /** Pedido de mesa: mesmo UUID do pedido aberto, que esta venda fecha. */ table?: TableRef | null };

/** Ainda não dá para enviar, e não é erro: espera sem gastar tentativa. */
export class Hold extends Error {}
export class Refused extends Error {}

export const money = (c: number) => `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
const qty = (m: number) => (m % 1000 === 0 ? String(m / 1000) : `${Math.floor(m / 1000)}.${String(m % 1000).padStart(3, "0")}`);

/** Os itens da venda (sem os de comanda, que vão como anotação) no formato do `/orders/submit/`. */
export function itemsBody(list: SaleItem[], charged = false) {
  const items = list.filter((i) => !i.cancelled && !i.command);
  const lost = items.find((i) => !i.productId);
  if (lost) throw new Refused(`Item sem produto do StarChef: ${lost.description}.`);
  return items.map((i) => ({ id: i.id, product: i.productId, ...(i.unit === "KG" ? { weight_kg: qty(i.qtyMilli) } : { quantity: qty(i.qtyMilli) }),
    ...(i.options ? { variations: i.options.variationIds, addons: i.options.addonIds, customer_note: i.options.note } : {}),
    // O preço unitário COBRADO aqui (com variações e adicionais): a venda já foi paga por ele.
    ...(charged ? { unit_price: money(i.unitCents) } : {}) }));
}

/** Forma de pagamento que não está no cadastro guardado: o envio baixa as formas de novo antes de recusar. */
export class MissingMethod extends Refused {}

export function saleBody(p: SalePayload, restaurantId: string, remoteCash: string, ref: Reference): Record<string, unknown> {
  const noted = p.items.flatMap((i) => (i.command && !i.cancelled ? [i.command] : []));
  return {
    id: p.id, restaurant: restaurantId, order_type: p.table ? "table" : p.service?.kind ?? "counter", ...(p.service ? { customer: p.service.customerId } : {}),
    ...(p.table ? { table: p.table.id, guests: p.table.guests } : {}),
    // só as anotações que o caixa viu: o lançado depois fica na comanda
    ...(noted.length ? { commands: [...new Set(noted.map((n) => n.id))], command_items: noted.map((n) => n.itemId) } : {}),
    items: itemsBody(p.items, true),
    // Venda concluída e paga no terminal: o StarChef grava o preço cobrado aqui, mesmo que o cadastro tenha mudado no
    // caminho (fica registrado no item e na auditoria), em vez de recusar por "o total mudou".
    precos_do_terminal: true,
    close: {
      discount: money(p.totals.discounts),
      // O valor que o cliente ganhou aqui: se o cupom não valer mais quando a venda chegar, ele fica como desconto.
      ...(p.coupon ? { coupon_code: p.coupon, coupon_cents: money(p.totals.coupon ?? 0) } : {}),
      // O StarChef só conhece um acréscimo: a taxa. Sem acréscimo, desliga a taxa padrão da loja (venda de balcão).
      service_fee_enabled: p.totals.surcharges > 0, ...(p.totals.surcharges > 0 ? { service_fee: money(p.totals.surcharges) } : {}),
      ...(p.document ? (p.document.length === 11 ? { fiscal_customer_cpf: p.document } : { fiscal_customer_cnpj: p.document }) : {}),
    },
    // Preço que mudou no cadastro é recusado pelo servidor em vez de virar uma venda com outro valor.
    expected_total: money(p.totals.total),
    payments: p.payments.map((x) => {
      const method = methodFor(ref, x.method);
      if (!method) throw new MissingMethod(`O StarChef não tem forma de pagamento ativa para ${x.method === "cash" ? "dinheiro" : x.method === "pix" ? "PIX" : x.method === "credit" ? "crédito" : x.method === "voucher" ? "voucher" : "débito"} neste restaurante. Cadastre (ou ative) no StarChef uma forma do tipo ${x.method === "voucher" ? "Voucher (ou uma \"Outros\", do tipo Outro)" : x.method === "cash" ? "Dinheiro" : x.method === "pix" ? "PIX" : "Cartão"} vinculada a este restaurante e use Reenviar.`);
      return { id: x.id, idempotency_key: x.id, payment_method: method, amount: money(x.amountCents), cash_register: remoteCash, client_updated_at: p.completedAt,
        ...(x.method === "credit" || x.method === "debit" ? { card_subtype: x.method } : {}), ...(x.reference ? { metadata: { reference: x.reference } } : {}) };
    }),
  };
}
