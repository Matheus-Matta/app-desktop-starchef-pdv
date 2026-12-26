import assert from "node:assert/strict";
import { test } from "node:test";

import { OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { edPublic, identityFrom, newIdentityPem } from "../src/main/lan/channel.ts";
import * as L from "../src/main/lan/closing.ts";
import { savePeers } from "../src/main/lan/peers.ts";
import { acceptRemote, captureOwn, type LanEvent } from "../src/main/lan/store.ts";
import { openCash } from "../src/main/services/cash.ts";
import * as C from "../src/main/services/commands.ts";
import { enqueue, type Q } from "../src/main/services/common.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const ID = "dddddddd-0000-4000-8000-000000000150";

/** O PDV 03 (este, com o app de verdade) e os PDVs 01 e 02 (colegas em memória). */
function loja() {
  const ids = ["pdv01", "pdv02", "pdv03"] as const;
  const box = Object.fromEntries(ids.map((id) => [id, { id, h: open(":memory:"), me: identityFrom(id, newIdentityPem()) }])) as Record<(typeof ids)[number], { id: string; h: ReturnType<typeof open>; me: ReturnType<typeof identityFrom> }>;
  const keyOf = (id: string) => (id in box ? edPublic(box[id as keyof typeof box].me.publicKey) : null);
  for (const b of Object.values(box)) captureOwn(b.h, b.me);
  const deliver = (to: string, ev: LanEvent[]) => { const b = box[to as keyof typeof box]; L.ackOpen(b.h, acceptRemote(b.h, ev, keyOf)); };
  const net = (self: string): L.Net => ({ self, members: () => [...ids], ask: async (m, body) => L.answer(box[m as keyof typeof box].h, body, (ev) => deliver(m, ev as LanEvent[])), tell: (body) => { for (const m of ids) if (m !== self) L.answer(box[m].h, body); } });
  const h = box.pdv03.h, b = { offline: false }, posts: { path: string; body: Record<string, unknown> }[] = [];
  saveReference(h, { stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] });
  for (const [pid, name, unit, cents] of [["kilo", "Refeição por Kilo", "KG", 7990], ["bebida", "Bebida", "UN", 800]] as const)
    h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES (?,?,'',?,?,?,?,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')").run(pid, pid, name, name.toLowerCase(), unit, cents);
  savePeers(h, [{ id: "pdv01", name: "PDV 01", key: box.pdv01.me.publicKey, address: null, port: null }, { id: "pdv02", name: "PDV 02", key: box.pdv02.me.publicKey, address: null, port: null }]);
  const api = { request: async (m: string, path: string, body: Record<string, unknown>) => {
    if (b.offline) throw new OfflineError("x");
    if (m === "GET" && path.startsWith("/commands/?")) return { results: [{ id: ID, number: 150, code: "150", status: "free", pending_items: 0, pending_total: "0.00" }], next: null };
    if (m === "GET") return { command: { id: ID, number: 150, code: "150", status: "free", pending_items: 0, pending_total: "0.00" }, items: [] };
    posts.push({ path, body });
    return {};
  } } as unknown as ApiClient;
  const c = { h, api, operatorId: "u3", restaurantId: "R" };
  const launch = (at: "pdv01" | "pdv02", item: string, productId: string, unit: "UN" | "KG", qtyMilli: number, unitCents: number) => {
    const x = box[at];
    enqueue(x.h.db as unknown as Q, { eventType: "command.items", entityType: "command", entityId: ID, operatorId: `op-${at}`, payload: { item: { id: item, productId, description: productId, unit, qtyMilli, unitCents, note: "", options: null } } });
    const ev = captureOwn(x.h, x.me);
    L.ackOpen(x.h, ev);
    for (const t of ids) if (t !== at) deliver(t, ev);
  };
  return { box, h, b, c, api, posts, net, deliver, launch };
}

test("exemplo de aceite do doc 10: sem internet, o PDV 03 reserva, cobra R$ 59,94 uma vez e repassa os lançamentos dos colegas antes da venda", async () => {
  const s = loja();
  await C.refreshCommands(s.c);
  s.b.offline = true;
  s.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.offline','1','t')").run();
  s.launch("pdv01", "prato", "kilo", "KG", 650, 7990);
  s.launch("pdv02", "bebida", "bebida", "UN", 1000, 800);

  // sem reserva: aparece, mas não cobra
  let d = await C.commandItems(s.c, ID);
  assert.deepEqual([d.command.lan, d.items.map((i) => [i.id, i.chargeable])], [{ needsReserve: true }, [["prato", false], ["bebida", false]]]);
  openCash(s.h, { openingCents: 0, stationId: "x", operatorId: "u3" });
  const sale = () => addPayment(["prato", "bebida"].reduce((v, id, n) => addItem(v, { productId: id === "prato" ? "kilo" : "bebida", code: "1", description: id, unit: id === "prato" ? "KG" : "UN", unitCents: id === "prato" ? 7990 : 800, qtyMilli: id === "prato" ? 650 : 1000, command: { id: ID, itemId: id, label: "150" } }, `i${n}`), newSale("v03")), "cash", 5994, "pg");
  assert.throws(() => completeSale(s.h, sale(), "u3"), /reserve a comanda antes de cobrar/);

  // o 03 reserva: o grupo decide (caixa desligado e rede partida estão em lan-closing.test.ts)
  const r = await L.reserve(s.h, s.net("pdv03"), ID, "t1", (ev) => s.deliver("pdv03", ev));
  assert.ok(r.ok, JSON.stringify(r));
  d = await C.commandItems(s.c, ID);
  assert.deepEqual([d.command.lan?.mine, d.items.map((i) => [i.id, i.chargeable, i.from])], [true, [["prato", true, "PDV 01"], ["bebida", true, "PDV 02"]]]);
  // o PDV 02 vê a comanda em cobrança no 03 e não cobra
  assert.match(String(L.holderOf(s.box.pdv02.h, ID)?.holder), /pdv03/);

  const done = completeSale(s.h, sale(), "u3");
  assert.equal(done.totalCents, 5994);
  const queue = s.h.raw.prepare("SELECT event_type t, json_extract(payload,'$.delegated.origin') o FROM sync_outbox WHERE event_type IN ('command.items','sale.completed') ORDER BY seq").all() as { t: string; o: string | null }[];
  assert.deepEqual(queue, [{ t: "command.items", o: "pdv01" }, { t: "command.items", o: "pdv02" }, { t: "sale.completed", o: null }], "os repasses vão antes da venda");
  assert.deepEqual(L.unfinishedPaid(s.h, "pdv03").map((x) => [x.command, x.sale]), [[ID, "v03"]], "o 'paga' vai ao grupo em seguida");

  // o grupo aprende que a vez foi paga: ninguém cobra de novo
  await L.finish(s.h, s.net("pdv03"), ID, (r as { slot: number }).slot, { paid: "v03" });
  assert.equal(L.holderOf(s.box.pdv02.h, ID), null);
  assert.deepEqual([...L.paidItems(s.box.pdv02.h, ID)].sort(), ["bebida", "prato"]);
  const card = (await C.listCommands(s.c, {})).find((x) => x.id === ID)!;
  assert.deepEqual([card.occupied, card.items, card.totalCents], [false, 0, 0], "paga: a lista mostra a comanda livre");

  // internet de volta: o repasse leva a origem e a assinatura de quem lançou
  s.b.offline = false;
  await new CommercialSync({ current: () => s.c, onChange: () => {} }).run();
  const sent = s.posts.filter((p) => p.path === `/commands/${ID}/items/`);
  assert.deepEqual(sent.map((p) => [p.body.id, (p.body.origem as { terminal: string }).terminal]), [["prato", "pdv01"], ["bebida", "pdv02"]]);
  const ev = (sent[0]!.body.origem as { evento: LanEvent }).evento;
  assert.equal(ev.payload.operator, "op-pdv01", "o autor original vai junto, assinado");
});

test("comanda reservada para cobrar: lançar nela (PDV ou Balança Rápida) é recusado até a cobrança terminar", async () => {
  const s = loja();
  await C.refreshCommands(s.c);
  s.b.offline = true;
  s.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.offline','1','t')").run();
  s.launch("pdv01", "prato", "kilo", "KG", 650, 7990);
  const r = await L.reserve(s.box.pdv02.h, s.net("pdv02"), ID, "t2", (ev) => s.deliver("pdv02", ev));
  assert.ok(r.ok);
  await assert.rejects(C.launch(s.c, ID, { productId: "bebida", qtyMilli: 1000, options: null }), /Comanda em cobrança em PDV 02/);
  const { weighInto } = await import("../src/main/services/quickScale.ts");
  await assert.rejects(weighInto(s.c, { weighingId: "aaaaaaaa-0000-4000-8000-000000000009", code: "150", grams: 400, productId: "kilo" }, null), /em cobrança em PDV 02/);
  await L.finish(s.box.pdv02.h, s.net("pdv02"), ID, (r as { slot: number }).slot, { released: "op" });
  assert.deepEqual(await C.launch(s.c, ID, { productId: "bebida", qtyMilli: 1000, options: null }), { offline: true }, "liberada: lança normal");
});

test("item que chegou durante o pagamento (rede ruim no caixa de origem) aparece como 'conferir' na próxima vez, não como do próximo cliente", async () => {
  const s = loja();
  await C.refreshCommands(s.c);
  s.b.offline = true;
  s.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.offline','1','t')").run();
  s.launch("pdv01", "prato", "kilo", "KG", 650, 7990);
  const r = await L.reserve(s.h, s.net("pdv03"), ID, "t1", (ev) => s.deliver("pdv03", ev));
  s.launch("pdv01", "bebida", "bebida", "UN", 1000, 800); // durante o pagamento
  await new Promise((ok) => setTimeout(ok, 5));
  await L.finish(s.h, s.net("pdv03"), ID, (r as { slot: number }).slot, { paid: "v03", items: ["prato"], at: new Date().toISOString() });
  for (const b of Object.values(s.box)) L.ackPending(b.h);
  const d = await C.commandItems(s.c, ID);
  assert.deepEqual(d.items.map((i) => [i.id, i.late ?? false]), [["bebida", true]]);
});

test("venda COM internet (reservada no grupo antes de gravar): o 'paga' chega aos colegas; um que fica sem internet depois não cobra de novo do próximo cliente", async () => {
  const s = loja();
  await C.refreshCommands(s.c);
  s.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.offline','0','t')").run();
  s.launch("pdv01", "prato", "kilo", "KG", 650, 7990);
  // o StarChef já tem o prato (o 01 estava com internet): a cópia do 03 traz
  s.box.pdv01.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  const r = await L.reserve(s.h, s.net("pdv03"), ID, "online", (ev) => s.deliver("pdv03", ev)); // o que beforeSale faz
  assert.ok(r.ok);
  openCash(s.h, { openingCents: 0, stationId: "x", operatorId: "u3" });
  const sale = addPayment(addItem(newSale("v-on"), { productId: "kilo", code: "1", description: "prato", unit: "KG", unitCents: 7990, qtyMilli: 650, command: { id: ID, itemId: "prato", label: "150" } }, "i"), "cash", 5194, "pg");
  completeSale(s.h, sale, "u3");
  const [x] = L.unfinishedPaid(s.h);
  await L.finish(s.h, s.net("pdv03"), ID, x!.slot, { paid: x!.sale, items: x!.items, at: x!.at }); // o que retryPaid faz
  // o 02 fica sem internet e reserva a 150 para o próximo cliente: o prato não volta
  const next = await L.reserve(s.box.pdv02.h, s.net("pdv02"), ID, "t2", (ev) => s.deliver("pdv02", ev));
  assert.deepEqual((next as { items: LanEvent[] }).items, [], "nada da conta anterior");
});

test("'Liberar comanda' logo depois de cobrar (o 'paga' ainda a caminho do grupo) leva o 'paga', não libera", async () => {
  const { StoreGroup } = await import("../src/main/lan/group.ts");
  const s = loja();
  await C.refreshCommands(s.c);
  s.b.offline = true;
  s.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.offline','1','t')").run();
  s.launch("pdv01", "prato", "kilo", "KG", 650, 7990);
  const net = s.net("pdv03");
  const fake = { self: "pdv03", members: () => net.members(), connected: () => true, request: (m: string, body: Record<string, unknown>) => net.ask(m, body), tell: (b: Record<string, unknown>) => net.tell(b),
    onRequest: () => undefined, onAttach: () => undefined, onEvents: () => undefined, capture: () => undefined, acceptSigned: (ev: unknown) => { s.deliver("pdv03", ev as LanEvent[]); return []; } };
  const g = new StoreGroup(fake as never, s.h);
  try {
    assert.ok((await g.reserve(ID)).ok);
    openCash(s.h, { openingCents: 0, stationId: "x", operatorId: "u3" });
    completeSale(s.h, addPayment(addItem(newSale("v-lib"), { productId: "kilo", code: "1", description: "prato", unit: "KG", unitCents: 7990, qtyMilli: 650, command: { id: ID, itemId: "prato", label: "150" } }, "i"), "cash", 5194, "pg"), "u3");
    const out = await g.release(ID, "op", false);
    assert.equal(out?.paid, "v-lib", "a cobrança vale; nada é liberado");
    assert.deepEqual([...L.paidItems(s.box.pdv02.h, ID)], ["prato"], "o 02 sabe que o prato foi pago");
  } finally { g.stop(); }
});

test("loja movimentada: as decisões vão ao colega que conecta em lotes (nunca uma mensagem maior que o limite do canal)", async () => {
  const { StoreGroup } = await import("../src/main/lan/group.ts");
  const s = loja();
  const ins = s.h.raw.prepare("INSERT INTO lan_paxos (key,command,decided,updated_at) VALUES (?,?,?,?)");
  for (let i = 0; i < 700; i++) ins.run(`out:c${i}:1`, `c${i}`, JSON.stringify({ paid: `venda-${i}`, items: ["x"] }), new Date().toISOString());
  let attach: ((peer: string) => void) | null = null;
  const sent: { list: unknown[] }[] = [];
  const fake = { self: "pdv03", members: () => ["pdv03"], connected: () => true, request: async (_m: string, body: { list: unknown[] }) => { sent.push(body); return null; }, tell: () => undefined,
    onRequest: () => undefined, onAttach: (f: (p: string) => void) => { attach = f; }, onEvents: () => undefined, capture: () => undefined, acceptSigned: () => [] };
  const g = new StoreGroup(fake as never, s.h);
  try {
    attach!("pdv01");
    assert.deepEqual(sent.map((x) => x.list.length), [300, 300, 100]);
  } finally { g.stop(); }
});

test("conflito: o gerente liberou a comanda num caixa enquanto o outro já tinha cobrado: vai para a auditoria e para a F9", async () => {
  const { StoreGroup } = await import("../src/main/lan/group.ts");
  const s = loja();
  await C.refreshCommands(s.c);
  s.b.offline = true;
  s.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.offline','1','t')").run();
  s.launch("pdv01", "prato", "kilo", "KG", 650, 7990);
  const net = s.net("pdv03");
  const fake = { self: "pdv03", members: () => net.members(), connected: () => true, request: (m: string, body: Record<string, unknown>) => net.ask(m, body), tell: (b: Record<string, unknown>) => net.tell(b),
    onRequest: () => undefined, onAttach: () => undefined, onEvents: () => undefined, capture: () => undefined, acceptSigned: (ev: unknown) => { s.deliver("pdv03", ev as LanEvent[]); return []; } };
  const g = new StoreGroup(fake as never, s.h);
  try {
    const r = await g.reserve(ID);
    openCash(s.h, { openingCents: 0, stationId: "x", operatorId: "u3" });
    completeSale(s.h, addPayment(addItem(newSale("v-conf"), { productId: "kilo", code: "1", description: "prato", unit: "KG", unitCents: 7990, qtyMilli: 650, command: { id: ID, itemId: "prato", label: "150" } }, "i"), "cash", 5194, "pg"), "u3");
    // antes do "paga" chegar, o gerente do 02 liberou (o 03 parecia fora)
    await L.finish(s.box.pdv02.h, s.net("pdv02"), ID, (r as { slot: number }).slot, { released: "gerente", forced: true });
    await (g as unknown as { retryPaid(): Promise<void> }).retryPaid();
    assert.equal((s.h.raw.prepare("SELECT count(*) n FROM audit_logs WHERE action='lan.conflict'").get() as { n: number }).n, 1);
    assert.equal((s.h.raw.prepare("SELECT value v FROM settings WHERE key='lan.conflicts'").get() as { v: string }).v, "1");
    assert.deepEqual(L.unfinishedPaid(s.h), [], "não fica tentando para sempre");
  } finally { g.stop(); }
});
