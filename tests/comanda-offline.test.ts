import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import * as C from "../src/main/services/commands.ts";
import { KitchenService } from "../src/main/services/kitchen.ts";
import { openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const ID = "dddddddd-0000-4000-8000-000000000007", P1 = { id: "p1", name: "Cozinha", connection: "network", driver: "escpos", endpoint: "", host: "10.0.0.5", sectorId: "sec", autoPrint: true, port: 9100, baudRate: 9600, drawerPin: 2 as const, drawerOnMs: 50, drawerOffMs: 500 };
function rig(printers = [P1]) {
  const h = open(":memory:"), calls: [string, Record<string, unknown>][] = [], papers: string[] = [];
  const b = { offline: false, lose: false, refuse: "", broken: false, server: [] as Record<string, unknown>[] };
  saveReference(h, { stations: [], scales: [], methods: [], printers });
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','1','','Cola','cola','UN',650,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}','sec','Cozinha')").run();
  const api = { request: async (m: string, path: string, body: Record<string, unknown>) => {
    if (b.offline) throw new OfflineError("x");
    if (m === "GET" && path.startsWith("/commands/?")) return { results: [{ id: ID, number: 7, code: "700", status: "free" }], next: null };
    if (m === "GET") return { command: { id: ID, number: 7 }, items: b.server };
    calls.push([path.replace(ID, "ID"), body]);
    if (b.refuse && path.endsWith("/items/")) throw new ApiError(400, b.refuse);
    if (b.broken && path.endsWith("/items/")) throw new OfflineError("erro no servidor", 500);
    if (path.endsWith("/note/")) {
      const it = b.server.find((i) => path.includes(String(i.id)));
      if (!it) throw new ApiError(404, "Item não encontrado nesta comanda.");
      if (it.status !== "pending") throw new ApiError(400, "Este item já foi para a cozinha: a observação não muda mais.");
      it.customer_note = body.customer_note;
      return {};
    }
    if (path.endsWith("/items/")) { if (!b.server.some((i) => i.id === body.id)) b.server.push({ id: body.id, product: body.product, quantity: body.quantity, unit_price: "6.50", total_price: "6.50", status: "pending", customer_note: body.customer_note ?? "" }); }
    else for (const i of b.server) i.status = "queued";
    if (b.lose) throw new OfflineError("resposta perdida");
    return {};
  } } as unknown as ApiClient;
  const c = { h, api, operatorId: "u", restaurantId: "R" };
  const k = new KitchenService({ send: async (_p, t) => { papers.push(t); }, queues: () => [], operator: () => "Ana", onError: () => {} });
  const sync = new CommercialSync({ current: () => c, onChange: () => {} });
  const push = async () => { h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run(); await sync.run(); await sync.run(); };
  const launch = () => C.launch(c, ID, { productId: "p", qtyMilli: 1000, options: { variationIds: [], addonIds: [], note: "sem gelo" } });
  const kitchen = () => C.sendToKitchen(c, ID, (x, o) => k.printCommand(x, o));
  const status = () => (h.raw.prepare("SELECT event_type t, status s FROM sync_outbox ORDER BY seq").all() as { t: string; s: string }[]).map((r) => r.t + ":" + r.s);
  return { h, b, c, k, sync, calls, papers, push, launch, kitchen, status };
}

test("sem rede: acha o cartão guardado, lança, imprime aqui e envia tudo na volta, uma vez", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  r.b.offline = true;
  const found = await C.findCommand(r.c, "700");
  assert.deepEqual([found.id, found.offline], [ID, true]);
  assert.deepEqual(await r.launch(), { offline: true });
  assert.deepEqual((await C.commandItems(r.c, ID)).items.map((i) => [i.waiting, i.chargeable, i.totalCents]), [[true, true, 650]]); // sem rede, cobrável: vai antes da venda
  assert.deepEqual(await r.kitchen(), { offline: true, printed: true });
  await r.k.run(r.h, r.c.api, "R");
  assert.match(r.papers[0]!, /COMANDA 7[^]*SEM CONEXAO[^]*OBS: sem gelo/);
  await assert.rejects(r.kitchen(), /Não há itens pendentes/, "nada novo para mandar");
  await r.push();
  assert.ok(r.status().every((s) => !s.endsWith(":sent")));
  r.b.offline = false;
  await r.push();
  assert.deepEqual(r.status(), ["command.items:sent", "command.kitchen:sent"]);
  assert.deepEqual(r.calls.map(([p]) => p), ["/commands/ID/items/", "/commands/ID/send-to-kitchen/"]);
  assert.equal(r.calls[1]![1].offline_printed, true);
  assert.equal((await C.commandItems(r.c, ID)).items.length, 1, "não aparece duas vezes");
});

