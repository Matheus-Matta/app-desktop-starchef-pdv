import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { loadReference, saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { enqueue, type Q } from "../src/main/services/common.ts";
import { openCash } from "../src/main/services/cash.ts";
import { local } from "../src/main/services/commands.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { KitchenService } from "../src/main/services/kitchen.ts";
import * as T from "../src/main/services/tableOrders.ts";
import { saleBody } from "../src/main/sync/body.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addPayment, cancelItem, setQuantity, totals } from "../src/shared/sale.ts";

const T5 = "aaaaaaaa-0000-4000-8000-000000000005", T6 = "aaaaaaaa-0000-4000-8000-000000000006", T7 = "aaaaaaaa-0000-4000-8000-000000000007";
const O6 = "bbbbbbbb-0000-4000-8000-000000000006", I6 = "cccccccc-0000-4000-8000-000000000006";
const P1 = { id: "p1", name: "Cozinha", connection: "network", driver: "escpos", endpoint: "", host: "10.0.0.5", sectorId: "sec", autoPrint: true, port: 9100, baudRate: 9600, drawerPin: 2 as const, drawerOnMs: 50, drawerOffMs: 500 };

function rig() {
  const h = open(":memory:"), calls: [string, string, Record<string, unknown>][] = [], papers: string[] = [];
  const b = { offline: false, refuse: "", more: [] as Record<string, unknown>[], gone: false };
  saveReference(h, { stations: [], scales: [], methods: [], printers: [P1] });
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','1','','Cola','cola','UN',650,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}','sec','Cozinha')").run();
  const api = { request: async (m: string, path: string, body: Record<string, unknown>) => {
    if (b.offline) throw new OfflineError("x");
    if (m === "GET" && path.startsWith("/tables/?")) return { results: [
      { id: T5, number: "5", sector_name: "Salão", status: "free", capacity: 4, active_commands: [], current_order: null },
      { id: T6, number: "6", sector_name: "Salão", status: "occupied", capacity: 2, active_commands: [], current_order: { id: O6, guests: 2, total: "13.00" } },
      { id: T7, number: "7", sector_name: "Varanda", status: "occupied", capacity: 6, active_commands: [{ id: "dddddddd-0000-4000-8000-000000000009", number: 9, status: "occupied" }], current_order: null },
    ] };
    if (m === "GET" && path === `/orders/${O6}/`) {
      if (b.gone) throw new ApiError(404, "Não encontrado.");
      return { id: O6, status: "open", guests: 2, items: [{ id: I6, product: "p", product_name: "Cola", quantity: "2.000", unit_price: "6.50", total_price: "13.00", status: "queued" }, ...b.more] };
    }
    calls.push([m, path, body]);
    if (b.refuse) throw new ApiError(409, b.refuse);
    return { order: { id: body?.id, status: "open" } };
  } } as unknown as ApiClient;
  const c = { h, api, operatorId: "u", restaurantId: "R" };
  const k = new KitchenService({ send: async (_p, t) => { papers.push(t); }, queues: () => [], operator: () => "Ana", onError: () => {} });
  const print: T.TablePrint = (x, sale, label, only) => k.sendTable(x, sale, label, only);
  const sync = new CommercialSync({ current: () => c, onChange: () => {} });
  const push = async () => { h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run(); await sync.run(); await sync.run(); };
  const outbox = () => (h.raw.prepare("SELECT event_type t, status s FROM sync_outbox ORDER BY seq").all() as { t: string; s: string }[]).map((r) => `${r.t}:${r.s}`);
  return { h, b, c, k, print, calls, papers, push, outbox };
}
const cola = { productId: "p", qtyMilli: 1000, options: null };

