import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { openCash } from "../src/main/services/cash.ts";
import { toItem, verifyCommands } from "../src/main/services/commands.ts";
import { KitchenService, reachable, saveKitchen } from "../src/main/services/kitchen.ts";
import { report } from "../src/main/services/reports.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { saleBody } from "../src/main/sync/body.ts";
import { addItem, addPayment, cancelItem, kitchenPending, markKitchen, newSale, parseSale, setQuantity, setService, totals, type Sale } from "../src/shared/sale.ts";

const printer = (over = {}) => ({ id: "p1", name: "Cozinha", connection: "network", driver: "escpos", endpoint: "", host: "10.0.0.5", sectorId: "sec", autoPrint: true, port: 9100, baudRate: 9600, drawerPin: 2 as const, drawerOnMs: 50, drawerOffMs: 500, ...over });
const REF = (printers = [printer()]) => ({ stations: [], scales: [], printers, methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }, { id: "x", name: "PIX", type: "pix", reference: false }, { id: "k", name: "Cartão", type: "card", reference: false }] });

function rig(printers = [printer()], settings = { agent: true }) {
  const h = open(":memory:"), sent: string[] = [], calls: string[] = [], b = { down: false, claim: 200, offline: false, jobs: [] as Record<string, unknown>[], total: "" };
  const clock = { t: Date.now() };
  openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
  saveReference(h, REF(printers));
  saveKitchen(h, settings);
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','1','','Cola','cola','UN',650,'',0,1,'t','{}','sec','Cozinha')").run();
  const api = { request: async (m: string, path: string) => {
    calls.push(`${m} ${path.split("?")[0]}`);
    if (b.offline) throw new OfflineError("x");
    if (path.startsWith("/print-jobs/?")) return { results: b.jobs };
    if (path.endsWith("/claim/") && b.claim === 409) throw new ApiError(409, "outro");
    if (path === "/orders/submit/") return { order: { total: b.total } };
    return {};
  } } as unknown as ApiClient;
  const k = new KitchenService({ send: async (_p, text) => { if (b.down) throw new Error("sem papel"); sent.push(text); }, queues: () => ["USB1"], operator: () => "Ana", onError: () => {}, now: () => clock.t });
  const sale = (id = "v") => addItem(newSale(id), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, options: { variationIds: [], addonIds: [], note: "sem gelo" } }, `${id}i`);
  const sell = (s: Sale = sale()) => completeSale(h, addPayment(s, "cash", totals(s).total, `${s.id}p`), "u", (x) => k.onSale(h, x));
  const run = (ms = 0) => { clock.t += ms; return k.run(h, api, "R"); };
  const jobs = () => (h.raw.prepare("SELECT status s FROM kitchen_jobs ORDER BY created_at").all() as { s: string }[]).map((r) => r.s);
  const batch = () => (h.raw.prepare("SELECT printed_here p FROM kitchen_batches").get() as { p: number } | undefined)?.p;
  return { h, api, b, k, sent, calls, sale, sell, run, jobs, batch, clock };
}
const remote = (over = {}) => ({ id: "j1", printer: "p1", status: "pending", job_type: "kitchen_ticket", created_at: new Date().toISOString(), payload: { text_content: "COMANDA 7" }, ...over });

test("venda sai na cozinha sem rede, com observação, e o servidor sabe que já saiu", async () => {
  const r = rig();
  r.b.offline = true;
  r.sell();
  await r.run();
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!, /COZINHA[\s\S]*VENDA 1[\s\S]*BALCAO[\s\S]*ATENDENTE: Ana[\s\S]*1x Cola[\s\S]*OBS: sem gelo/);
  assert.ok(r.sent[0]!.split("\n").every((l) => l.length <= 32));
  assert.deepEqual([r.jobs(), r.batch()], [["done"], 1]);
});