test("resposta perdida: o mesmo UUID volta e não duplica; cartão desconhecido não aceita lançamento offline", async () => {
  const r = rig();
  await assert.rejects((async () => { r.b.offline = true; await r.launch(); })(), /Sem conexão/);
  r.b.offline = false;
  await C.refreshCommands(r.c);
  r.b.lose = true;
  assert.deepEqual(await r.launch(), { offline: true });
  r.b.lose = false;
  await r.push();
  assert.equal(r.calls[0]![1].id, r.calls[1]![1].id);
  assert.equal(r.b.server.length, 1);
});

test("pendente de outro garçom: nunca é dado como impresso", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  r.b.offline = true;
  await r.launch();
  await r.kitchen();
  r.b.offline = false;
  r.b.server.push({ id: "do-garcom", status: "pending" });
  await r.push();
  assert.equal(r.calls.at(-1)![1].offline_printed, false);
});

test("impressora fora do alcance: não imprime aqui e o servidor imprime na volta; rodada já feita não repete", async () => {
  for (const printers of [[], [{ ...P1, connection: "windows", endpoint: "USB" }]]) {
    const r = rig(printers);
    await C.refreshCommands(r.c);
    r.b.offline = true;
    await r.launch();
    assert.deepEqual(await r.kitchen(), { offline: true, printed: false });
    r.b.offline = false;
    await r.push();
    assert.equal(r.calls.at(-1)![1].offline_printed, false);
    const n = r.calls.length;
    r.h.raw.prepare("UPDATE sync_outbox SET status='pending' WHERE event_type='command.kitchen'").run();
    await r.push();
    assert.equal(r.calls.length, n);
  }
});

test("lançamento recusado fica bloqueado com motivo e a cozinha espera; cobrar com fila pendente é recusado", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  r.b.offline = true;
  await r.launch();
  await r.kitchen();
  r.b.offline = false;
  r.b.refuse = "Produto indisponível";
  await r.push();
  assert.deepEqual(r.status(), ["command.items:blocked", "command.kitchen:pending"]);
  const sale = addPayment(addItem(newSale("v"), { productId: "p", code: "1", description: "x", unit: "UN", unitCents: 650, command: { id: ID, itemId: "ci", label: "7" } }, "i"), "cash", 650, "pg");
  await assert.rejects(C.verifyCommands(r.c, sale), /lançamentos feitos sem rede/);
  const id = (type: string) => (r.h.raw.prepare("SELECT id FROM sync_outbox WHERE event_type=?").get(type) as { id: string }).id;
  assert.throws(() => r.sync.discard(r.h, id("command.kitchen"), "u"), /recusada pode ser descartada/);
  r.sync.discard(r.h, id("command.items"), "u");
  assert.equal((await C.commandItems(r.c, ID)).items.length, 0);
  await r.push();
  assert.deepEqual(r.status(), ["command.items:sent", "command.kitchen:sent"]);
  assert.ok(!r.calls.some(([p]) => p.endsWith("send-to-kitchen/")), "nada para a cozinha");
});

test("lista de cartões incompleta não substitui a guardada", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  const api = { request: async () => { throw new OfflineError("x"); } } as unknown as ApiClient;
  await assert.rejects(C.refreshCommands({ ...r.c, api }));
  r.b.offline = true;
  assert.equal((await C.findCommand(r.c, "7")).id, ID);
});