test("mesa livre sem rede: lança, pessoas, observação e cozinha impressa aqui; na volta o StarChef recebe na ordem, sem estado velho", async () => {
  const r = rig();
  await T.tablesMap(r.c); // guarda as mesas
  r.b.offline = true;
  const v0 = await T.openTable(r.c, T5);
  assert.deepEqual([v0.saved, v0.guests, v0.table.capacity, v0.sale.items.length], [false, 0, 4, 0], "abrir não ocupa: só o primeiro item ou as pessoas");
  assert.equal(r.outbox().length, 0);
  await T.launchTable(r.c, T5, cola);
  const v1 = await T.launchTable(r.c, T5, cola);
  assert.deepEqual(v1.sale.items.map((i) => i.qtyMilli), [2000], "mesmo produto soma enquanto não foi à cozinha");
  await T.setGuests(r.c, T5, 3);
  const v2 = await T.noteTable(r.c, T5, v1.sale.items[0]!.id, "sem gelo");
  assert.equal(v2.sale.items[0]!.options?.note, "sem gelo");
  assert.deepEqual(r.outbox(), ["table.order:pending"], "a abertura velha (0 pessoas) foi substituída pela de 3");
  const map = (await T.tablesMap(r.c)).find((t) => t.id === T5)!;
  assert.deepEqual([map.status, map.order?.guests, map.order?.totalCents, map.order?.here], ["occupied", 3, 1300, true], "o mapa mostra o daqui, mesmo sem rede");
  const sent = await T.tableKitchen(r.c, T5, r.print);
  assert.equal(sent.printed, true);
  await r.k.run(r.h, r.c.api, "R");
  assert.match(r.papers[0]!, /MESA 5[^]*MESA[^]*3 pessoas[^]*2x Cola[^]*OBS: sem gelo/);
  await assert.rejects(T.tableKitchen(r.c, T5, r.print), /Não há itens novos/);
  await assert.rejects(T.noteTable(r.c, T5, v1.sale.items[0]!.id, "x"), /já foi para a cozinha/);
  const v3 = await T.launchTable(r.c, T5, cola);
  assert.deepEqual(v3.sale.items.map((i) => i.qtyMilli), [2000, 1000], "o que já foi à cozinha não recebe mais quantidade: linha nova");
  assert.throws(() => setQuantity(v3.sale, v3.sale.items[0]!.id, 1000), /já foi para a cozinha/);

  r.b.offline = false;
  await r.push();
  const submits = r.calls.filter(([, p]) => p === "/orders/submit/").map(([, , body]) => body);
  assert.deepEqual(submits.map((s) => [s.order_type, s.table, s.guests, (s.items as unknown[]).length, !!s.kitchen]), [["table", T5, 3, 1, true]], "a rodada substituiu a abertura que nem tinha saído: um envio, já com os itens");
  assert.equal((submits[0]!.kitchen as { offline_printed: boolean }).offline_printed, true, "impresso aqui: o StarChef não imprime de novo");
  assert.ok(r.outbox().every((s) => s.endsWith(":sent")));
});

test("cancelar sempre com motivo: antes da cozinha é só daqui; depois vai ao StarChef com motivo e sai o cupom de cancelamento", async () => {
  const r = rig();
  await T.launchTable(r.c, T5, cola);
  const v = await T.tableKitchen(r.c, T5, r.print);
  const fresh = await T.launchTable(r.c, T5, { ...cola, qtyMilli: 2000 });
  await assert.rejects(T.voidTableItem(r.c, T5, fresh.sale.items[1]!.id, { reason: "", cashPassword: "" }, r.print), /motivo/, "sempre com motivo, mesmo antes da cozinha");
  const gone = await T.voidTableItem(r.c, T5, fresh.sale.items[1]!.id, { reason: "lançado errado", cashPassword: "" }, r.print);
  assert.deepEqual([gone.sale.items[1]!.cancelled, gone.sale.items[1]!.cancelReason], [true, "lançado errado"], "nunca saiu daqui: cancelado só aqui, com o motivo");
  assert.ok(!r.calls.some(([m]) => m === "DELETE"), "nada ao StarChef");
  await r.push();
  r.calls.length = 0;
  await assert.rejects(T.voidTableItem(r.c, T5, v.view.sale.items[0]!.id, { reason: "x", cashPassword: "" }, r.print), /motivo/);
  const after = await T.voidTableItem(r.c, T5, v.view.sale.items[0]!.id, { reason: "cliente desistiu", cashPassword: "" }, r.print);
  assert.deepEqual(r.calls.map(([m, p, body]) => [m, p, body.reason, body.offline_printed, body.checkout]), [["DELETE", `/orders/${v.view.sale.id}/items/${v.view.sale.items[0]!.id}/void/`, "cliente desistiu", true, true]]);
  assert.equal(after.sale.items[0]!.cancelled, true);
  await r.k.run(r.h, r.c.api, "R");
  assert.match(r.papers.at(-1)!, /CANCELAMENTO[^]*1x Cola/);
  // sem rede: vai pela fila, depois do que estiver na frente
  const w = await T.launchTable(r.c, T5, cola);
  await T.tableKitchen(r.c, T5, r.print);
  r.b.offline = true;
  await T.voidTableItem(r.c, T5, w.sale.items.at(-1)!.id, { reason: "errado", cashPassword: "" }, r.print);
  assert.deepEqual(r.outbox().slice(-2), ["table.order:pending", "table.void:pending"]);
  r.b.offline = false;
  await r.push();
  assert.deepEqual(r.calls.slice(-2).map(([m, p]) => [m, p.split("/").at(-2)]), [["POST", "submit"], ["DELETE", "void"]]);
  assert.equal(r.calls.at(-1)![2].checkout, true, "pela fila também: o caixa tira sem senha (o StarChef confere o caixa aberto)");
  // com rede, mas a abertura do caixa ainda na fila: lá o caixa não está aberto, então vai pela fila (depois dela)
  const z = await T.launchTable(r.c, T5, cola);
  await T.tableKitchen(r.c, T5, r.print);
  await r.push();
  enqueue(r.h.db as unknown as Q, { eventType: "cash.opened", entityType: "cash_session", entityId: "s1", operatorId: "u", payload: {} });
  r.calls.length = 0;
  await T.voidTableItem(r.c, T5, z.sale.items.at(-1)!.id, { reason: "errado", cashPassword: "" }, r.print);
  assert.ok(!r.calls.some(([m]) => m === "DELETE"), "não pede direto: seria recusado");
  assert.equal(r.outbox().at(-1), "table.void:pending");
});