test("cupom por setor: todas as impressoras ativas do setor, com ou sem \"Imprimir automaticamente\"; outro setor não; sem impressora, quem decide é o servidor", async () => {
  const two = rig([printer(), printer({ id: "p2", name: "Cozinha 2", host: "10.0.0.6", autoPrint: false }), printer({ id: "p3", name: "Bar", sectorId: "bar" })]);
  two.b.offline = true;
  two.sell();
  await two.run();
  assert.deepEqual([two.sent.length, two.jobs(), two.batch()], [2, ["done", "done"], 1], "as duas da cozinha, sem internet; a do bar não");
  for (const p of [[], [printer({ sectorId: "outro" })]]) {
    const r = rig(p);
    r.sell();
    assert.deepEqual([r.jobs(), r.batch()], [[], 0]);
  }
  assert.equal(reachable(printer({ connection: "windows", endpoint: "USB1" }), ["USB1"])!.target, "USB1");
  assert.equal(reachable(printer({ autoPrint: false }), []), null, "a fila do StarChef continua só nas automáticas");
  assert.ok(reachable(printer({ autoPrint: false }), [], false), "o cupom de setor daqui vai mesmo sem o automático");
});

test("impressora fora do alcance não segura as outras: fica na lista com o motivo; venda com item de comanda imprime o resto", async () => {
  const r = rig([printer(), printer({ id: "p2", name: "Outra", connection: "windows", endpoint: "OUTRA" }), printer({ id: "p3", name: "Serial", connection: "serial", endpoint: "COM3" })]);
  const s = addItem(r.sale(), { productId: "p", code: "C7", description: "Cola da comanda", unit: "UN", unitCents: 650, command: { id: "c", itemId: "ci", label: "7" } }, "vc");
  r.sell(s);
  await r.run();
  assert.equal(r.sent.length, 1);
  assert.doesNotMatch(r.sent[0]!, /da comanda/, "o item da comanda já foi pela rodada dela");
  assert.deepEqual([r.jobs().sort(), r.batch()], [["done", "failed", "failed"], 1]);
  const why = r.h.raw.prepare("SELECT printer_name n, message m FROM kitchen_jobs WHERE status='failed' ORDER BY printer_name").all() as { n: string; m: string }[];
  assert.deepEqual(why.map((x) => x.n), ["Outra", "Serial"]);
  assert.match(why[0]!.m, /fora do alcance/);
});

test("Enviar para os setores antes do pagamento: sai já (sem internet); concluir imprime só o novo, e o que saiu e foi cancelado vira CANCELAMENTO", async () => {
  const r = rig();
  r.b.offline = true;
  let s = r.sale();
  assert.equal(kitchenPending(s).add.length, 1);
  assert.equal(r.k.sendSale(r.h, s), 1);
  await r.run();
  assert.match(r.sent[0]!, /NOVO PEDIDO[\s\S]*COZINHA[\s\S]*PEDIDO EM ABERTO[\s\S]*1x Cola/);
  s = markKitchen(s);
  assert.deepEqual(kitchenPending(s), { add: [], remove: [] }, "nada a mandar de novo");
  assert.deepEqual(parseSale(JSON.parse(JSON.stringify(s))).kitchen, s.kitchen, "o que já foi sobrevive ao rascunho");
  s = setQuantity(s, "vi", 3000); // +2
  s = addItem(s, { productId: "p", code: "1", description: "Cola 2", unit: "UN", unitCents: 650 }, "v2");
  s = cancelItem(s, "v2", "engano"); // nunca enviado: nada para a cozinha
  r.sell(s);
  await r.run();
  assert.equal(r.sent.length, 2);
  assert.match(r.sent[1]!, /NOVO PEDIDO[\s\S]*VENDA 1[\s\S]*2x Cola/, "só a diferença");
  assert.doesNotMatch(r.sent[1]!, /Cola 2/);
  assert.equal(r.batch(), 1, "o StarChef sabe que já saiu aqui");
  const c = rig();
  let x = markKitchen(c.sale("w"));
  x = cancelItem(x, "wi", "desistiu");
  assert.equal(c.k.sendSale(c.h, x), 1);
  await c.run();
  assert.match(c.sent[0]!, /CANCELAMENTO[\s\S]*1x Cola/);
});

