/** Fila comercial × backend v3 real (sem Electron): caixa, sangria, desconto, cartão, preço mudado, reenvio e fechamento. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { ApiClient } from "../../src/main/backend/api.ts";
import { EMPTY_VAULT, SessionService } from "../../src/main/backend/session.ts";
import { loadReference } from "../../src/main/backend/reference.ts";
import { searchProducts } from "../../src/main/backend/catalog.ts";
import { open } from "../../src/main/database/index.ts";
import { addMovement, closeCash, openCash } from "../../src/main/services/cash.ts";
import { completeSale } from "../../src/main/services/sales.ts";
import { CommercialSync } from "../../src/main/sync/commercial.ts";
import { addItem, addPayment, configure, newSale, setDiscount, setSurcharge } from "../../src/shared/sale.ts";

const API = process.env.STARCHEF_API ?? "http://127.0.0.1:18080/api/v1";
let n = 0;
const step = async (name, fn) => { await fn(); n++; console.log(`✔ ${name}`); };
// Terminal conhecido deste teste: o backend amarra a sessão de caixa ao terminal.
const terminal = "99999999-0000-4000-8000-000000000001";
const start = async (user) => {
  let h;
  const s = new SessionService({ apiUrl: () => API, installationId: terminal, onChange: () => {}, vault: { load: async () => EMPTY_VAULT, save: async () => {} }, openStore: () => (h = open(":memory:")) });
  const r = await s.login(user, "admin12345");
  if (r.status === "choose") await s.choose(r.restaurants[0].id);
  return { s, h: s.handle(), sync: new CommercialSync({ current: () => s.context(), onChange: () => {} }) };
};
try {
  const a = await start("admin");
  const ref = loadReference(a.h), op = a.s.operatorId, api = a.s.context().api;
  const P = Object.fromEntries(searchProducts(a.h, "").map((p) => [p.code, p]));
  const item = (code, qtyMilli) => ({ productId: P[code].id, code, description: P[code].description, unit: P[code].unit, unitCents: P[code].unitCents, qtyMilli });
  const rows = () => a.sync.list(a.h);
  const push = async () => { await a.sync.run(); await a.sync.run(); };
  const go = (sale, can = true) => completeSale(a.h, sale, op, undefined, can);

  await step("abertura do caixa chega ao StarChef", async () => {
    assert.ok(ref.stations.length > 0 && ref.methods.length >= 5);
    openCash(a.h, { openingCents: 10000, stationId: ref.stations[0].id, operatorId: op });
    await push();
    const r = rows().find((x) => x.type === "cash.opened");
    assert.ok(r.status === "sent", JSON.stringify(r));
  });
  const remote = a.h.raw.prepare("SELECT remote_id r, remote_note n FROM cash_sessions").get();
  if (remote.n) { // contagem diferente da última: o gerente (admin) aprova, como na vida real
    const r = await api.request("POST", `/cash-register/${remote.r}/approve/`, { reason: "teste" });
    assert.equal(r.status, "open");
    await push(); // a fila confere lá e libera a venda aqui (o PDV faz sozinho a cada volta)
  }
  const id = randomUUID(), sale = (() => {
    let s = addItem(newSale(id), item("BP-KILO", 450), randomUUID());
    s = addItem(s, item("BP-REFRI", 3000), randomUUID());
    s = setSurcharge(setDiscount(s, s.items[0].id, 146), s.items[1].id, 100);
    s = addPayment(s, "debit", 2000, randomUUID());
    return addPayment(s, "cash", 4000, randomUUID());
  })();
  await step("venda com peso, desconto de gerente, acréscimo, débito + dinheiro com troco", async () => {
    go(sale);
    await push();
    const r = rows().find((x) => x.type === "sale.completed");
    assert.equal(r.status, "sent", r.reason);
    const o = await api.request("GET", `/orders/${id}/`);
    assert.deepEqual([o.total, o.discount, o.service_fee, o.payment_status], ["52.00", "1.46", "1.00", "paid"]);
    assert.deepEqual(o.payments.map((p) => [p.card_subtype, p.amount, p.change_amount]).sort(), [["", "32.00", "8.00"], ["debit", "20.00", "0.00"]].sort());
  });
  await step("voucher com referência chega ao StarChef", async () => {
    const x = randomUUID();
    go(addPayment(addItem(newSale(x), item("BP-AGUA", 1000), randomUUID()), "voucher", P["BP-AGUA"].unitCents, randomUUID(), "NSU123"));
    await push();
    const row = rows().find((y) => y.type === "sale.completed" && y.status !== "sent");
    assert.equal(row, undefined, row?.reason);
    const o = await api.request("GET", `/orders/${x}/`);
    assert.deepEqual([o.payment_status, o.payments[0].metadata?.reference], ["paid", "NSU123"]);
  });
  await step("variação, adicional e observação chegam ao StarChef com o mesmo total", async () => {
    const all = searchProducts(a.h, ""), p = all.find((x) => x.variations.length || x.addons.length);
    if (!p) { console.log("  (sem produto com opções nos dados demo)"); return; }
    const o = { variationIds: p.variations.slice(0, 1).map((v) => v.id), addonIds: p.addons.slice(0, 1).map((x) => x.id), note: "sem cebola" }, c = configure(p, o), x = randomUUID();
    go(addPayment(addItem(newSale(x), { productId: p.id, code: p.code, ...c, unit: p.unit, qtyMilli: 1000, options: o }, randomUUID()), "pix", c.unitCents, randomUUID()));
    await push();
    const row = rows().find((y) => y.type === "sale.completed" && y.status !== "sent");
    assert.equal(row, undefined, row?.reason);
    const ord = await api.request("GET", `/orders/${x}/`);
    assert.equal(ord.total, (c.unitCents / 100).toFixed(2));
    assert.deepEqual([ord.items[0].customer_note, ord.items[0].addons.length, ord.items[0].variations.length], ["sem cebola", o.addonIds.length, o.variationIds.length]);
    console.log(`  ${c.description}`);
  });
  await step("resposta perdida: reenviar a mesma venda não duplica pedido, item nem pagamento", async () => {
    a.h.raw.prepare("UPDATE sync_outbox SET status='sending' WHERE event_type IN ('sale.completed','cash.opened')").run();
    await push();
    assert.ok(rows().every((x) => x.status === "sent"), JSON.stringify(rows()));
    const o = await api.request("GET", `/orders/${id}/`);
    assert.deepEqual([o.items.length, o.payments.length, o.total], [2, 2, "52.00"]);
  });
  await step("preço diferente do cadastro é recusado com motivo, sem gravar outro valor", async () => {
    const x = randomUUID();
    go(addPayment(addItem(newSale(x), { ...item("BP-AGUA", 1000), unitCents: 499 }, randomUUID()), "cash", 499, randomUUID()));
    await push();
    const r = rows().find((y) => y.status === "blocked");
    assert.match(r.reason, /total mudou/i);
    await assert.rejects(api.request("GET", `/orders/${x}/`), /./);
    a.h.raw.prepare("UPDATE sync_outbox SET status='sent' WHERE id=?").run(r.id); // encerra o caso do teste
  });
  await step("sangria e suprimento chegam", async () => {
    addMovement(a.h, { kind: "supply", amountCents: 2000, reason: "troco", operatorId: op });
    addMovement(a.h, { kind: "withdrawal", amountCents: 1000, reason: "banco", operatorId: op });
    await push();
    const mine = rows().filter((x) => x.type === "cash.supply" || x.type === "cash.withdrawal");
    assert.ok(mine.length === 2 && mine.every((x) => x.status === "sent"), JSON.stringify(mine));
  });
  await step("outra máquina não fecha o caixa deste terminal", async () => {
    const other = new ApiClient({ baseUrl: () => API, installationId: randomUUID(), onTokens: () => {} });
    other.tokens = (await other.login("admin", "admin12345")).tokens;
    await assert.rejects(other.request("POST", `/cash-register/${remote.r}/close/`, { actual_amount: "0.00" }), /./);
  });
  await step("fechamento chega depois de tudo", async () => {
    closeCash(a.h, { countedCents: 14200, operatorId: op });
    await push();
    const r = rows().find((x) => x.type === "cash.closed");
    assert.equal(r.status, "sent", r.reason);
    const c = await api.request("GET", `/cash-register/${remote.r}/`);
    console.log(`  no StarChef: ${c.status}, esperado ${c.expected_amount}, contado ${c.actual_amount}`);
    if (c.status !== "closed") await api.request("POST", `/cash-register/${remote.r}/approve/`, { reason: "fim do teste" });
  });
  a.s.closeStore();
  console.log(`\n${n} passos de envio real ok`);
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
}
process.exit();