test("cobrar: a conta vai ao PDV, volta se desistir; a venda vai pelo mesmo UUID e fecha a mesa", async () => {
  const r = rig();
  await T.launchTable(r.c, T5, cola);
  await T.setGuests(r.c, T5, 2);
  const { view } = await T.tableKitchen(r.c, T5, r.print);
  const sale = await T.takeTable(r.c, T5);
  assert.deepEqual([sale.id, sale.table], [view.sale.id, { id: T5, number: "5", guests: 2 }]);
  assert.equal((await T.openTable(r.c, T5)).charging, true);
  await assert.rejects(T.launchTable(r.c, T5, cola), /está no pagamento/);
  T.giveBackTable(r.c, sale, r.print);
  assert.equal((await T.openTable(r.c, T5)).charging, false, "voltou para a mesa");
  const again = await T.takeTable(r.c, T5);
  const body = saleBody({ id: again.id, document: null, totals: totals(again), items: again.items, payments: [], completedAt: "", table: again.table }, "R", "", loadReference(r.h));
  assert.deepEqual([body.order_type, body.table, body.guests, body.id], ["table", T5, 2, view.sale.id]);
  // cancelado no pagamento depois de ir à cozinha: cancela lá antes da venda chegar
  const paid = cancelItem(again, again.items[0]!.id, "devolvido");
  r.h.db.transaction((tx) => T.settleTableSale(r.h, tx as unknown as Q, paid, "u"));
  assert.deepEqual(r.outbox().at(-1), "table.void:pending");
  assert.equal((await T.tablesMap(r.c)).find((t) => t.id === T5)!.order, null, "concluída: a mesa sai deste terminal");
});

test("mesa aberta em outro terminal: entra com o que já está lá; com comanda: abre pela comanda; liberar a aberta por engano", async () => {
  const r = rig();
  const map = await T.tablesMap(r.c);
  assert.deepEqual(map.map((t) => [t.number, t.capacity, t.order?.guests ?? null, t.order?.here ?? null]), [["5", 4, null, null], ["6", 2, 2, false], ["7", 6, null, null]]);
  const v = await T.openTable(r.c, T6);
  assert.deepEqual([v.sale.id, v.guests, v.sale.items.map((i) => [i.id, i.qtyMilli, v.sale.kitchen?.[i.id]])], [O6, 2, [[I6, 2000, 2000]]], "o de lá conta como já na cozinha");
  await assert.rejects(T.openTable(r.c, T7), /comanda/);
  // aberta por engano: nada saiu ainda, some da fila e o StarChef nem fica sabendo
  await T.setGuests(r.c, T5, 2);
  await T.releaseTable(r.c, T5);
  assert.deepEqual(r.outbox(), []);
  // já tinha chegado: descarta o pedido vazio lá
  await T.setGuests(r.c, T5, 1);
  await r.push();
  await T.releaseTable(r.c, T5);
  await r.push();
  assert.equal(r.calls.at(-1)![1].endsWith("/cancel/"), true);
});

test("mesa ocupada por outro caixa quando a abertura chega: recusa visível na F9, não trava o resto", async () => {
  const r = rig();
  await T.setGuests(r.c, T5, 2);
  r.b.refuse = "A mesa 5 já está em uso: A mesa já possui um pedido aberto. Atualize as mesas.";
  await r.push();
  const row = r.h.raw.prepare("SELECT status s, failure_reason f FROM sync_outbox").get() as { s: string; f: string };
  assert.deepEqual([row.s, /já está em uso/.test(row.f)], ["blocked", true]);
});

