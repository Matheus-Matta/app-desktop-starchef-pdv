import assert from "node:assert/strict";
import { test } from "node:test";

import { OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { syncCatalog } from "../src/main/backend/catalog.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import * as C from "../src/main/services/commands.ts";
import { openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const ID = "dddddddd-0000-4000-8000-000000000007", T = "eeeeeeee-0000-4000-8000-000000000001", K = "cccccccc-0000-4000-8000-000000000001";
const PRODUCT = "INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','1','','Cola','cola','UN',650,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')";

/** StarChef de mentira: comanda 7 com um item, uma mesa e dois clientes. `offline` derruba tudo. */
function rig() {
  const h = open(":memory:"), b = { offline: false, posts: [] as string[] };
  h.raw.prepare(PRODUCT).run();
  saveReference(h, { stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] });
  const item = { id: "srv-1", product: "p", product_name: "Cola", quantity: "1.000", unit_price: "6.50", total_price: "6.50", status: "pending" };
  const api = { request: async (m: string, path: string) => {
    if (b.offline) throw new OfflineError("x");
    if (m !== "GET") { b.posts.push(path); return path.includes("submit") ? { order: { sequence: 1, total: "13.00", payment_status: "paid" } } : {}; }
    if (path.startsWith("/commands/?")) return { results: [{ id: ID, number: 7, code: "700", status: "occupied", pending_items: 1, pending_total: "6.50", current_table: T, current_table_number: "3" }], next: null };
    if (path.startsWith(`/commands/${ID}/items/`)) return { command: { id: ID, number: 7, code: "700", status: "occupied", pending_items: 1, pending_total: "6.50" }, items: [item] };
    if (path.startsWith("/tables/")) return { results: [{ id: T, number: "3", sector_name: "Salão", status: "occupied", active_commands: [{ id: ID, number: 7, code: "700", status: "occupied" }] }] };
    if (path.startsWith(`/customers/${K}/`)) return { id: K, name: "Ana Souza", phone: "(21) 99999-0000", addresses: [{ id: "a1", street: "Rua A", number: "10", city: "Rio", state: "RJ", is_default: true }] };
    if (path.startsWith("/customers/?")) return { results: [{ id: K, name: "Ana Souza", phone: "(21) 99999-0000", addresses: [{ id: "a1", street: "Rua A", number: "10", city: "Rio", state: "RJ", is_default: true }] }, { id: "x2", name: "Bruno", phone: "2133334444", addresses: [] }], next: null, count: 2 };
    return { results: [] };
  } } as unknown as ApiClient;
  const c = { h, api, operatorId: "u", restaurantId: "R" };
  return { h, b, c };
}

test("offline: mesas e clientes vêm da cópia guardada; cliente com endereço serve para entrega", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  await C.listTables(r.c);
  await C.refreshCustomers(r.c);
  r.b.offline = true;
  const tables = await C.listTables(r.c);
  assert.deepEqual(tables.map((t) => [t.number, t.status, t.commands.map((x) => [x.number, x.offline])]), [["3", "occupied", [["7", true]]]]);
  const all = await C.listCustomers(r.c, { text: "", page: 1 });
  assert.deepEqual([all.total, all.offline, all.items.map((x) => x.name)], [2, true, ["Ana Souza", "Bruno"]]);
  assert.deepEqual((await C.listCustomers(r.c, { text: "ana", page: 1 })).items.map((x) => x.id), [K]);
  assert.deepEqual((await C.searchCustomers(r.c, "99999")).map((x) => x.id), [K]); // pelo telefone
  const ana = await C.getCustomer(r.c, K);
  assert.deepEqual([ana.name, ana.addresses[0]?.text, ana.addresses[0]?.isDefault], ["Ana Souza", "Rua A, 10 - Rio/RJ", true]);
  await assert.rejects(C.createCustomer(r.c, { name: "Novo", phone: "21999990000" }), /Sem conexão/);
});

