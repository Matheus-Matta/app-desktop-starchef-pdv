/** Venda concluída + rascunhos (venda em andamento e suspensas) que sobrevivem a queda/reinício. */
import { eq, max } from "drizzle-orm";

import { type Sale, couponKey, netOf, parseSale, totals, canFinalize } from "../../shared/sale.ts";
import type { Handle } from "../database/index.ts";
import * as t from "../database/schema.ts";
import { audit, DomainError, enqueue, nowIso, terminalId } from "./common.ts";
import { loadReference, payable } from "../backend/reference.ts";

const PAY_LABEL = { cash: "Dinheiro", pix: "PIX", credit: "Crédito", debit: "Débito", voucher: "Voucher" } as const;
import { claimTef } from "../tef/service.ts";
import { currentCash, openingWaits } from "./cash.ts";
import { settleTableSale } from "./tableOrders.ts";
import { goneFromCommand, lanHold } from "./commands.ts";
import { delegations, holderOf, rememberPaying } from "../lan/closing.ts";
import { selfOf } from "../lan/store.ts";

export type CompletedSale = { id: string; number: number; totalCents: number; changeCents: number; duplicate: boolean };

/**
 * Conclui a venda. A entrada é revalidada e os totais são RECALCULADOS aqui (o renderer não é confiável).
 * Idempotente: repetir o mesmo `sale.id` (retry após queda) devolve a venda já gravada, sem duplicar.
 */
