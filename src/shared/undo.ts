/**
 * Esc desfaz antes de voltar, como no PDV do StarChef. Cada ação guarda COMO se desfaz (a operação inversa), e não uma
 * cópia da venda: desfazer o cupom não pode devolver um pagamento que veio depois. Escopo: no pagamento, pagamentos,
 * cupom, taxa, CPF e desconto; na venda, os itens passados. Inversa que não vale mais (o item já saiu) é pulada.
 */
import * as S from "./sale.ts";

export type Undo = { saleId: string; scope: "sale" | "pay"; label: string; revert: (s: S.Sale) => S.Sale | null };
export type MakeUndo = (before: S.Sale, after: S.Sale) => Undo | null;

/** O item que acabou de passar: some (linha nova) ou volta à quantidade de antes (somou numa linha). */
export const itemUndo: MakeUndo = (before, after) => {
  const id = after.lastItemId, now = after.items.find((i) => i.id === id);
  if (!id || !now) return null;
  const prev = before.items.find((i) => i.id === id);
  return { saleId: after.id, scope: "sale", label: `${now.description} retirado.`, revert: (s) => {
    const line = s.items.find((i) => i.id === id);
    if (!line || line.cancelled || line.qtyMilli !== now.qtyMilli) return null;
    // Já saiu na impressora do setor: sumir com a linha deixaria a cozinha preparando, sem cupom de cancelamento.
    if ((prev?.qtyMilli ?? 0) < (s.kitchen?.[id] ?? 0)) throw new Error(`${line.description} já foi para a cozinha: cancele o item (Delete) para o setor receber o cancelamento.`);
    return prev ? S.setQuantity(s, id, prev.qtyMilli) : S.removeItem(s, id);
  } };
};

/** TEF não entra: a cobrança precisa ser desfeita na maquininha (o X do pagamento). */
export const paymentUndo: MakeUndo = (before, after) => {
  const p = after.payments.find((x) => !before.payments.some((b) => b.id === x.id));
  if (!p || p.tefId) return null;
  return { saleId: after.id, scope: "pay", label: "Pagamento retirado.", revert: (s) => (s.payments.some((x) => x.id === p.id) ? S.removePayment(s, p.id) : null) };
};

export const couponUndo: MakeUndo = (before, after) => ({ saleId: after.id, scope: "pay", label: before.coupon ? `Cupom ${before.coupon.code} de volta.` : "Cupom retirado.",
  revert: (s) => (s.payments.length ? null : before.coupon ? { ...S.setCoupon(s, null), coupon: before.coupon } : S.setCoupon(s, null)) });

export const feeUndo: MakeUndo = (before, after) => ({ saleId: after.id, scope: "pay", label: before.fee?.on ? "Taxa de serviço incluída de novo." : "Taxa de serviço retirada.",
  revert: (s) => (s.payments.length || !s.fee ? null : S.setFee(s, { ...s.fee, on: before.fee?.on === true })) });

export const documentUndo: MakeUndo = (before, after) => ({ saleId: after.id, scope: "pay", label: before.document ? "CPF/CNPJ anterior de volta." : "CPF/CNPJ retirado.",
  revert: (s) => S.setDocument(s, before.document) });

export const discountUndo = (itemId: string): MakeUndo => (before, after) => {
  const prev = before.items.find((i) => i.id === itemId)?.discountCents ?? 0;
  return { saleId: after.id, scope: "pay", label: prev ? "Desconto anterior de volta." : "Desconto retirado.", revert: (s) => {
    const line = s.items.find((i) => i.id === itemId);
    return !line || line.cancelled || s.payments.length ? null : S.setDiscount(s, itemId, Math.min(prev, S.grossOf(line)));
  } };
};

/** Desfaz a ação mais recente do escopo. Devolve a venda nova e o aviso, ou null se nada havia a desfazer. Lança se a regra não deixa. */
export function popUndo(stack: Undo[], sale: S.Sale, scope: Undo["scope"]): { sale: S.Sale; label: string } | null {
  for (let i = stack.length - 1; i >= 0; i--) {
    const u = stack[i]!;
    if (u.saleId !== sale.id) { stack.splice(i, 1); continue; }
    if (u.scope !== scope) continue;
    const next = u.revert(sale); // lança (pagamento lançado): a ação fica na pilha
    stack.splice(i, 1);
    if (next) return { sale: next, label: u.label };
  }
  return null;
}
