import assert from "node:assert/strict";
import { test } from "node:test";

import { OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { edPublic, identityFrom, newIdentityPem } from "../src/main/lan/channel.ts";
import { savePeers } from "../src/main/lan/peers.ts";
import { acceptRemote, captureOwn, peerItems } from "../src/main/lan/store.ts";
import { openCash } from "../src/main/services/cash.ts";
import * as C from "../src/main/services/commands.ts";
import { enqueue, type Q } from "../src/main/services/common.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const ID = "dddddddd-0000-4000-8000-000000000150";

/** Este caixa (PDV 02) e o PDV 01, colega na rede da loja, que pesou um prato na comanda 150. */
function rig() {
  const h = open(":memory:"), b = { offline: false, server: [] as Record<string, unknown>[] };
  saveReference(h, { stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] });
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','1','','Bebida','bebida','UN',800,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')").run();
  const api = { request: async (m: string, path: string) => {
    if (b.offline) throw new OfflineError("x");
    if (m === "GET" && path.startsWith("/commands/?")) return { results: [{ id: ID, number: 150, code: "150", status: b.server.length ? "occupied" : "free", pending_items: b.server.length, pending_total: b.server.length ? "8.00" : "0.00" }], next: null };
    if (m === "GET") return { command: { id: ID, number: 150, code: "150", status: "occupied", pending_items: b.server.length, pending_total: b.server.length ? "8.00" : "0.00" }, items: b.server };
    return {};
  } } as unknown as ApiClient;
  const c = { h, api, operatorId: "u", restaurantId: "R" };
  const me = identityFrom("b-pdv02", newIdentityPem());
  captureOwn(h, me); // este caixa sabe quem é na rede
  const pdv01 = { h: open(":memory:"), me: identityFrom("a-pdv01", newIdentityPem()) };
  savePeers(h, [{ id: "a-pdv01", name: "PDV 01", key: pdv01.me.publicKey, address: null, port: null }]);
  const keyOf = (id: string) => (id === "a-pdv01" ? edPublic(pdv01.me.publicKey) : null);
  /** O que o PDV 01 fez chega a este caixa pela rede. */
  const fromPdv01 = (type: "command.items" | "command.void", payload: Record<string, unknown>) => {
    enqueue(pdv01.h.db as unknown as Q, { eventType: type, entityType: "command", entityId: ID, operatorId: "u", payload });
    return acceptRemote(h, captureOwn(pdv01.h, pdv01.me), keyOf);
  };
  const plate = () => fromPdv01("command.items", { item: { id: "prato", productId: "kilo", description: "Refeição por Kilo", unit: "KG", qtyMilli: 650, unitCents: 7990, note: "" }, weighing: { grams: 650 } });
  return { h, b, c, pdv01, plate, fromPdv01 };
}

test("sem internet: o prato pesado no PDV 01 aparece na comanda deste caixa e ela não é cobrada aqui sem ele", async () => {
  const r = rig();
  r.b.server = [{ id: "bebida", product: "p", product_name: "Bebida", quantity: "1.000", unit_price: "8.00", total_price: "8.00", status: "pending" }];
  await C.refreshCommands(r.c);
  r.b.offline = true;
  r.plate();
  const { command, items } = await C.commandItems(r.c, ID);
  assert.deepEqual(items.map((i) => [i.id, i.from ?? null, i.chargeable, i.totalCents]), [["bebida", null, false, 800], ["prato", "PDV 01", false, 5194]]);
  assert.match(command.hold!, /Há 1 item lançado em PDV 01 que o StarChef ainda não tem: toque em Reservar/);
  const card = (await C.listCommands(r.c, {})).find((x) => x.id === ID)!;
  assert.deepEqual([card.items, card.totalCents], [2, 5994], "a lista mostra o total com o prato: R$ 59,94");

  // A venda que tentasse cobrar só a bebida é recusada ao gravar (mesmo que a tela fosse contornada)
  openCash(r.h, { openingCents: 0, stationId: "x", operatorId: "u" });
  const sale = addPayment(addItem(newSale("v1"), { productId: "p", code: "1", description: "Bebida", unit: "UN", unitCents: 800, command: { id: ID, itemId: "bebida", label: "150" } }, "i"), "cash", 800, "pg");
  assert.throws(() => completeSale(r.h, sale, "u"), /PDV 01 que o StarChef ainda não tem/);
});

