import assert from "node:assert/strict";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { checkTotals, spread } from "../src/main/fiscal/ini.ts";
import { snapshot } from "../src/main/fiscal/ini.ts";
import type { FiscalKit } from "../src/main/fiscal/kit.ts";
import { openCash } from "../src/main/services/cash.ts";
import { checkCoupon, refreshCoupons, suggestCoupons } from "../src/main/services/coupons.ts";
import { completeSale, loadSale } from "../src/main/services/sales.ts";
import { saleBody } from "../src/main/sync/body.ts";
import { addItem, addPayment, couponKey, newSale, setCoupon, setDiscount, setDocument, totals, type Sale } from "../src/shared/sale.ts";
import { couponUndo, documentUndo, itemUndo, paymentUndo, popUndo, type MakeUndo, type Undo } from "../src/shared/undo.ts";

const cola = { productId: "p1", code: "1", description: "Cola", unit: "UN" as const, unitCents: 650 };
const lanche = { productId: "p2", code: "2", description: "Lanche", unit: "UN" as const, unitCents: 2350 };
const two = () => addItem(addItem(newSale("v"), cola, "i1"), lanche, "i2"); // 30,00
const REF = { stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] };

test("cupom: entra no total à parte do desconto, sem passar da mercadoria", () => {
  const s = setCoupon(setDiscount(two(), "i1", 100), { code: "NATAL10", cents: 300, name: "Natal" });
  const t = totals(s);
  assert.deepEqual([t.subtotal, t.discounts, t.coupon, t.total], [3000, 100, 300, 2600]);
  assert.equal(totals(setCoupon(two(), { code: "X", cents: 99_999, name: "" })).total, 0);
  assert.equal(s.coupon?.key, couponKey(s));
  assert.notEqual(couponKey(setDocument(s, "52998224725")), s.coupon?.key); // CPF muda a regra do cupom
});

test("cupom: o envio leva o código e o desconto manual separado; a nota reparte o cupom entre os itens", () => {
  const s = setCoupon(two(), { code: "NATAL10", cents: 301, name: "" });
  const body = saleBody({ id: "v", document: null, totals: totals(s), items: s.items, payments: [], completedAt: "", coupon: "NATAL10" }, "R", "", REF as never) as { close: Record<string, unknown>; expected_total: string };
  assert.deepEqual([body.close.discount, body.close.coupon_code, body.expected_total], ["0.00", "NATAL10", "26.99"]);
  assert.deepEqual(spread(301, [650, 2350]), [65, 236]);
  assert.deepEqual(spread(10, [3, 4]), [3, 4]); // não passa do que cabe no item
  assert.deepEqual(spread(0, [10]), [0]);
  const kit = { restaurantId: "r", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, backendSeries: [1], provider: "manual", portalUrl: "", defaultProfile: "p", fetchedAt: "",
    issuer: { cnpj: "11222333000181", ie: "1", legalName: "L", tradeName: "L", street: "R", number: "1", district: "C", city: "Rio", cityIbge: "3304557", uf: "RJ", zip: "22010000" },
    profiles: { p: { id: "p", name: "A", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 0 } } } as unknown as FiscalKit;
  const snap = snapshot(addPayment(s, "cash", 2699, "p"), kit, () => null);
  assert.deepEqual(snap.lines.map((l) => l.vDesc), [65, 236]);
  checkTotals(snap);
});

test("cupom: a venda grava o código e a parte dele; venda que mudou depois do cupom é recusada", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0 });
  const s = setCoupon(two(), { code: "NATAL10", cents: 300, name: "" });
  completeSale(h, addPayment(s, "cash", 2700, "p"));
  assert.deepEqual(h.raw.prepare("SELECT discount_cents d, coupon_code c, coupon_cents k, total_cents t FROM sales").get(), { d: 300, c: "NATAL10", k: 300, t: 2700 });
  const payload = JSON.parse((h.raw.prepare("SELECT payload FROM sync_outbox WHERE event_type='sale.completed'").get() as { payload: string }).payload);
  assert.equal(payload.coupon, "NATAL10");
  assert.equal(totals(loadSale(h, "v")!).total, 2700); // reimpressão e nota refeita mantêm o cupom
  const stale: Sale = { ...addItem(s, { ...cola, productId: "p3", description: "Água" }, "i3"), id: "w" };
  assert.throws(() => completeSale(h, addPayment(stale, "cash", 9000, "p2")), /mudou depois do cupom/);
});