test("com internet: a rodada sai aqui por setor e o StarChef recebe já impressa (não manda outro cupom)", async () => {
  const r = rig();
  await r.launch();
  assert.deepEqual(await r.kitchen(), { offline: false, printed: true });
  await r.k.run(r.h, r.c.api, "R");
  assert.equal(r.papers.length, 1);
  assert.match(r.papers[0]!, /COZINHA[\s\S]*COMANDA 7[\s\S]*COMANDA[\s\S]*1x/);
  const [path, body] = r.calls.at(-1)!;
  assert.equal(path, "/commands/ID/send-to-kitchen/");
  assert.equal(body.offline_printed, true);
  await assert.rejects(r.kitchen(), /Não há itens pendentes/);
  const none = rig([]);
  await none.launch();
  assert.deepEqual(await none.kitchen(), { offline: false, printed: false }, "sem impressora no setor: o StarChef imprime");
  assert.equal(none.calls.at(-1)![1].offline_printed, false);
});

test("com internet, a resposta se perde depois de imprimir: o aviso vai pela fila, sem segundo cupom", async () => {
  const r = rig();
  await r.launch();
  r.b.lose = true;
  assert.deepEqual(await r.kitchen(), { offline: true, printed: true });
  r.b.lose = false;
  await r.push();
  await r.k.run(r.h, r.c.api, "R");
  assert.equal(r.papers.length, 1);
  assert.ok(r.status().every((x) => x.endsWith(":sent")), String(r.status()));
});

test("lançado por um operador, enviado por quem entrar depois; item novo online vai para a cozinha mesmo com fila", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  r.b.offline = true;
  await r.launch();
  await r.kitchen();
  r.b.offline = false;
  r.c.operatorId = "outro";
  r.b.server.push({ id: "novo", status: "pending" });
  assert.deepEqual(await r.kitchen(), { offline: false, printed: false });
  await r.push();
  assert.ok(r.status().every((s) => s.endsWith(":sent")), String(r.status()));
});

test("observação depois do lançamento: com rede vai na hora; item já na cozinha não muda", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  await C.launch(r.c, ID, { productId: "p", qtyMilli: 1000, options: null });
  const item = String(r.b.server[0]!.id);
  assert.equal(r.calls[0]![1].customer_note, undefined, "lançou sem observação");
  assert.deepEqual(await C.editNote(r.c, ID, item, "  sem cebola "), { offline: false });
  assert.equal(r.b.server[0]!.customer_note, "sem cebola");
  assert.equal((await C.commandItems(r.c, ID)).items[0]!.note, "sem cebola");
  await r.kitchen();
  await assert.rejects(C.editNote(r.c, ID, item, "com gelo"), /já foi para a cozinha/);
});

test("sem rede: observação de item do StarChef vai pela fila, o cupom daqui já sai com ela, e o envio à cozinha também funciona", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  await C.launch(r.c, ID, { productId: "p", qtyMilli: 1000, options: null });
  const item = String(r.b.server[0]!.id);
  await C.commandItems(r.c, ID); // guarda a comanda como está
  r.b.offline = true;
  assert.deepEqual(await C.editNote(r.c, ID, item, "bem passado"), { offline: true });
  assert.equal((await C.commandItems(r.c, ID)).items[0]!.note, "bem passado");
  assert.deepEqual(await r.kitchen(), { offline: true, printed: true });
  await r.k.run(r.h, r.c.api, "R");
  assert.match(r.papers[0]!, /COMANDA 7[^]*OBS: bem passado/);
  assert.equal((await C.commandItems(r.c, ID)).items[0]!.sent, true, "aparece como enviado");
  await assert.rejects(r.kitchen(), /Não há itens pendentes/);
  r.b.offline = false;
  await r.push();
  assert.deepEqual(r.status(), ["command.note:sent", "command.kitchen:sent"]);
  assert.equal(r.b.server[0]!.customer_note, "bem passado");
  assert.equal(r.b.server[0]!.status, "queued");
});

test("sem rede: observação de item lançado aqui muda o próprio lançamento da fila", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  r.b.offline = true;
  await C.launch(r.c, ID, { productId: "p", qtyMilli: 1000, options: null });
  const item = (await C.commandItems(r.c, ID)).items[0]!.id;
  assert.deepEqual(await C.editNote(r.c, ID, item, "sem sal"), { offline: true });
  assert.equal((await C.commandItems(r.c, ID)).items[0]!.note, "sem sal");
  r.b.offline = false;
  await r.push();
  assert.deepEqual(r.status(), ["command.items:sent"]);
  assert.equal(r.calls[0]![1].customer_note, "sem sal");
});

