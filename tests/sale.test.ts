import assert from "node:assert/strict";
import { test } from "node:test";

import { lineTotal, parseMoney, parseQty } from "../src/shared/money.ts";
import {
  addItem, addPayment, canFinalize, cancelItem, configure, newSale, NO_OPTIONS, parseSale, removePayment, reprice, setOptions, setDiscount, setQuantity, totals, validDocument,
} from "../src/shared/sale.ts";

const cola = { productId: "p1", code: "7891", description: "Refrigerante", unit: "UN" as const, unitCents: 650 };

test("buffet por kg: R$ 69,90 × 0,450 kg = R$ 31,46 (half-up)", () => {
  assert.equal(lineTotal(6990, 450), 3146);
});

test("sem erro de ponto flutuante: 0,1 + 0,2 em centavos", () => {
  assert.equal(lineTotal(10, 1000) + lineTotal(20, 1000), 30);
});

test("mesmo produto 3 vezes soma na mesma linha; peso, comanda, outra escolha ou linha com desconto ficam separados", () => {
  let s = newSale("v1");
  for (let i = 0; i < 3; i++) s = addItem(s, cola, `i${i}`);
  assert.deepEqual([s.items.length, s.items[0]!.qtyMilli, totals(s).total, s.lastItemId], [1, 3000, 1950, "i0"]);
  s = addItem(s, { ...cola, qtyMilli: 2000 }, "q");
  assert.equal(s.items[0]!.qtyMilli, 5000, "2*código soma 2");
  s = addItem(s, { ...cola, options: { variationIds: [], addonIds: [], note: "sem gelo" } }, "o");
  s = addItem(s, { ...cola, unit: "KG", qtyMilli: 450 }, "k1");
  s = addItem(s, { ...cola, unit: "KG", qtyMilli: 450 }, "k2");
  s = addItem(s, { ...cola, command: { id: "c", itemId: "ci", label: "7" } }, "c1");
  assert.deepEqual(s.items.map((i) => i.id), ["i0", "o", "k1", "k2", "c1"]);
  s = setDiscount(s, "i0", 100);
  s = addItem(s, cola, "d");
  assert.equal(s.items.at(-1)!.id, "d", "linha com desconto não recebe mais unidades");
  s = cancelItem(s, "d");
  s = addItem(s, { ...cola, productId: null }, "n");
  assert.equal(s.items.at(-1)!.id, "n", "sem produto do catálogo não agrupa");
});

test("cancelar item remove do total e mantém a numeração", () => {
  let s = addItem(addItem(newSale("v"), cola, "a"), { ...cola, productId: "outro" }, "b");
  s = cancelItem(s, "a");
  assert.deepEqual([totals(s).count, totals(s).total], [1, 650]);
  assert.equal(s.items[1]?.seq, 2);
  assert.throws(() => cancelItem(s, "a"));
});

test("quantidade e desconto", () => {
  let s = addItem(newSale("v"), cola, "a");
  s = setQuantity(s, "a", 3000);
  s = setDiscount(s, "a", 150);
  const t = totals(s);
  assert.deepEqual([t.subtotal, t.discounts, t.total], [1950, 150, 1800]);
  assert.throws(() => setDiscount(s, "a", 2000), RangeError);
  assert.throws(() => setQuantity(s, "a", 0), RangeError);
});

test("múltiplos pagamentos, pagamento parcial e troco só em dinheiro", () => {
  let s = addItem(newSale("v"), { ...cola, unitCents: 5000 }, "a");
  s = addPayment(s, "pix", 2000, "p1");
  assert.equal(totals(s).remaining, 3000);
  assert.equal(canFinalize(s), false);
  assert.throws(() => addPayment(s, "credit", 3500, "x"), RangeError);
  s = addPayment(s, "cash", 5000, "p2");
  const t = totals(s);
  assert.deepEqual([t.remaining, t.change], [0, 2000]);
  assert.equal(canFinalize(s), true);
  s = removePayment(s, "p2");
  assert.equal(canFinalize(s), false);
});

test("não altera itens depois de lançar pagamento", () => {
  let s = addItem(newSale("v"), cola, "a");
  s = addPayment(s, "cash", 1000, "p");
  assert.throws(() => addItem(s, cola, "b"));
  assert.throws(() => cancelItem(s, "a"));
});

