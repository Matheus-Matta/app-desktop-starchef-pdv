import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { addItem, addPayment, newSale, type Sale } from "../src/shared/sale.ts";
import { open } from "../src/main/database/index.ts";
import { addMovement, closeCash, currentCash, openCash } from "../src/main/services/cash.ts";
import { completeSale, loadDrafts, saveDrafts } from "../src/main/services/sales.ts";

const item = { productId: "p1", code: "1", description: "Cola", unit: "UN" as const, unitCents: 650 };
function paidSale(id: string, qty = 1, cashCents?: number): Sale {
  let s = newSale(id);
  for (let i = 0; i < qty; i++) s = addItem(s, item, `${id}-i${i}`);
  return addPayment(s, "cash", cashCents ?? 650 * qty, `${id}-p`);
}
const outbox = (h: ReturnType<typeof open>) => h.raw.prepare("SELECT event_type, status, seq FROM sync_outbox ORDER BY seq").all() as { event_type: string; status: string; seq: number }[];

test("não vende com caixa fechado e só permite um caixa aberto", () => {
  const h = open(":memory:");
  assert.throws(() => completeSale(h, paidSale("a")), /Abra o caixa/);
  openCash(h, { openingCents: 10000 });
  assert.throws(() => openCash(h, { openingCents: 0 }), /já existe/i);
});

test("venda grava itens, pagamentos, numeração sequencial e outbox na mesma transação", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0 });
  const r1 = completeSale(h, paidSale("v1", 2));
  const r2 = completeSale(h, paidSale("v2"));
  assert.deepEqual([r1.number, r2.number, r1.totalCents], [1, 2, 1300]);
  // o mesmo produto duas vezes vira uma linha com 2 unidades
  assert.deepEqual(h.raw.prepare("SELECT sale_id s, qty_milli q FROM sale_items ORDER BY sale_id").all(), [{ s: "v1", q: 2000 }, { s: "v2", q: 1000 }]);
  assert.deepEqual(outbox(h).map((e) => e.event_type), ["cash.opened", "sale.completed", "sale.completed"]);
  assert.deepEqual(outbox(h).map((e) => e.seq), [1, 2, 3]);
});

test("reenvio da mesma venda (retry após queda) não duplica nada", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0 });
  const s = paidSale("v1");
  const a = completeSale(h, s);
  const b = completeSale(h, s);
  assert.equal(b.duplicate, true);
  assert.equal(b.number, a.number);
  assert.equal((h.raw.prepare("SELECT count(*) n FROM sales").get() as { n: number }).n, 1);
  assert.equal(outbox(h).filter((e) => e.event_type === "sale.completed").length, 1);
});

test("falha no meio da venda desfaz tudo (sem venda órfã, sem evento)", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0 });
  h.raw.exec("CREATE TRIGGER boom BEFORE INSERT ON sync_outbox WHEN NEW.event_type='sale.completed' BEGIN SELECT RAISE(ABORT,'queda simulada'); END;");
  assert.throws(() => completeSale(h, paidSale("v1")), /queda simulada/);
  for (const table of ["sales", "sale_items", "payments"]) assert.equal((h.raw.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n, 0, table);
  h.raw.exec("DROP TRIGGER boom");
  assert.equal(completeSale(h, paidSale("v1")).number, 1); // número não foi "queimado"
});

test("totais são recalculados no main: venda adulterada pelo renderer é recusada", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0 });
  const forged = JSON.parse(JSON.stringify(paidSale("v1")));
  forged.items[0].unitCents = -5;
  assert.throws(() => completeSale(h, forged), /inválida/);
  const unpaid = addItem(newSale("v2"), item, "x");
  assert.throws(() => completeSale(h, unpaid), /paga/);
  assert.throws(() => completeSale(h, { id: "z", items: "x", payments: [] }), /inválida/);
});

test("caixa: esperado = abertura + dinheiro sem troco + suprimento − sangria; fechamento mostra diferença", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 10000 });
  completeSale(h, paidSale("v1", 1, 1000)); // paga 10,00 por 6,50 → troco 3,50 → entra 6,50
  addMovement(h, { kind: "supply", amountCents: 2000 });
  addMovement(h, { kind: "withdrawal", amountCents: 5000, reason: "banco" });
  assert.equal(currentCash(h.db)!.expectedCents, 10000 + 650 + 2000 - 5000);
  assert.throws(() => addMovement(h, { kind: "withdrawal", amountCents: 999999 }), /maior/);
  const r = closeCash(h, { countedCents: 7600 });
  assert.deepEqual({ ...r, id: undefined }, { id: undefined, expectedCents: 7650, countedCents: 7600, differenceCents: -50, divergent: true });
  assert.equal(currentCash(h.db), null);
  assert.throws(() => closeCash(h, { countedCents: 0 }), /Não há caixa/);
});

test("rascunhos sobrevivem a reinício; venda concluída não ressuscita; rascunho corrompido é descartado", () => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp-"));
  let cleanup = () => {};
  try {
    const path = join(dir, "db.sqlite");
    let h = open(path);
    const closeAll = () => { try { h.raw.close(); } catch { /* já fechado */ } };
    cleanup = closeAll;
    openCash(h, { openingCents: 0 });
    const current = addItem(newSale("cur"), item, "i1");
    const parked = addItem(newSale("park"), item, "i2");
    saveDrafts(h, { current, suspended: [parked] });
    h.raw.close(); // "queda": reabre do disco
    h = open(path);
    let d = loadDrafts(h);
    assert.equal(d.current?.id, "cur");
    assert.deepEqual(d.suspended.map((s) => s.id), ["park"]);
    // conclui a venda atual: sai dos rascunhos na mesma transação
    completeSale(h, addPayment(current, "cash", 650, "p"));
    assert.equal(loadDrafts(h).current, null);
    saveDrafts(h, { current, suspended: [parked] }); // tentativa de regravar venda já concluída
    assert.equal(loadDrafts(h).current, null);
    h.raw.prepare("INSERT INTO sale_drafts VALUES ('lixo','suspended','{nao-json','t')").run();
    d = loadDrafts(h);
    assert.equal(d.suspended.length, 1);
    assert.equal((h.raw.prepare("SELECT count(*) n FROM audit_logs WHERE action='draft.discarded'").get() as { n: number }).n, 1);
    h.raw.close();
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