test("operação local (o caixa nunca espera a rede): lança, cozinha como COMANDA, cancela item, troca de mesa, e a fila leva tudo em ordem", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  const T1 = "eeeeeeee-0000-4000-8000-000000000001", T2 = "eeeeeeee-0000-4000-8000-000000000002";
  r.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('tables.cache',?, 't')").run(JSON.stringify([{ id: T1, number: "1", sector: "", status: "free", capacity: 4, commands: [], order: null }, { id: T2, number: "2", sector: "", status: "free", capacity: 4, commands: [], order: null }]));
  const L = C.local(r.c);
  const before = r.calls.length;
  await C.launch(L, ID, { productId: "p", qtyMilli: 1000, options: null });
  const second = await C.launch(L, ID, { productId: "p", qtyMilli: 2000, options: null });
  assert.deepEqual(second, { offline: true });
  assert.deepEqual(await C.sendToKitchen(L, ID, (x, o) => r.k.printCommand(x, o)), { offline: true, printed: true });
  await r.k.run(r.h, r.c.api, "R");
  assert.match(r.papers[0]!, /COMANDA 7/);
  assert.doesNotMatch(r.papers[0]!, /SEM CONEXAO/, "não é queda de rede: é o caminho de sempre");
  await C.linkTable(L, ID, T1);
  assert.equal((await C.listTables(L)).find((t) => t.id === T1)!.commands[0]?.id, ID, "o mapa já mostra a comanda na mesa");
  await C.transferTable(L, T1, T2);
  assert.equal((await C.listCommands(L, {}))[0]!.tableId, T2);
  assert.equal(r.calls.length, before, "nada disto perguntou ao StarChef");
  await r.push();
  assert.deepEqual(r.calls.slice(before).map(([p]) => p), ["/commands/ID/items/", "/commands/ID/items/", "/commands/ID/send-to-kitchen/", "/commands/ID/link-table/", `/tables/${T1}/transfer-commands/`]);
  assert.deepEqual(r.calls.at(-1)![1], { to_table_id: T2 });
});

test("cancelar item da comanda pela fila: o que ainda não subiu sai da fila; o que já está lá vai como cancelamento, depois do lançamento", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  const L = C.local(r.c);
  await C.launch(L, ID, { productId: "p", qtyMilli: 1000, options: null });
  const [first] = (await C.commandItems(L, ID)).items;
  await C.voidItem(L, ID, first!.id, { reason: "lançado errado", cashPassword: "" });
  assert.deepEqual(r.status(), [], "nunca chegou ao StarChef: só sai da fila");
  r.b.server.push({ id: "aaaaaaaa-0000-4000-8000-0000000000aa", product: "p", quantity: "1.000", unit_price: "6.50", total_price: "6.50", status: "queued", customer_note: "" });
  await C.commandItems(r.c, ID); // a cópia com o item que está no StarChef
  await C.voidItem(L, ID, "aaaaaaaa-0000-4000-8000-0000000000aa", { reason: "cliente desistiu", cashPassword: "" });
  assert.deepEqual((await C.commandItems(L, ID)).items.map((i) => i.id), [], "a cópia daqui já mostra sem o item");
  await C.commandItems(r.c, ID); // Sincronizar antes de o cancelamento subir: lá o item ainda existe
  assert.deepEqual((await C.commandItems(L, ID)).items.map((i) => i.id), [], "a cópia nova não traz de volta o cancelado aqui");
  await r.push();
  // `checkout`: o caixa tira o item sem senha (o StarChef confere que o caixa dele está aberto lá).
  assert.deepEqual(r.calls.at(-1), ["/commands/ID/items/aaaaaaaa-0000-4000-8000-0000000000aa/void/", { reason: "cliente desistiu", checkout: true }]);
  assert.deepEqual(r.status(), ["command.void:sent"]);
});