test("com internet, o prato ainda só no PDV 01 também segura; chegou ao StarChef, cobra normal e sem duplicar", async () => {
  const r = rig();
  r.plate();
  let d = await C.commandItems(r.c, ID);
  assert.ok(d.command.hold, "o StarChef ainda não tem o prato: cobrar agora o deixaria para trás");
  // o PDV 01 enviou; a cópia do StarChef já traz o prato
  r.pdv01.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  acceptRemote(r.h, captureOwn(r.pdv01.h, r.pdv01.me), (id) => (id === "a-pdv01" ? edPublic(r.pdv01.me.publicKey) : null));
  r.b.server = [{ id: "prato", product: "kilo", product_name: "Refeição por Kilo", quantity: "0.650", unit_price: "79.90", total_price: "51.94", status: "pending" }];
  d = await C.commandItems(r.c, ID);
  assert.equal(d.command.hold, undefined);
  assert.deepEqual(d.items.map((i) => [i.id, i.from ?? null, i.chargeable]), [["prato", null, true]], "uma vez só, cobrável");
  assert.equal(C.lanHold(r.h, ID), null);
});

test("cancelado no PDV 01: some aqui também (o da cópia e o que só ele tinha)", async () => {
  const r = rig();
  r.b.server = [{ id: "bebida", product: "p", product_name: "Bebida", quantity: "1.000", unit_price: "8.00", total_price: "8.00", status: "pending" }];
  await C.refreshCommands(r.c);
  r.b.offline = true;
  r.fromPdv01("command.void", { itemId: "bebida" });
  r.plate();
  r.fromPdv01("command.void", { itemId: "prato" });
  const { command, items } = await C.commandItems(r.c, ID);
  assert.deepEqual(items, []);
  assert.equal(command.hold, undefined);
});

test("comanda fechada no StarChef por outro caminho (app do garçom): o item some da rede e o grupo fica sabendo; o que chegou lá durante a leitura não", async () => {
  const { cloudClosed, publishCloudClosed } = await import("../src/main/lan/store.ts");
  const r = rig();
  r.plate();
  // o PDV 01 mandou o prato ao StarChef há um tempo
  r.pdv01.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  acceptRemote(r.h, captureOwn(r.pdv01.h, r.pdv01.me), (id) => (id === "a-pdv01" ? edPublic(r.pdv01.me.publicKey) : null));
  r.h.raw.prepare("UPDATE lan_events SET received_at='2026-12-19T10:00:00.000Z' WHERE item='prato'").run();
  // o garçom fechou a 150 pelo app: o StarChef não lista mais o prato
  r.b.server = [];
  // já na leitura que percebeu: sem o prato e sem pedir reserva (o aviso ao grupo só sai na próxima captura, até 2 s
  // depois, e a tela aberta não relê: o prato pago ficava ali "de um colega" e a reserva o levaria de novo)
  const d = await C.commandItems(r.c, ID);
  assert.deepEqual(d.items, [], "o prato fechado no StarChef não volta pela rede");
  assert.equal(d.command.hold, undefined);
  const me = identityFrom("b-pdv02", newIdentityPem());
  const told = publishCloudClosed(r.h, me);
  assert.deepEqual(told.map((e) => [e.type, e.item, e.state]), [["void", "prato", "cloud"]], "o grupo é avisado");
  assert.deepEqual(peerItems(r.h, ID), [], "não está mais em aberto");

  // o que chegou à nuvem DEPOIS de a leitura começar não é dado como fechado
  const s = rig();
  s.plate();
  s.pdv01.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  acceptRemote(s.h, captureOwn(s.pdv01.h, s.pdv01.me), (id) => (id === "a-pdv01" ? edPublic(s.pdv01.me.publicKey) : null));
  cloudClosed(s.h, ID, new Set(), "2000-01-01T00:00:00.000Z");
  assert.deepEqual(publishCloudClosed(s.h, me), []);
  assert.equal(peerItems(s.h, ID).length, 1);
});