export function completeSale(h: Handle, raw: unknown, operatorId: string | null = null, onSale?: (sale: Sale) => void, canDiscount = true, approved = false): CompletedSale {
  let sale: Sale;
  try { sale = parseSale(raw); } catch (e) { throw new DomainError(e instanceof Error ? e.message : "Venda inválida."); }
  return h.db.transaction((tx) => {
    const existing = tx.select().from(t.sales).where(eq(t.sales.id, sale.id)).get();
    if (existing) return { id: existing.id, number: existing.number, totalCents: existing.totalCents, changeCents: existing.changeCents, duplicate: true };
    if (!canFinalize(sale)) throw new DomainError("Venda não está totalmente paga.");
    const cash = currentCash(tx);
    if (!cash) throw new DomainError("Abra o caixa antes de vender.");
    if (openingWaits(h, cash.id)) throw new DomainError("A abertura do caixa tem diferença no fundo de troco e espera autorização: autorize na página do Caixa antes de vender.");
    claimTef(h, sale); // mesma transação: venda recusada devolve a cobrança a "aprovada"
    if (sale.fee?.on && sale.fee.bp !== (loadReference(h).feeBp ?? 0)) throw new DomainError("A taxa de serviço da loja mudou. Retire a taxa e inclua de novo.");
    // A tela de pagamento só mostra as formas do StarChef; o cadastro pode ter mudado com ela aberta (Sincronizar).
    const off = sale.payments.find((p) => !payable(loadReference(h)).includes(p.method));
    if (off) throw new DomainError(`${PAY_LABEL[off.method]} não é forma de pagamento deste restaurante no StarChef: remova o pagamento e use outra forma (ou cadastre lá e use Sincronizar).`);
    const tt = totals(sale);
    // "Permitir troco em cartão, PIX e voucher" desligado (ou cadastro sem o campo): o troco não passa do dinheiro.
    const inCash = sale.payments.filter((p) => p.method === "cash").reduce((a, p) => a + p.amountCents, 0);
    if (tt.change > inCash && loadReference(h).nonCashChange !== true) throw new DomainError("Este restaurante dá troco só em dinheiro: o pagamento em outra forma passou do total. Remova-o e lance o valor exato.");
    // Comanda com item lançado em outro caixa da loja que este não tem (rede da loja): cobrar sem ele o deixaria para trás.
    const byCommand = new Map<string, string[]>();
    for (const i of sale.items) if (i.command && !i.cancelled) byCommand.set(i.command.id, [...(byCommand.get(i.command.id) ?? []), i.command.itemId]);
    for (const [command, ids] of byCommand) { const why = lanHold(h, command, ids); if (why) throw new DomainError(why); }
    // Com TEF já aprovado o dinheiro saiu do cartão: a venda grava e, recusada lá, fica na F9 (como sempre).
    if (!sale.payments.some((p) => p.tefId)) for (const [command, ids] of byCommand) if (goneFromCommand(h, command, ids)) throw new DomainError("Há item na venda que não está mais na comanda (cobrado ou cancelado em outro lugar): retire os itens da comanda e inclua de novo.");
    if (sale.coupon && sale.coupon.key !== couponKey(sale)) throw new DomainError("A venda mudou depois do cupom. Aplique o cupom de novo no pagamento.");
    // O StarChef recusa desconto sem gerente: recusar aqui evita uma venda que nunca seria aceita lá.
    if (tt.discounts > 0 && !canDiscount && !approved) throw new DomainError("Desconto precisa da senha do restaurante ou de um gerente. Aplique o desconto de novo para pedir a senha.");
    const terminal = terminalId(tx);
    const number = (tx.select({ n: max(t.sales.number) }).from(t.sales).where(eq(t.sales.terminalId, terminal)).get()?.n ?? 0) + 1;
    const at = nowIso();
    tx.insert(t.sales).values({ id: sale.id, number, terminalId: terminal, cashSessionId: cash.id, status: "completed", document: sale.document,
      subtotalCents: tt.subtotal, discountCents: tt.discounts + tt.coupon, couponCode: sale.coupon?.code ?? null, couponCents: tt.coupon, surchargeCents: tt.surcharges, totalCents: tt.total, paidCents: tt.paid,
      changeCents: tt.change, feeBp: sale.fee?.on ? sale.fee.bp : 0, operatorId, createdAt: at, completedAt: at }).run();
    for (const i of sale.items) {
      tx.insert(t.saleItems).values({ id: i.id, saleId: sale.id, seq: i.seq, code: i.code, description: i.description, unit: i.unit, qtyMilli: i.qtyMilli,
        unitCents: i.unitCents, discountCents: i.discountCents, surchargeCents: i.surchargeCents, totalCents: i.cancelled ? 0 : netOf(i), cancelled: i.cancelled ? 1 : 0, productId: i.productId, options: i.options ? JSON.stringify(i.options) : null }).run();
    }
    for (const p of sale.payments) tx.insert(t.payments).values({ id: p.id, saleId: sale.id, method: p.method, amountCents: p.amountCents, reference: p.reference ?? null, tefId: p.tefId ?? null }).run();
    // a venda deixa de ser rascunho NA MESMA transação em que é gravada
    tx.delete(t.saleDrafts).where(eq(t.saleDrafts.id, "current")).run();
    settleTableSale(h, tx, sale, operatorId); // mesa: cancelamentos antes da venda na fila, e a mesa sai deste terminal
    // Fechamento na loja (sem internet): os lançamentos de colegas que esta venda cobra vão antes dela, repassados.
    const self = selfOf(h), paying: { command: string; slot: number; items: string[] }[] = [];
    for (const [command, ids] of byCommand) {
      const held = self ? holderOf(h, command) : null;
      if (!held || held.holder !== self) continue;
      for (const d of delegations(h, held, ids, self!)) {
        // Na própria comanda (índice) e, para o item que mudou de comanda, na última semana: sem o recorte, cada item
        // repassado lia todos os lançamentos de comanda da história dentro da transação da venda (meio segundo com um ano de loja).
        const already = h.raw.prepare("SELECT 1 FROM sync_outbox WHERE entity_id=? AND event_type='command.items' AND json_extract(payload,'$.item.id')=?").get(command, d.item.id as string)
          ?? h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='command.items' AND created_at >= ? AND json_extract(payload,'$.item.id')=?").get(new Date(Date.now() - 7 * 86_400_000).toISOString(), d.item.id as string);
        if (!already) enqueue(tx, { eventType: "command.items", entityType: "command", entityId: command, operatorId, payload: d });
      }
      paying.push({ command, slot: held.slot, items: ids }); // só o que esta venda cobrou: o resto da reserva volta a ficar em aberto
    }
    for (const x of paying) rememberPaying(h, { ...x, sale: sale.id, at: nowIso() });
    enqueue(tx, { eventType: "sale.completed", entityType: "sale", entityId: sale.id, operatorId,
      payload: { id: sale.id, number, cashSessionId: cash.id, document: sale.document, totals: tt, items: sale.items, payments: sale.payments, completedAt: at, service: sale.service ?? null, ...(sale.table ? { table: sale.table } : {}), ...(sale.coupon ? { coupon: sale.coupon.code } : {}), ...(approved && tt.discounts > 0 ? { approved: true } : {}) } });
    for (const i of sale.items) if (i.cancelled) audit(tx, "sale.item.cancel", "sale_item", i.id, `#${number} item ${i.seq} ${i.description}: ${i.cancelReason ?? "sem motivo"}`.slice(0, 250), operatorId);
    audit(tx, "sale.complete", "sale", sale.id, `#${number} total ${tt.total}`, operatorId);
    onSale?.(sale); // documento fiscal na MESMA transação: venda e número nascem juntos ou não nascem
    return { id: sale.id, number, totalCents: tt.total, changeCents: tt.change, duplicate: false };
  });
}