test("impressora sem papel: tenta de novo e não imprime duas vezes", async () => {
  const r = rig();
  r.b.down = true;
  r.sell();
  await r.run();
  assert.deepEqual(r.jobs(), ["pending"]);
  await r.run(1000);
  r.b.down = false;
  await r.run(600_000);
  await r.run(600_000);
  assert.deepEqual([r.sent.length, r.jobs()], [1, ["done"]]);
});

test("queda no meio da impressão: sai de novo marcada", async () => {
  const r = rig();
  r.sell();
  r.h.raw.prepare("UPDATE kitchen_jobs SET status='printing'").run();
  r.k.recover(r.h);
  await r.run();
  assert.match(r.sent[0]!, /REIMPRESSAO/);
});

test("fila do StarChef: reserva, imprime uma vez e confirma; confirmação perdida não reimprime", async () => {
  const r = rig();
  r.b.jobs = [remote(), remote({ id: "j2", payload: { text_content: "x", manual_only: true } }), remote({ id: "j3", printer: "outra" }), remote({ id: "j4", created_at: "2020-01-01T00:00:00Z" }), remote({ id: "j5", status: "scheduled" })];
  await r.run();
  assert.deepEqual(r.sent, ["COMANDA 7"]);
  assert.ok(r.calls.indexOf("POST /print-jobs/j1/claim/") < r.calls.indexOf("POST /print-jobs/j1/mark-printed/"));
  r.h.raw.prepare("UPDATE kitchen_jobs SET status='printed'").run();
  await r.run();
  assert.deepEqual([r.sent.length, r.jobs()], [1, ["done"]]);
});

test("outro terminal levou: não imprime. Reserva vencida é renovada antes de imprimir", async () => {
  const a = rig();
  a.b.jobs = [remote()];
  a.b.claim = 409;
  await a.run();
  assert.deepEqual([a.sent.length, a.jobs()], [0, []]);
  const c = rig();
  c.b.jobs = [remote()];
  c.b.down = true;
  await c.run();
  c.b.down = false;
  c.b.claim = 409;
  await c.run(600_000);
  assert.deepEqual([c.sent.length, c.jobs()], [0, ["failed"]]);
});

const noted = (id = "ci1") => ({ id: "c1", itemId: id, label: "7" });
test("comanda na venda: vai como anotação, não como item novo; não pode ser alterada nem repetida", () => {
  let s = addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, command: noted() }, "a");
  s = addItem(s, { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "b");
  assert.throws(() => addItem(s, { productId: "p", code: "1", description: "x", unit: "UN", unitCents: 1, command: noted() }, "c"), /já está na venda/);
  assert.throws(() => setQuantity(s, "a", 2000), /comanda/);
  const body = saleBody({ id: "v", document: null, totals: totals(s), items: s.items, payments: [], completedAt: "" }, "R", "", REF()) as Record<string, unknown[]>;
  assert.deepEqual([body.commands, body.command_items, (body.items as { id: string }[]).map((i) => i.id), body.expected_total], [["c1"], ["ci1"], ["b"], "13.00"]);
  const without = cancelItem(s, "a"); // retirar da venda deixa a anotação na comanda
  assert.equal("commands" in saleBody({ id: "v", document: null, totals: totals(without), items: without.items, payments: [], completedAt: "" }, "R", "", REF()), false);
  assert.deepEqual(parseSale(JSON.parse(JSON.stringify(s))), s);
  assert.throws(() => parseSale({ ...s, items: s.items.map((i) => ({ ...i, command: noted() })) }), /repetido/);
});