test("a lista de comandas também percebe: comanda livre e vazia no StarChef tem o que a rede achava em aberto fechado", async () => {
  const { publishCloudClosed } = await import("../src/main/lan/store.ts");
  const r = rig();
  r.plate();
  r.pdv01.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  acceptRemote(r.h, captureOwn(r.pdv01.h, r.pdv01.me), (id) => (id === "a-pdv01" ? edPublic(r.pdv01.me.publicKey) : null));
  r.h.raw.prepare("UPDATE lan_events SET received_at='2026-12-19T10:00:00.000Z'").run();
  r.b.server = [];
  await C.listCommands(r.c, {}); // a 150 vem livre e sem itens
  assert.deepEqual(publishCloudClosed(r.h, identityFrom("b-pdv02", newIdentityPem())).map((e) => e.item), ["prato"]);
});

test("o aviso 'fechado no StarChef' não esconde item que o StarChef voltou a listar (venda cancelada, itens reabertos)", async () => {
  const { cloudClosed, publishCloudClosed } = await import("../src/main/lan/store.ts");
  const r = rig();
  r.plate();
  r.pdv01.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  const keyOf = (id: string) => (id === "a-pdv01" ? edPublic(r.pdv01.me.publicKey) : null);
  acceptRemote(r.h, captureOwn(r.pdv01.h, r.pdv01.me), keyOf);
  // o PDV 01 (com internet) viu a 150 fechada no StarChef e avisou o grupo; este caixa recebeu o aviso
  r.pdv01.h.raw.prepare("UPDATE lan_events SET received_at='2026-12-19T10:00:00.000Z'").run();
  cloudClosed(r.pdv01.h, ID, new Set(), new Date().toISOString());
  assert.equal(acceptRemote(r.h, publishCloudClosed(r.pdv01.h, r.pdv01.me), keyOf).length, 1);
  assert.deepEqual(peerItems(r.h, ID), [], "só na rede: fechado");
  // a venda foi cancelada: o StarChef lista o prato de novo
  r.b.server = [{ id: "prato", product: "kilo", product_name: "Refeição por Kilo", quantity: "0.650", unit_price: "79.90", total_price: "51.94", status: "pending" }];
  const d = await C.commandItems(r.c, ID);
  assert.deepEqual(d.items.map((i) => [i.id, i.chargeable]), [["prato", true]], "vale a lista do StarChef");
});

test("o lançado aqui sem internet aparece como 'salvo neste caixa' e, aceito pela maioria, 'confirmado na loja'", async () => {
  const { ackOpen, answer } = await import("../src/main/lan/closing.ts");
  const r = rig();
  r.b.server = [];
  await C.refreshCommands(r.c);
  r.b.offline = true;
  await C.launch(r.c, ID, { productId: "p", qtyMilli: 1000, options: null });
  const me = identityFrom("b-pdv02", newIdentityPem());
  r.h.raw.prepare("UPDATE settings SET value='b-pdv02' WHERE key='lan.self'").run();
  const [ev] = captureOwn(r.h, me);
  ackOpen(r.h, [ev!]);
  let d = await C.commandItems(r.c, ID);
  assert.equal(d.items[0]!.lan, "local");
  answer(r.h, { t: "acked", by: "a-pdv01", list: [{ origin: "b-pdv02", seq: ev!.seq }] });
  d = await C.commandItems(r.c, ID);
  assert.equal(d.items[0]!.lan, "store", "2 de 2 caixas: confirmado na loja");
});

test("a cópia das comandas ficou atrás da rede (aviso ao vivo não chegou): o caixa sabe que precisa baixar, e depois não pede mais", async () => {
  const r = rig(), keyOf = (id: string) => (id === "a-pdv01" ? edPublic(r.pdv01.me.publicKey) : null);
  await C.refreshCommands(r.c);
  r.plate();
  assert.equal(C.copyBehindLan(r.h), false, "ainda só no PDV 01: baixar não traria nada");
  r.pdv01.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  acceptRemote(r.h, captureOwn(r.pdv01.h, r.pdv01.me), keyOf);
  assert.equal(C.copyBehindLan(r.h), true, "já está no StarChef e a cópia não tem");
  const local = C.local(r.c);
  assert.ok((await C.commandItems(local, ID)).command.hold, "até baixar, não cobra");
  r.b.server = [{ id: "prato", product: "kilo", product_name: "Refeição por Kilo", quantity: "0.650", unit_price: "79.90", total_price: "51.94", status: "pending" }];
  await C.refreshCommands(r.c);
  assert.equal(C.copyBehindLan(r.h), false);
  assert.equal((await C.commandItems(local, ID)).command.hold, undefined, "baixou: cobra");
});
