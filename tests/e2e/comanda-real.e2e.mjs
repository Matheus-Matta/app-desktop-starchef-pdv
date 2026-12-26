/** Comanda, mesa, cozinha e entrega × backend v3 real (sem Electron). Cria e encerra o que usa. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { OfflineError } from "../../src/main/backend/api.ts";
import { searchProducts } from "../../src/main/backend/catalog.ts";
import { loadReference } from "../../src/main/backend/reference.ts";
import { EMPTY_VAULT, SessionService } from "../../src/main/backend/session.ts";
import { open } from "../../src/main/database/index.ts";
import { openCash } from "../../src/main/services/cash.ts";
import * as C from "../../src/main/services/commands.ts";
import { KitchenService, saveKitchen } from "../../src/main/services/kitchen.ts";
import { completeSale } from "../../src/main/services/sales.ts";
import { CommercialSync } from "../../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale, setFee, setService, totals } from "../../src/shared/sale.ts";

const API = process.env.STARCHEF_API ?? "http://127.0.0.1:18080/api/v1";
let n = 0, h;
const step = async (name, fn) => { await fn(); n++; console.log(`✔ ${name}`); };
const s = new SessionService({ apiUrl: () => API, installationId: "99999999-0000-4000-8000-000000000002", onChange: () => {}, vault: { load: async () => EMPTY_VAULT, save: async () => {} }, openStore: () => (h = open(":memory:")) });
try {
  const r = await s.login("admin", "admin12345");
  // Caixa que uma rodada anterior DESTE teste deixou aberto (mesmo terminal de teste) impede este de abrir o dele.
  // Só os deste terminal: nunca o de quem usa o backend de teste no dia a dia.
  for (const x of ((await s.context().api.request("GET", "/cash-register/?ordering=-opened_at&page_size=20")).results ?? []).filter((x) => x.opened_terminal_installation_id === "99999999-0000-4000-8000-000000000002" && !String(x.status).startsWith("closed"))) {
    await s.context().api.request("POST", `/cash-register/${x.id}/force-release/`, { reason: "limpeza do teste de comanda" }).catch(() => undefined);
  }
  if (r.status === "choose") await s.choose(r.restaurants[0].id);
  const ctx = s.context(), { api, operatorId: op } = ctx;
  const sync = new CommercialSync({ current: () => s.context(), onChange: () => {} });
  const push = async () => { for (let i = 0; i < 4; i++) { h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run(); await sync.run(); } };
  openCash(h, { openingCents: 10000, stationId: loadReference(h).stations[0].id, operatorId: op });
  await push();
  const cash = h.raw.prepare("SELECT remote_id r, remote_note n FROM cash_sessions").get();
  if (cash.n) await api.request("POST", `/cash-register/${cash.r}/approve/`, { reason: "teste" });
  const products = searchProducts(h, ""), P = Object.fromEntries(products.map((p) => [p.code, p]));

  const number = 9000 + Math.floor(Math.random() * 900);
  const card = await api.request("POST", "/commands/", { restaurant: ctx.restaurantId, number });
  const spy = h.raw.prepare("SELECT status, failure_reason f FROM sync_outbox WHERE event_type='sale.completed' ORDER BY seq DESC LIMIT 1");
  await step("acha a comanda pelo número e lança unidade, peso e produto com opções", async () => {
    const c = await C.findCommand(ctx, String(number));
    assert.equal(c.id, card.id);
    await C.launch(ctx, c.id, { productId: P["BP-REFRI"].id, qtyMilli: 2000, options: null });
    await C.launch(ctx, c.id, { productId: P["BP-KILO"].id, qtyMilli: 450, options: null });
    const o = products.find((p) => p.addons.length);
    if (o) await C.launch(ctx, c.id, { productId: o.id, qtyMilli: 1000, options: { variationIds: o.variations.slice(0, 1).map((v) => v.id), addonIds: o.addons.slice(0, 1).map((a) => a.id), note: "bem passado" } });
    const d = await C.commandItems(ctx, c.id);
    assert.equal(d.items.length, o ? 3 : 2);
    assert.ok(d.items.every((i) => i.chargeable), JSON.stringify(d.items));
    assert.equal(d.items.reduce((a, i) => a + i.totalCents, 0), d.command.totalCents);
  });
  await step("vincula à mesa, transfere a mesa e desvincula", async () => {
    const tables = (await C.listTables(ctx)).filter((t) => t.commands.length === 0 && t.status === "free");
    assert.ok(tables.length >= 2, "precisa de duas mesas livres");
    await C.linkTable(ctx, card.id, tables[0].id);
    await C.transferTable(ctx, tables[0].id, tables[1].id);
    assert.equal((await C.commandItems(ctx, card.id)).command.tableId, tables[1].id);
    await C.linkTable(ctx, card.id, null);
    assert.equal((await C.commandItems(ctx, card.id)).command.tableId, null);
  });
  await step("cancela um item e envia o resto à cozinha", async () => {
    await C.launch(ctx, card.id, { productId: P["BP-AGUA"].id, qtyMilli: 1000, options: null });
    const extra = (await C.commandItems(ctx, card.id)).items.find((i) => i.productId === P["BP-AGUA"].id);
    await C.voidItem(ctx, card.id, extra.id, { reason: "lançado errado", cashPassword: "" });
    await C.sendToKitchen(ctx, card.id, () => false); await push(); // sem impressora neste teste: o StarChef imprime
    const d = await C.commandItems(ctx, card.id);
    assert.ok(!d.items.some((i) => i.id === extra.id) && d.items.every((i) => i.sent), JSON.stringify(d.items));
  });
  const line = (c, i) => ({ productId: i.productId, code: `C${c.number}`, description: i.description, unit: i.unit, unitCents: i.unitCents, qtyMilli: i.qtyMilli, command: { id: c.id, itemId: i.id, label: c.number } });
  const sell = async (sale) => { await C.verifyCommands(ctx, sale); completeSale(h, sale, op, (x) => kitchen.onSale(h, x)); await push(); const row = spy.get(); assert.equal(row.status, "sent", row.f); return api.request("GET", `/orders/${sale.id}/`); };
  const papers = [];
  const kitchen = new KitchenService({ send: async (_p, t) => { papers.push(t); }, queues: () => [], operator: () => "Teste", onError: () => {} });
  let rest;
  await step("cobra parte da comanda; o resto continua nela", async () => {
    const d = await C.commandItems(ctx, card.id);
    rest = d.items.length - 1;
    let x = addItem(newSale(randomUUID()), line(d.command, d.items[0]), randomUUID());
    x = addItem(x, { productId: P["BP-SUCO"].id, code: "BP-SUCO", description: "Suco", unit: "UN", unitCents: P["BP-SUCO"].unitCents }, randomUUID()); // avulso junto
    const o = await sell(addPayment(x, "cash", totals(x).total, randomUUID()));
    assert.deepEqual([o.payment_status, o.items.length, Number(o.total)], ["paid", 2, totals(x).total / 100]);
    assert.equal((await C.commandItems(ctx, card.id)).items.length, rest);
  });
  await step("comanda cobrada em outro caixa é recusada antes de receber", async () => {
    const d = await C.commandItems(ctx, card.id);
    const mount = () => d.items.reduce((acc, i) => addItem(acc, line(d.command, i), randomUUID()), newSale(randomUUID()));
    const first = mount(), late = mount();
    const o = await sell(addPayment(first, "cash", totals(first).total, randomUUID()));
    assert.equal(Number(o.total), totals(first).total / 100);
    await assert.rejects(C.verifyCommands(ctx, addPayment(late, "cash", totals(late).total, randomUUID())));
    assert.equal((await C.commandItems(ctx, card.id)).items.length, 0);
  });
  await step("entrega: cliente novo com endereço, pedido com endereço no StarChef", async () => {
    const phone = `2199${Math.floor(1e6 + Math.random() * 9e6)}`;
    const c = await C.createCustomer(ctx, { name: "Cliente Teste", phone, street: "Rua A", number: "10", district: "Centro", city: "Rio de Janeiro", state: "rj" });
    const found = c.addresses.length ? c : (await C.searchCustomers(ctx, phone))[0];
    assert.equal(found.addresses.length, 1, JSON.stringify(found));
    let x = addItem(newSale(randomUUID()), { productId: P["BP-REFRI"].id, code: "R", description: "Refri", unit: "UN", unitCents: P["BP-REFRI"].unitCents }, randomUUID());
    x = setService(x, { kind: "delivery", customerId: found.id, customerName: found.name, addressId: found.addresses[0].id, addressText: found.addresses[0].text });
    const o = await sell(addPayment(x, "cash", totals(x).total, randomUUID()));
    assert.deepEqual([o.order_type, o.customer, o.delivery_address, o.payment_status], ["delivery", found.id, found.addresses[0].id, "paid"]);
  });
  await step("sem rede: lança e manda à cozinha aqui; na volta chega ao StarChef uma vez, mesmo com resposta perdida", async () => {
    await C.refreshCommands(ctx);
    let mode = "off";
    const api2 = { request: async (m, p, b, k) => { if (mode === "off") throw new OfflineError("x"); const r = await api.request(m, p, b, k); if (mode === "lose") throw new OfflineError("perdida"); return r; } };
    const c2 = { ...ctx, api: api2 };
    const found = await C.findCommand(c2, String(number));
    assert.equal(found.offline, true);
    assert.equal((await C.launch(c2, found.id, { productId: P["BP-AGUA"].id, qtyMilli: 2000, options: null })).offline, true);
    mode = "lose"; // o servidor grava, mas a resposta não chega
    assert.equal((await C.launch(c2, found.id, { productId: P["BP-KILO"].id, qtyMilli: 300, options: null })).offline, true);
    await C.sendToKitchen(c2, found.id, () => true);
    await push();
    const left = h.raw.prepare("SELECT event_type t, status s, failure_reason f FROM sync_outbox WHERE event_type LIKE 'command.%' AND status<>'sent'").all();
    assert.deepEqual(left, []);
    const d = await C.commandItems(ctx, card.id);
    assert.deepEqual(d.items.map((i) => [i.qtyMilli, i.sent]).sort(), [[2000, true], [300, true]].sort());
    const x = d.items.reduce((acc, i) => addItem(acc, line(d.command, i), randomUUID()), newSale(randomUUID()));
    await sell(addPayment(x, "cash", totals(x).total, randomUUID()));
  });
  await step("taxa de serviço do cadastro: o StarChef confere o total e grava a taxa; retirada, não cobra", async () => {
    assert.equal(loadReference(h).feeBp, 1000);
    for (const on of [true, false]) {
      await C.launch(ctx, card.id, { productId: P["BP-KILO"].id, qtyMilli: 450, options: null });
      const d = await C.commandItems(ctx, card.id);
      let x = setFee(d.items.reduce((acc, i) => addItem(acc, line(d.command, i), randomUUID()), newSale(randomUUID())), { bp: 1000, on });
      const t = totals(x);
      assert.equal(t.fee, on ? 315 : 0);
      const o = await sell(addPayment(x, "cash", t.total, randomUUID()));
      assert.deepEqual([o.service_fee, o.total, o.payment_status], on ? ["3.15", "34.61", "paid"] : ["0.00", "31.46", "paid"]);
    }
  });
  const prod = P["BP-REFRI"].id;
  const sector = await api.request("POST", "/tables/sectors/", { restaurant: ctx.restaurantId, name: `Cozinha teste ${number}` });
  const device = await api.request("POST", "/printers/", { restaurant: ctx.restaurantId, name: `Impressora teste ${number}`, sector: sector.id, driver_type: "escpos", connection_type: "network", host: "10.0.0.9", port: 9100, auto_print: true });
  try {
    await api.request("PATCH", `/menu/products/${prod}/`, { sector: sector.id });
    await s.refreshCatalog();
    saveKitchen(h, { sales: true, agent: true });
    const jobsOf = async (status) => (await api.request("GET", `/print-jobs/?restaurant=${ctx.restaurantId}&printer=${device.id}&status__in=${status}&page_size=100`)).results;
    const run = () => kitchen.run(h, api, ctx.restaurantId);
    await step("venda de balcão: cupom sai aqui e o StarChef já sabe que saiu", async () => {
      const x = addItem(newSale(randomUUID()), { productId: prod, code: "R", description: "Refri", unit: "UN", unitCents: P["BP-REFRI"].unitCents }, randomUUID());
      const o = await sell(addPayment(x, "cash", totals(x).total, randomUUID()));
      await run(); await run();
      assert.equal(papers.length, 1);
      assert.match(papers[0], /VENDA[^]*1x Refri/);
      assert.notEqual(o.items[0].status, "pending", "foi para a produção");
      const all = await jobsOf("scheduled,pending,rendered,claimed,printed");
      assert.deepEqual(all.map((j) => j.status), ["printed"], "nada sobrou para outro terminal repetir");
    });
    await step("rodada da comanda: este terminal reserva, imprime uma vez e confirma", async () => {
      await C.launch(ctx, card.id, { productId: prod, qtyMilli: 1000, options: null });
      await C.sendToKitchen(ctx, card.id, () => false); await push(); // sem impressora neste teste: o StarChef imprime
      for (let i = 0; i < 30 && papers.length < 2; i++) { await run(); if (papers.length < 2) await new Promise((r) => setTimeout(r, 1000)); }
      await run();
      assert.equal(papers.length, 2, JSON.stringify((await jobsOf("scheduled,pending,rendered,claimed,printed")).map((j) => [j.status, j.available_at])));
      assert.match(papers[1], /COMANDA/);
      assert.deepEqual(await jobsOf("scheduled,pending,rendered,claimed"), []);
      const d = await C.commandItems(ctx, card.id), x = d.items.reduce((acc, i) => addItem(acc, line(d.command, i), randomUUID()), newSale(randomUUID()));
      await sell(addPayment(x, "cash", totals(x).total, randomUUID()));
      await run();
      assert.equal(papers.length, 2, "cobrar a comanda não imprime de novo");
    });
  } finally {
    await api.request("PATCH", `/menu/products/${prod}/`, { sector: null });
    await api.request("DELETE", `/printers/${device.id}/`);
    await api.request("DELETE", `/tables/sectors/${sector.id}/`);
  }
  const total = h.raw.prepare("SELECT coalesce(sum(total_cents),0) t FROM sales").get().t + 10000;
  const closed = await api.request("POST", `/cash-register/${cash.r}/close/`, { actual_amount: (total / 100).toFixed(2) });
  if (closed.status !== "closed") await api.request("POST", `/cash-register/${cash.r}/approve/`, { reason: "fim" });
  await api.request("DELETE", `/commands/${card.id}/`);
  console.log(`\n${n} passos de comanda real ok`);
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  s.closeStore();
}