test("antes de receber, confere a comanda no servidor; mudou, recusa; sem rede, cobra pela última cópia", async () => {
  const r = rig();
  const s = addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, command: noted() }, "a");
  const c = { h: r.h, api: r.api, operatorId: "u", restaurantId: "R" };
  r.b.total = "6.50";
  await verifyCommands(c, s);
  r.b.total = "0.00";
  await assert.rejects(verifyCommands(c, s), /mudou/);
  r.b.offline = true;
  await verifyCommands(c, s); // sem rede: o StarChef confere quando a venda chegar
  r.calls.length = 0;
  await verifyCommands(c, r.sale()); // venda de balcão nunca depende disto
  assert.deepEqual(r.calls, []);
});

test("item de comanda: o total do servidor já inclui adicionais e nunca é cobrado a mais", () => {
  const i = toItem({ id: "1", product: "p", product_name: "Burger", pricing_unit: "unit", quantity: "2.000", unit_price: "25.00", total_price: "50.00", status: "queued", addons: [{ addon_name: "Bacon", total_price: "10.00" }] });
  assert.deepEqual([i.unitCents, i.qtyMilli, i.chargeable, i.sent, i.description], [2500, 2000, true, true, "Burger (+Bacon)"]);
  assert.equal(toItem({ id: "1", product: "p", quantity: "0.450", unit_price: "69.90", total_price: "31.46", pricing_unit: "kg" }).chargeable, true);
  assert.equal(toItem({ id: "1", product: "p", quantity: "0.333", unit_price: "10.00", total_price: "9.99" }).totalCents, 999);
  assert.equal(toItem({ id: "1", product: "p", quantity: "abc", unit_price: "10.00", total_price: "9.99" }).chargeable, false);
});

test("item de comanda não volta para a cozinha pela venda", async () => {
  const r = rig();
  r.sell(addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, command: noted() }, "a"));
  await r.run();
  assert.deepEqual([r.sent.length, r.batch()], [0, 0]);
});

test("entrega exige endereço; tipo e cliente vão no envio", () => {
  const s = setService(addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "a"), { kind: "delivery", customerId: "cl", customerName: "Ana", addressId: "ad", addressText: "Rua X" });
  assert.deepEqual(parseSale(JSON.parse(JSON.stringify(s))).service, s.service);
  assert.throws(() => parseSale({ ...s, service: { ...s.service, addressId: null } }), /endereço/);
  const b = saleBody({ id: "v", document: null, totals: totals(s), items: s.items, payments: [], completedAt: "", service: s.service }, "R", "", REF());
  assert.deepEqual([b.order_type, b.customer], ["delivery", "cl"]);
  assert.equal("service" in setService(s, null), false);
});

test("relatório: troco fora do dinheiro, cancelada à parte, soma das formas = total", () => {
  const r = rig([], { sales: false, agent: false });
  const pay = (id: string, f: (s: Sale) => Sale) => completeSale(r.h, f(r.sale(id)), "u");
  pay("a", (s) => addPayment(s, "cash", 1000, "a1"));
  pay("b", (s) => addPayment(addPayment(s, "pix", 400, "b1"), "cash", 250, "b2"));
  pay("c", (s) => addPayment(s, "credit", 650, "c1"));
  r.h.raw.prepare("UPDATE sales SET status='cancelled' WHERE id='c'").run();
  const d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const x = report(r.h, { from: day, to: day });
  assert.deepEqual([x.sales, x.totalCents, x.averageCents, x.cancelled, x.cancelledCents], [2, 1300, 650, 1, 650]);
  assert.deepEqual(x.methods.map((m) => [m.method, m.totalCents]), [["cash", 900], ["pix", 400]]);
  assert.deepEqual(x.products.map((p) => [p.qtyMilli, p.totalCents]), [[2000, 1300]]);
  assert.equal(report(r.h, { from: "2020-01-01", to: "2020-01-02" }).sales, 0);
  for (const bad of [{ from: "2020-02-31", to: day }, { from: day, to: "2020-01-01" }, {}]) assert.throws(() => report(r.h, bad), /inválid/);
});