test("comanda na mesa pela fila: espera o lançamento que abre a comanda lá; recusada, pode ser descartada", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  const L = C.local(r.c);
  await C.launch(L, ID, { productId: "p", qtyMilli: 1000, options: null });
  await C.linkTable(L, ID, "eeeeeeee-0000-4000-8000-000000000001");
  r.b.broken = true; // o lançamento dá erro lá (500): as outras operações seguem, mas o vínculo espera por ele
  await r.push();
  assert.deepEqual(r.status(), ["command.items:failed", "command.link:pending"]);
  assert.ok(!r.calls.some(([p]) => p.endsWith("/link-table/")), "não vinculou a comanda que ainda não existe lá");
  r.b.broken = false;
  r.h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run();
  await r.push();
  assert.deepEqual(r.status(), ["command.items:sent", "command.link:sent"]);
  // Recusado lá (mesa ocupada por outra conta): não fica "Recusada" para sempre na F9.
  r.h.raw.prepare("UPDATE sync_outbox SET status='blocked' WHERE event_type='command.link'").run();
  const link = (r.h.raw.prepare("SELECT id FROM sync_outbox WHERE event_type='command.link'").get() as { id: string }).id;
  r.sync.discard(r.h, link, "u");
  assert.deepEqual(r.status(), ["command.items:sent", "command.link:sent"]);
});

test("observação: item que ESTE terminal já mandou à cozinha (rodada ainda na fila) não muda mais", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  const L = C.local(r.c);
  await C.launch(L, ID, { productId: "p", qtyMilli: 1000, options: null });
  const [item] = (await C.commandItems(L, ID)).items;
  await C.editNote(L, ID, item!.id, "sem gelo"); // ainda pendente: muda
  await C.sendToKitchen(L, ID, (x, o) => r.k.printCommand(x, o));
  await assert.rejects(C.editNote(L, ID, item!.id, "com gelo"), /já foi para a cozinha/);
  await r.push();
  await assert.rejects(C.editNote(L, ID, item!.id, "com gelo"), /já foi para a cozinha/, "também depois de enviada, antes de a cópia ser baixada de novo");
});

test("descartado na F9 não aparece como feito: lançamento some da comanda, cancelamento devolve o item", async () => {
  const r = rig();
  await C.refreshCommands(r.c);
  const L = C.local(r.c);
  await C.launch(L, ID, { productId: "p", qtyMilli: 1000, options: null });
  r.b.refuse = "Produto inativo.";
  await r.push();
  r.b.refuse = "";
  const id = (type: string) => (r.h.raw.prepare("SELECT id FROM sync_outbox WHERE event_type=?").get(type) as { id: string }).id;
  r.sync.discard(r.h, id("command.items"), "u");
  assert.deepEqual((await C.commandItems(L, ID)).items, [], "o StarChef nunca recebeu: não entra na conta daqui");
  // Item que está lá; o cancelamento foi recusado e descartado: o item volta a aparecer (e a ser cobrado).
  r.b.server.push({ id: "aaaaaaaa-0000-4000-8000-0000000000bb", product: "p", quantity: "1.000", unit_price: "6.50", total_price: "6.50", status: "queued", customer_note: "" });
  await C.commandItems(r.c, ID);
  await C.voidItem(L, ID, "aaaaaaaa-0000-4000-8000-0000000000bb", { reason: "cliente desistiu", cashPassword: "" });
  assert.deepEqual((await C.commandItems(L, ID)).items, []);
  r.h.raw.prepare("UPDATE sync_outbox SET status='blocked', failure_reason='Fora do prazo.' WHERE event_type='command.void'").run();
  r.sync.discard(r.h, id("command.void"), "u");
  await C.commandItems(r.c, ID); // a cópia lá ainda tem o item
  assert.deepEqual((await C.commandItems(L, ID)).items.map((i) => i.id), ["aaaaaaaa-0000-4000-8000-0000000000bb"]);
});

test("cancelamento sem senha espera a abertura do caixa chegar ao StarChef (as pistas andam em paralelo)", async () => {
  const { enqueue } = await import("../src/main/services/common.ts");
  const r = rig();
  r.b.server.push({ id: "aaaaaaaa-0000-4000-8000-0000000000cc", product: "p", quantity: "1.000", unit_price: "6.50", total_price: "6.50", status: "queued", customer_note: "" });
  await C.refreshCommands(r.c);
  await C.commandItems(r.c, ID);
  // Abriu o caixa agora: a abertura ainda está na fila (e não vai nesta passada).
  enqueue(r.h.db as never, { eventType: "cash.opened", entityType: "cash_session", entityId: "s1", operatorId: "u", payload: {} });
  r.h.raw.prepare("UPDATE sync_outbox SET status='failed', next_attempt_at='2999-01-01T00:00:00Z'").run();
  await C.voidItem(C.local(r.c), ID, "aaaaaaaa-0000-4000-8000-0000000000cc", { reason: "cliente desistiu", cashPassword: "" });
  await r.sync.run();
  assert.deepEqual(r.status(), ["cash.opened:failed", "command.void:pending"]);
  assert.ok(!r.calls.some(([p]) => p.endsWith("/void/")), "não pediu sem o caixa aberto lá");
  r.h.raw.prepare("UPDATE sync_outbox SET status='sent' WHERE event_type='cash.opened'").run(); // a abertura chegou
  await r.push();
  assert.deepEqual(r.status(), ["cash.opened:sent", "command.void:sent"]);
});