test("cupom conferido AQUI: baixado no Sincronizar, regras do cadastro e o desconto como no StarChef, sem perguntar ao servidor", async () => {
  const h = open(":memory:");
  const remote = { request: async (_m: string, path: string) => {
    assert.match(path, /^\/promotions\/coupons\/\?/);
    return { results: [
      { code: "natal10", name: "Natal", discount_kind: "percent", discount_value: "10.00", max_discount_amount: "2.50", minimum_order_value: "20.00", is_enabled: true, order_types: [], restaurant: "R", usage_count: 9 },
      { code: "CPF5", name: "Por CPF", discount_kind: "amount", discount_value: "5.00", is_enabled: true, single_use_per_customer: true, restaurant: null },
      { code: "ACABOU", discount_kind: "amount", discount_value: "5.00", is_enabled: true, remaining_uses: 0 },
      { code: "VENCEU", discount_kind: "amount", discount_value: "5.00", is_enabled: true, ends_at: "2020-01-01T00:00:00Z" },
      { code: "OUTRALOJA", discount_kind: "amount", discount_value: "5.00", is_enabled: true, restaurant: "X" },
    ] };
  } };
  await refreshCoupons({ h, api: remote, operatorId: "u", restaurantId: "R" } as never);
  const offline = { request: () => { throw new Error("a operação não pergunta ao servidor"); } };
  const c = { h, api: offline, operatorId: "u", restaurantId: "R" } as never;
  const s = two();
  const r = await checkCoupon(c, "natal10", s);
  assert.deepEqual([r.code, r.cents, r.key], ["NATAL10", 250, couponKey(s)], "10% de 30,00 com teto de 2,50");
  await assert.rejects(checkCoupon(c, "CPF5", s), /informe o CPF/);
  assert.equal((await checkCoupon(c, "CPF5", setDocument(s, "52998224725"))).cents, 500, "com CPF: a pessoa o StarChef confere");
  await assert.rejects(checkCoupon(c, "ACABOU", s), /limite de usos/);
  await assert.rejects(checkCoupon(c, "VENCEU", s), /venceu/);
  await assert.rejects(checkCoupon(c, "OUTRALOJA", s), /Sincronizar/);
  assert.deepEqual((await suggestCoupons(c, "")).map((x) => x.code)[0], "NATAL10", "o mais usado primeiro");
});

test("Esc desfaz: no pagamento tira o último pagamento, depois o cupom; na venda, o último item", () => {
  const stack: Undo[] = [];
  let sale = newSale("v");
  const act = (fn: (s: Sale) => Sale, make: MakeUndo) => { const before = sale; sale = fn(sale); const u = make(before, sale); if (u) stack.push(u); };
  act((s) => addItem(s, cola, "i1"), itemUndo);
  act((s) => addItem(s, cola, "i9"), itemUndo); // somou na linha i1
  act((s) => addItem(s, lanche, "i2"), itemUndo);
  act((s) => setCoupon(s, { code: "X", cents: 100, name: "" }), couponUndo);
  act((s) => setDocument(s, "52998224725"), documentUndo);
  act((s) => addPayment(s, "pix", 1000, "p1"), paymentUndo);
  const esc = (scope: Undo["scope"]) => { const r = popUndo(stack, sale, scope); if (r) sale = r.sale; return r?.label ?? null; };
  assert.throws(() => popUndo([...stack], sale, "sale"), /remova os pagamentos/); // item não sai com pagamento lançado
  assert.equal(esc("pay"), "Pagamento retirado.");
  assert.equal(esc("pay"), "CPF/CNPJ retirado.");
  assert.equal(esc("pay"), "Cupom retirado.");
  assert.equal(esc("pay"), null); // nada mais no pagamento: o Esc volta para a venda
  assert.equal(sale.coupon, undefined);
  assert.equal(esc("sale"), "Lanche retirado.");
  assert.equal(esc("sale"), "Cola retirado.");
  assert.equal(sale.items[0]?.qtyMilli, 1000); // a segunda Cola volta a uma
  assert.equal(esc("sale"), "Cola retirado.");
  assert.deepEqual([sale.items.length, sale.lastItemId], [0, null]);
  assert.equal(esc("sale"), null);
});

test("cupom: o tipo do pedido é o que ele terá no StarChef (comanda, mesa, atendimento)", async () => {
  const { orderTypeOf, refusal } = await import("../src/main/services/coupons.ts");
  const balcao = two();
  const comanda = addItem(newSale("c"), { ...cola, command: { id: "k", itemId: "ki", label: "7" } }, "ci");
  assert.deepEqual([orderTypeOf(balcao), orderTypeOf(comanda), orderTypeOf({ ...balcao, table: { id: "t", number: "5", guests: 2 } })], ["counter", "command", "table"]);
  const soBalcao = { code: "B", name: "", kind: "amount" as const, value: 5, maxCents: null, minCents: 0, enabled: true, startsAt: null, endsAt: null, orderTypes: ["counter"], requiresDocument: false, byPerson: false, remaining: null, uses: 0 };
  assert.match(refusal(soBalcao, { subtotalCents: 650, orderType: orderTypeOf(comanda), cpf: "" }) ?? "", /tipo de pedido/);
});