test("venda vazia não aceita pagamento nem finaliza", () => {
  const s = newSale("v");
  assert.throws(() => addPayment(s, "cash", 100, "p"));
  assert.equal(canFinalize(s), false);
});

test("entradas numéricas", () => {
  assert.equal(parseMoney("12,50"), 1250);
  assert.equal(parseMoney("R$ 1.234,5"), 123450);
  assert.equal(parseMoney("-1"), null);
  assert.equal(parseQty("0,450"), 450);
  assert.equal(parseQty("0"), null);
  assert.equal(parseQty("1,2345"), null);
});

test("CPF e CNPJ", () => {
  assert.equal(validDocument("529.982.247-25"), true);
  assert.equal(validDocument("111.111.111-11"), false);
  assert.equal(validDocument("11.222.333/0001-81"), true);
  assert.equal(validDocument("123"), false);
});

test("variação e adicionais: preço, descrição e troca num item já lançado", () => {
  const p = { description: "Pizza", unitCents: 5000, variations: [{ id: "g", name: "Grande", deltaCents: 1500 }, { id: "b", name: "Brotinho", deltaCents: -2000 }], addons: [{ id: "x", name: "Borda", priceCents: 800 }] };
  const o = { variationIds: ["g"], addonIds: ["x"], note: "sem cebola" };
  assert.deepEqual(configure(p, o), { description: "Pizza (Grande, +Borda)", unitCents: 7300 });
  assert.equal(configure(p, { ...o, variationIds: ["b"], addonIds: ["inexistente"] }).unitCents, 3000);
  let s = addItem(newSale("v"), { ...cola, options: o, unitCents: 7300, qtyMilli: 2000 }, "a");
  s = setDiscount(s, "a", 14000);
  s = setOptions(s, "a", { options: NO_OPTIONS, description: "Pizza", unitCents: 5000 });
  assert.deepEqual([totals(s).subtotal, totals(s).discounts, totals(s).total], [10000, 10000, 0], "desconto nunca passa do item");
  assert.deepEqual(parseSale(JSON.parse(JSON.stringify(s))).items[0]!.options, NO_OPTIONS);
  assert.throws(() => parseSale({ ...s, items: [{ ...s.items[0], options: { variationIds: [1], addonIds: [] } }] }), /opções/);
  assert.throws(() => setOptions(s, "a", { options: NO_OPTIONS, description: "x", unitCents: -1 }), RangeError);
});

test("cadastro mudou com a venda aberta: preço de agora (com as escolhas), aviso do que não dá para trocar; com pagamento só avisa", () => {
  const entry = (unitCents: number, unit: "UN" | "KG" = "UN") => ({ description: "x", unitCents, unit, variations: [{ id: "g", name: "Grande", deltaCents: 200 }], addons: [] });
  let s = addItem(newSale("v"), { productId: "a", code: "1", description: "Suco (Grande)", unit: "UN", unitCents: 700, qtyMilli: 2000, options: { variationIds: ["g"], addonIds: [], note: "" } }, "i1");
  s = addItem(s, { productId: "b", code: "2", description: "Morango", unit: "KG", unitCents: 3000, qtyMilli: 350 }, "i2");
  s = addItem(s, { productId: "c", code: "3", description: "Água", unit: "UN", unitCents: 300 }, "i3");
  s = setDiscount(s, "i1", 1400);
  const cat: Record<string, ReturnType<typeof entry> | null> = { a: entry(400), b: entry(1500, "UN"), c: null };
  const r = reprice(s, (id) => cat[id]);
  assert.equal(r.sale.items[0]!.unitCents, 600, "preço novo + variação");
  assert.equal(r.sale.items[0]!.discountCents, 1200, "desconto não passa do item");
  assert.equal(r.sale.items[1]!.unitCents, 3000, "virou unidade: não troca sozinho");
  assert.deepEqual(r.changes, ["Suco (Grande): R$ 7,00 → R$ 6,00.", "Morango agora é vendido por unidade: cancele e lance de novo.", "Água saiu do cadastro: cancele o item."]);
  assert.deepEqual(reprice(s, () => undefined), { sale: s, changes: [] }, "sem resposta do catálogo: nada muda");
  const paid = addPayment(s, "cash", 100, "p");
  const locked = reprice(paid, (id) => cat[id]);
  assert.equal(locked.sale, paid);
  assert.match(locked.changes[0]!, /remova os pagamentos/);
});