test("offline: sem cópia, mesas e clientes dizem que precisam do StarChef", async () => {
  const r = rig();
  r.b.offline = true;
  await assert.rejects(C.listTables(r.c), /Sem conexão/);
  await assert.rejects(C.listCustomers(r.c, { text: "", page: 1 }), /Sem conexão/);
});

test("offline: cobra a comanda pela última cópia, não cobra o mesmo item duas vezes e a venda espera o lançado sem rede", async () => {
  const r = rig();
  openCash(r.h, { openingCents: 0, operatorId: "u" });
  await C.refreshCommands(r.c);
  await C.commandItems(r.c, ID);
  r.b.offline = true;
  const items = (await C.commandItems(r.c, ID)).items;
  assert.deepEqual(items.map((i) => [i.id, i.chargeable]), [["srv-1", true]]);
  // lançado sem rede: também cobrável
  await C.launch(r.c, ID, { productId: "p", qtyMilli: 1000, options: null });
  const both = (await C.commandItems(r.c, ID)).items;
  assert.deepEqual(both.map((i) => [i.waiting === true, i.chargeable]), [[false, true], [true, true]]);
  let sale = newSale("v1");
  for (const [n, i] of both.entries()) sale = addItem(sale, { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, command: { id: ID, itemId: i.id, label: "7" } }, `l${n}`);
  sale = addPayment(sale, "cash", 1300, "p1");
  await C.verifyCommands(r.c, sale); // sem rede: passa
  completeSale(r.h, sale, "u");
  assert.equal((await C.commandItems(r.c, ID)).items.length, 0, "o que foi cobrado aqui sai da comanda");
  const again = addPayment(addItem(newSale("v2"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, command: { id: ID, itemId: "srv-1", label: "7" } }, "z"), "cash", 650, "p2");
  await assert.rejects(C.verifyCommands(r.c, again), /já foi cobrado neste terminal/);
  // volta a rede: o lançamento vai antes da venda
  r.b.offline = false;
  r.h.raw.prepare("UPDATE sync_outbox SET status='blocked' WHERE event_type='cash.opened'").run(); // a abertura não interessa aqui
  r.h.raw.prepare("UPDATE cash_sessions SET remote_id='rc1'").run();
  const sync = new CommercialSync({ current: () => r.c, onChange: () => {} });
  const order = () => (r.h.raw.prepare("SELECT event_type t, status s, failure_reason w FROM sync_outbox WHERE event_type IN ('command.items','sale.completed') ORDER BY seq").all() as { t: string; s: string; w: string | null }[]).map((x) => `${x.t}:${x.s}`);
  r.h.raw.prepare("UPDATE sync_outbox SET next_attempt_at='2999-01-01' WHERE event_type='command.items'").run(); // o lançamento ainda não pôde ir
  await sync.run();
  assert.deepEqual(order(), ["command.items:pending", "sale.completed:pending"]);
  assert.match(String((r.h.raw.prepare("SELECT failure_reason w FROM sync_outbox WHERE event_type='sale.completed'").get() as { w: string }).w), /espera 1 lançamento/);
  r.h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run();
  await sync.run();

  assert.deepEqual(order(), ["command.items:sent", "sale.completed:sent"]);
  assert.deepEqual(r.b.posts, [`/commands/${ID}/items/`, "/orders/submit/"]);
});

test("catálogo: só produto desta loja, mesmo se o servidor ignorar o filtro", async () => {
  const h = open(":memory:");
  const p = (id: string, over: Record<string, unknown>) => ({ id, name: id, current_price: "1.00", is_active: true, ...over });
  const api = { request: async () => ({ count: 4, next: null, results: [p("daqui", { restaurants: ["R"] }), p("outra", { restaurants: ["R2"] }), p("dono-daqui", { restaurants: [], restaurant: "R" }), p("dono-outra", { restaurants: [], restaurant: "R2" })] }) } as unknown as ApiClient;
  await syncCatalog(api, h, "R");
  assert.deepEqual((h.raw.prepare("SELECT id FROM products ORDER BY id").all() as { id: string }[]).map((x) => x.id), ["daqui", "dono-daqui"]);
});