test("cópia das mesas: traz também o pedido aberto AQUI (o garçom lança nele pelo app); pedido que fechou no meio não derruba a cópia", async () => {
  const r = rig();
  await T.refreshTableOrders(r.c);
  const L = { ...r.c, api: { request: () => Promise.reject(new OfflineError("local")) } as unknown as ApiClient };
  const v = await T.openTable(L, T6);
  assert.deepEqual(v.sale.items.map((i) => i.id), [I6], "adotou o pedido da mesa 6 pela cópia");
  // O garçom lançou mais uma Cola no mesmo pedido; o próximo Sincronizar (ou o aviso ao vivo) baixa de novo.
  r.b.more.push({ id: "cccccccc-0000-4000-8000-000000000007", product: "p", product_name: "Cola", quantity: "1.000", unit_price: "6.50", total_price: "6.50", status: "queued" });
  await T.refreshTableOrders(r.c);
  const again = await T.openTable(L, T6);
  assert.deepEqual(again.sale.items.map((i) => i.id), [I6, "cccccccc-0000-4000-8000-000000000007"], "o item do garçom entra na conta daqui");
  r.b.gone = true;
  await T.refreshTableOrders(r.c); // 404 de um pedido: os outros seguem, sem erro
});

test("mesa aberta em outro terminal e cobrada aqui: fica livre já, mesmo com a cópia velha ou a venda ainda na fila; o próximo cliente abre pedido novo", async () => {
  const r = rig(), c = local(r.c);
  await T.refreshTableOrders(r.c); // a cópia traz a mesa 6 com o pedido O6
  openCash(r.h, { openingCents: 0, stationId: "x", operatorId: "u" });
  assert.equal((await T.openTable(c, T6)).sale.id, O6);
  completeSale(r.h, addPayment(await T.takeTable(c, T6), "cash", 1300, "pg"), "u");
  const six = async (x: typeof c) => { const t = (await T.tablesMap(x)).find((y) => y.id === T6)!; return [t.status, t.order]; };
  assert.deepEqual(await six(c), ["free", null], "pela cópia");
  assert.deepEqual(await six(r.c), ["free", null], "o StarChef ainda a mostra aberta (a venda está na fila)");
  const next = await T.openTable(c, T6);
  assert.notEqual(next.sale.id, O6, "pedido novo, não a conta já paga");
  assert.deepEqual([next.saved, next.sale.items.length], [false, 0]);
});

test("dia sem internet, mesa usada por dois clientes: o pedido do segundo espera a venda do primeiro liberar a mesa no StarChef", async () => {
  const h = open(":memory:"), log: string[] = [], server = { cash: false, table: null as string | null };
  saveReference(h, { stations: [], scales: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }], printers: [P1] } as never);
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','1','','Cola','cola','UN',650,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}','sec','Cozinha')").run();
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('tables.cache',?,'t')").run(JSON.stringify([{ id: T5, number: "5", sector: "Salão", status: "free", capacity: 4, commands: [], order: null }]));
  const api = { request: async (m: string, path: string, body: Record<string, unknown>) => {
    if (path.startsWith("/cash-register") || path.startsWith("/cash")) {
      await new Promise((r) => setTimeout(r, 30)); // a outra pista demora mais que a venda
      if (m === "POST") server.cash = true;
      return { id: "cx", status: "open", results: [] };
    }
    if (path === "/orders/submit/") {
      const paid = (body.payments as unknown[]).length > 0;
      if (server.table && server.table !== body.id) { log.push("409"); throw new ApiError(409, "A mesa já tem um pedido aberto."); }
      server.table = paid ? null : String(body.id);
      log.push(paid ? "venda" : "pedido");
      return { order: { id: body.id, status: paid ? "paid" : "open", payment_status: paid ? "paid" : "pending", total: "6.50", order_number: "1" } };
    }
    return {};
  } } as unknown as ApiClient;
  const c = { h, api, operatorId: "u", restaurantId: "R" }, off = local(c);
  openCash(h, { openingCents: 0, stationId: "st", operatorId: "u" });
  const print: T.TablePrint = () => 1;
  await T.launchTable(off, T5, cola);
  await T.tableKitchen(off, T5, print);
  const first = await T.takeTable(off, T5);
  completeSale(h, addPayment(first, "cash", 650, "pg1"), "u");
  await T.launchTable(off, T5, cola);
  await T.tableKitchen(off, T5, print);
  const sync = new CommercialSync({ current: () => c, onChange: () => {} });
  for (let i = 0; i < 4; i++) { h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run(); await sync.run(); }
  const rows = h.raw.prepare("SELECT event_type t, status s, failure_reason f FROM sync_outbox ORDER BY seq").all() as { t: string; s: string; f: string | null }[];
  assert.ok(!log.includes("409"), `${log.join(", ")} | ${JSON.stringify(rows)}`);
  assert.ok(rows.every((x) => x.s === "sent"), JSON.stringify(rows));
  assert.equal(log.indexOf("venda") > 0 && log.lastIndexOf("pedido") > log.indexOf("venda"), true, log.join(", "));
});