test("comandas por mesa (configuração do restaurante): vincular além do limite é recusado aqui, como o StarChef recusaria pela fila", async () => {
  const h = open(":memory:"), A = "aaaaaaaa-0000-4000-8000-00000000000a", B = "bbbbbbbb-0000-4000-8000-00000000000b", T1 = "cccccccc-0000-4000-8000-0000000000c1", T2 = "cccccccc-0000-4000-8000-0000000000c2";
  const card = (id: string, n: string, tableId: string | null) => ({ id, number: n, code: n, last: { id, number: n, code: n, occupied: true, customer: "", table: tableId ? "1" : null, tableId, items: 1, totalCents: 650 } });
  const put = (k: string, v: unknown) => h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,'t') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, JSON.stringify(v));
  put("commands.cache", [card(A, "1", T1), card(B, "2", T2)]);
  put("tables.cache", [{ id: T1, number: "1" }, { id: T2, number: "2" }]);
  const c = { h, api: {} as ApiClient, operatorId: "u", restaurantId: "R" };
  saveReference(h, { stations: [], scales: [], methods: [], printers: [], maxCommandsPerTable: 1 });
  await assert.rejects(C.linkTable(c, B, T1), /mesa 1 já tem 1 comanda\(s\); o limite do restaurante é 1 por mesa/);
  await assert.rejects(C.transferTable(c, T2, T1), /limite do restaurante é 1/);
  await C.linkTable(c, A, T1); // a própria comanda de novo na mesma mesa não ocupa vaga nova
  saveReference(h, { stations: [], scales: [], methods: [], printers: [], maxCommandsPerTable: 0 });
  await C.linkTable(c, B, T1); // 0 = sem limite
  assert.equal((h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE event_type='command.link'").get() as { n: number }).n, 2);
});

test("cobrada e já enviada, com a cópia das comandas ainda velha (aviso ao vivo não chegou): o item não aparece de novo nem passa na conferência", async () => {
  const r = rig();
  r.b.server.push({ id: "ci-1", product: "p", product_name: "Cola", quantity: "1.000", unit_price: "6.50", total_price: "6.50", status: "pending", customer_note: "" });
  await C.refreshCommands(r.c);
  await C.commandItems(r.c, ID);
  const local = C.local(r.c);
  assert.deepEqual((await C.commandItems(local, ID)).items.map((i) => [i.id, i.chargeable]), [["ci-1", true]]);
  openCash(r.h, { openingCents: 0, stationId: "x", operatorId: "u" });
  const sale = (id: string) => addPayment(addItem(newSale(id), { productId: "p", code: "1", description: "Cola", unit: "UN" as const, unitCents: 650, command: { id: ID, itemId: "ci-1", label: "7" } }, "l-" + id), "cash", 650, "pg-" + id);
  await C.verifyCommands(local, sale("v1"));
  completeSale(r.h, sale("v1"), "u");
  assert.deepEqual((await C.commandItems(local, ID)).items, [], "ainda na fila: já não aparece");
  r.h.raw.prepare("UPDATE sync_outbox SET status='sent', last_attempt_at=? WHERE event_type='sale.completed'").run(new Date(Date.now() + 1000).toISOString());
  assert.deepEqual((await C.commandItems(local, ID)).items, [], "enviada e a cópia é de antes: continua sem aparecer");
  await assert.rejects(C.verifyCommands(local, sale("v2")), /já foi cobrado neste terminal/);
  assert.throws(() => completeSale(r.h, sale("v2"), "u"), /já foi cobrado/, "quem grava também confere");
  assert.equal((await C.findCommand(local, "7")).occupied, false, "e a lista mostra o cartão livre");
});