export type Drafts = { current: Sale | null; suspended: Sale[] };

/** Estado do PDV salvo em disco, lido ao abrir. Rascunho ilegível é descartado e auditado, nunca derruba o app. */
export function loadDrafts(h: Handle): Drafts {
  const out: Drafts = { current: null, suspended: [] };
  for (const row of h.db.select().from(t.saleDrafts).all()) {
    try {
      const sale = parseSale(JSON.parse(row.payload));
      if (row.kind === "current") out.current = sale; else out.suspended.push(sale);
    } catch {
      audit(h.db, "draft.discarded", "sale_draft", row.id, "rascunho ilegível");
    }
  }
  return out;
}

/** Grava o estado inteiro do PDV de uma vez (poucas linhas): ou tudo ou nada. */
export function saveDrafts(h: Handle, raw: { current: unknown; suspended: unknown[] }) {
  const current = raw.current === null ? null : parseSale(raw.current);
  if (!Array.isArray(raw.suspended) || raw.suspended.length > 100) throw new DomainError("Vendas suspensas inválidas.");
  const suspended = raw.suspended.map(parseSale);
  const at = nowIso();
  h.db.transaction((tx) => {
    tx.delete(t.saleDrafts).run();
    if (current && current.items.length > 0 && !tx.select().from(t.sales).where(eq(t.sales.id, current.id)).get()) {
      tx.insert(t.saleDrafts).values({ id: "current", kind: "current", payload: JSON.stringify(current), updatedAt: at }).run();
    }
    for (const s of suspended) tx.insert(t.saleDrafts).values({ id: s.id, kind: "suspended", payload: JSON.stringify(s), updatedAt: at }).run();
  });
}

/** Venda gravada, no formato do domínio (para refazer a nota com o cadastro atual). */
export function loadSale(h: Handle, saleId: string): Sale | null {
  const s = h.db.select().from(t.sales).where(eq(t.sales.id, saleId)).get();
  if (!s) return null;
  const items = h.db.select().from(t.saleItems).where(eq(t.saleItems.saleId, saleId)).orderBy(t.saleItems.seq).all();
  const pays = h.db.select().from(t.payments).where(eq(t.payments.saleId, saleId)).all();
  const restored = parseSale({ id: s.id, ...(s.feeBp > 0 ? { fee: { bp: s.feeBp, on: true } } : {}), document: s.document, customerName: null, lastItemId: null,
    items: items.map((i) => ({ ...i, cancelled: i.cancelled === 1, options: i.options ? JSON.parse(i.options) : null })), payments: pays.map((p) => ({ id: p.id, method: p.method, amountCents: p.amountCents, reference: p.reference, tefId: p.tefId })) });
  const full = withContext(h, restored);
  return s.couponCode && s.couponCents > 0 ? { ...full, coupon: { code: s.couponCode, cents: s.couponCents, name: "", key: couponKey(full) } } : full;
}

/**
 * Cliente, entrega, mesa e comandas da venda: as tabelas não guardam, mas o que foi para a fila de envio sim. Sem isto o
 * recibo da entrega saía como BALCAO, sem cliente nem endereço, e a nota refeita (ou emitida pelo "sim" do "Imprimir a
 * NFC-e?") perdia o destinatário e a entrega. Envio já esvaziado (mais de 90 dias): vale o que as tabelas têm.
 */
function withContext(h: Handle, sale: Sale): Sale {
  const row = h.raw.prepare("SELECT payload p FROM sync_outbox WHERE event_type='sale.completed' AND entity_id=? ORDER BY seq LIMIT 1").get(sale.id) as { p: string } | undefined;
  if (!row) return sale;
  try {
    const p = JSON.parse(row.p) as { service?: unknown; table?: unknown; items?: { id?: string; command?: unknown }[] };
    const command = new Map((p.items ?? []).filter((i) => i.id && i.command).map((i) => [i.id!, i.command]));
    return parseSale({ ...sale, ...(p.service ? { service: p.service } : {}), ...(p.table ? { table: p.table } : {}),
      items: sale.items.map((i) => (command.has(i.id) ? { ...i, command: command.get(i.id) } : i)) });
  } catch { return sale; }
}
