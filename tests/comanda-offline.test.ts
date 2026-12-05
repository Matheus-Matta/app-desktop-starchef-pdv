import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import * as C from "../src/main/services/commands.ts";
import { KitchenService } from "../src/main/services/kitchen.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const ID = "dddddddd-0000-4000-8000-000000000007", P1 = { id: "p1", name: "Cozinha", connection: "network", driver: "escpos", endpoint: "", host: "10.0.0.5", sectorId: "sec", autoPrint: true, port: 9100, baudRate: 9600, drawerPin: 2 as const, drawerOnMs: 50, drawerOffMs: 500 };
function rig(printers = [P1]) {
  const h = open(":memory:"), calls: [string, Record<string, unknown>][] = [], papers: string[] = [];
  const b = { offline: false, lose: false, refuse: "", server: [] as Record<string, unknown>[] };
  saveReference(h, { stations: [], scales: [], methods: [], printers });
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','1','','Cola','cola','UN',650,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}','sec','Cozinha')").run();
  const api = { request: async (m: string, path: string, body: Record<string, unknown>) => {
    if (b.offline) throw new OfflineError("x");
    if (m === "GET" && path.startsWith("/commands/?")) return { results: [{ id: ID, number: 7, code: "700", status: "free" }], next: null };
    if (m === "GET") return { command: { id: ID, number: 7 }, items: b.server };
    calls.push([path.replace(ID, "ID"), body]);
    if (b.refuse && path.endsWith("/items/")) throw new ApiError(400, b.refuse);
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
  assert.throws(() => r.sync.discard(r.h, id("command.kitchen"), "u"), /recusado/);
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
