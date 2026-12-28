import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { fetchReference, saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import * as C from "../src/main/services/commands.ts";
import { quickScaleInfo, uuid5, weighingItemId, weighingLabel, weighInto } from "../src/main/services/quickScale.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { QuickScaleMachine, quickScaleTimes } from "../src/shared/quickScale.ts";

const KILO = { id: "kilo", description: "Refeição por Kilo", unitCents: 7990 };

function machine(timeoutS = 45) {
  let n = 0;
  return new QuickScaleMachine({ commandTimeoutS: timeoutS, newId: () => `w${++n}` });
}
const at = (s: number) => 1_000_000 + s * 1000;

test("Balança Rápida: só o peso parado vira pesagem; preço do kg congela na hora; 650 g a R$ 79,90 = R$ 51,94", () => {
  const m = machine();
  assert.equal(m.sample({ netGrams: 650, ready: false, at: at(0) }, KILO), false, "ainda oscilando");
  assert.equal(m.sample({ netGrams: 3, ready: true, at: at(1) }, KILO), false, "prato vazio");
  assert.equal(m.sample({ netGrams: 650, ready: true, at: at(2) }, null), false, "sem produto escolhido");
  assert.equal(m.sample({ netGrams: 650, ready: true, at: at(3) }, KILO), true);
  assert.equal(m.state, "command");
  assert.deepEqual([m.weighing!.grams, m.weighing!.totalCents, m.weighing!.product.unitCents], [650, 5194, 7990]);
  m.sample({ netGrams: 650, ready: true, at: at(4) }, { ...KILO, unitCents: 9990 });
  assert.equal(m.weighing!.totalCents, 5194, "preço mudou depois da pesagem: vale o da pesagem");
  assert.equal(m.remaining(at(13)), 35);
});

test("Balança Rápida: um prazo só para o cartão; passou, descarta e pesa de novo", () => {
  const m = machine(10);
  m.sample({ netGrams: 500, ready: true, at: at(0) }, KILO);
  assert.equal(m.tick(at(9.9)), false);
  assert.equal(m.tick(at(10)), true);
  assert.equal(m.state, "weight");
  assert.equal(m.weighing, null);
  assert.match(m.message, /Tempo esgotado/);
  assert.equal(m.read("700"), false, "cartão depois do prazo não lança nada");
  assert.equal(m.sample({ netGrams: 500, ready: true, at: at(11) }, KILO), true, "o prato ainda lá: pesagem nova");
  assert.equal(m.weighing!.id, "w2");
});

test("Balança Rápida: a mesma pesagem não vira dois itens; falhou, o cartão de novo leva a MESMA pesagem", () => {
  const m = machine();
  m.sample({ netGrams: 420, ready: true, at: at(0) }, KILO);
  assert.equal(m.read("  "), false);
  assert.equal(m.read("700"), true);
  assert.equal(m.read("700"), false, "duplo Enter durante o lançamento");
  m.failed("Comanda 700 não encontrada.", at(1));
  assert.equal(m.state, "failed");
  assert.equal(m.read("701"), true);
  assert.equal(m.weighing!.id, "w1");
  m.launched("701");
  assert.deepEqual([m.state, m.command], ["done", "701"]);
});

test("comanda automática: o peso parado vai direto ao lançamento, sem cartão nem prazo; F2 faz esta passagem pedir o cartão", () => {
  const m = machine(30);
  m.auto = true;
  assert.equal(m.sample({ netGrams: 480, ready: true, at: at(0) }, KILO), true);
  assert.deepEqual([m.state, m.command, m.deadline], ["launching", null, null], "lança já, o StarChef escolhe a comanda");
  assert.equal(m.read("700"), false, "cartão lido na automática não tem para onde ir");
  m.launched("12");
  assert.deepEqual([m.state, m.command], ["done", "12"]);
  m.next();
  m.sample({ netGrams: 0, ready: true, at: at(1) }, KILO);
  m.toggleAskCard();
  assert.equal(m.autoNow, false);
  m.sample({ netGrams: 300, ready: true, at: at(2) }, KILO);
  assert.equal(m.state, "command", "o segundo prato do mesmo cliente: pede o cartão");
  assert.equal(m.read("12"), true);
  m.launched("12");
  m.next();
  assert.equal(m.autoNow, true, "vale uma passagem só");
});

test("comanda automática que falha: esta passagem pede o cartão com o prazo inteiro, ou tenta de novo a MESMA pesagem; cancelada, o prato fica retido", () => {
  const m = machine(30);
  m.auto = true;
  m.sample({ netGrams: 480, ready: true, at: at(0) }, KILO);
  m.failed("Sem conexão com o StarChef: a comanda automática precisa dele. Passe o cartão da comanda.", at(1));
  assert.deepEqual([m.state, m.askCard, m.remaining(at(1))], ["failed", true, 30]);
  assert.equal(m.retryAuto(), true);
  assert.deepEqual([m.state, m.command, m.weighing!.id], ["launching", null, "w1"]);
  m.failed("Nenhuma comanda livre.", at(2));
  assert.equal(m.read("33"), true, "o cliente passa o cartão");
  assert.equal(m.weighing!.id, "w1");
  m.failed("Comanda 33 não encontrada.", at(3));
  m.cancel();
  assert.equal(m.holding, true, "o prato ainda está na balança: Retire o prato");
  assert.equal(m.sample({ netGrams: 480, ready: true, at: at(4) }, KILO), false, "cancelado na automática: não lança sozinho de novo");
  m.sample({ netGrams: 0, ready: true, at: at(5) }, KILO);
  assert.equal(m.sample({ netGrams: 520, ready: true, at: at(6) }, KILO), true, "saiu e veio outro: lança");
});

test("Balança Rápida: o prato lançado que ficou na balança não é cobrado do próximo; saiu (ou 'é outro prato'), volta a pesar", () => {
  const m = machine();
  m.sample({ netGrams: 650, ready: true, at: at(0) }, KILO);
  m.read("7");
  m.launched("7");
  m.next();
  assert.equal(m.holding, true);
  assert.equal(m.sample({ netGrams: 652, ready: true, at: at(2) }, KILO), false, "mesmo prato (oscilou 2 g)");
  assert.equal(m.sample({ netGrams: 0, ready: true, at: at(3) }, KILO), false);
  assert.equal(m.holding, false, "retirado");
  assert.equal(m.sample({ netGrams: 650, ready: true, at: at(4) }, KILO), true, "prato novo, mesmo peso");

  // retirado DURANTE o lançamento (balança que só manda o zero uma vez): nada fica retido
  m.read("8");
  m.sample({ netGrams: 0, ready: true, at: at(5) }, KILO);
  m.launched("8");
  m.next();
  assert.equal(m.holding, false);

  // balança que não manda zero e recebe outro prato de mesmo peso: o operador libera
  const n = machine();
  n.sample({ netGrams: 300, ready: true, at: at(0) }, KILO);
  n.read("9");
  n.launched("9");
  n.next();
  assert.equal(n.sample({ netGrams: 300, ready: true, at: at(1) }, KILO), false);
  n.weighAgain();
  assert.equal(n.sample({ netGrams: 300, ready: true, at: at(2) }, KILO), true);
});

test("Balança Rápida: o prato que saiu antes do cartão (ou depois de recusado) não vai para a comanda do próximo cliente", () => {
  const m = machine(30);
  m.sample({ netGrams: 650, ready: true, at: at(0) }, KILO);
  m.sample({ netGrams: null, ready: false, at: at(1) }, KILO);
  assert.equal(m.state, "command", "leitura sem peso (balança caindo) não descarta");
  m.sample({ netGrams: 0, ready: true, at: at(2) }, KILO);
  assert.deepEqual([m.state, m.weighing], ["weight", null], "o cliente levou o prato sem passar o cartão");
  assert.match(m.message, /saiu da balança/);
  assert.equal(m.read("701"), false, "o cartão do próximo não leva a pesagem de quem foi embora");
  assert.equal(m.sample({ netGrams: 380, ready: true, at: at(3) }, KILO), true, "o prato do próximo é pesado");
  assert.equal(m.weighing!.grams, 380);

  // trocou o prato sem passar pelo zero: o peso de agora é outro prato
  const n = machine(30);
  n.sample({ netGrams: 650, ready: true, at: at(0) }, KILO);
  n.sample({ netGrams: 655, ready: true, at: at(1) }, KILO);
  assert.equal(n.state, "command", "oscilou 5 g: o mesmo prato");
  n.sample({ netGrams: 410, ready: false, at: at(2) }, KILO);
  assert.equal(n.weighing, null);

  // recusado: o cartão de novo vale até o prazo (pelo menos 15 s); o prato saiu, nada fica esperando
  const r = machine(30);
  r.sample({ netGrams: 500, ready: true, at: at(0) }, KILO);
  r.read("700");
  r.failed("Comanda 700 fechada.", at(29));
  assert.equal(r.remaining(at(29)), 15, "recusa no fim do prazo: ainda 15 s para outro cartão");
  assert.equal(r.tick(at(43.9)), false);
  assert.equal(r.tick(at(44)), true, "recusado e ninguém passou outro cartão: descartada");
  assert.equal(r.state, "weight");
  r.sample({ netGrams: 500, ready: true, at: at(45) }, KILO);
  r.read("700");
  r.failed("Comanda 700 fechada.", at(46));
  r.sample({ netGrams: 0, ready: true, at: at(47) }, KILO);
  assert.deepEqual([r.state, r.read("702")], ["weight", false], "recusado e o cliente foi embora com o prato");

  // balança que só manda o zero uma vez, e ele chegou DURANTE o lançamento recusado
  const z = machine(30);
  z.sample({ netGrams: 500, ready: true, at: at(0) }, KILO);
  z.read("700");
  z.sample({ netGrams: 0, ready: true, at: at(1) }, KILO);
  z.failed("Comanda 700 fechada.", at(2));
  assert.deepEqual([z.state, z.weighing], ["weight", null]);
  assert.match(z.message, /Comanda 700 fechada\. O prato saiu/);
});

test("tempos da loja nos limites do StarChef; sem o campo, os padrões", () => {
  assert.deepEqual(quickScaleTimes(undefined, undefined), { commandTimeoutS: 45, stabilityS: 3 });
  assert.deepEqual(quickScaleTimes(0, 0), { commandTimeoutS: 10, stabilityS: 1 });
  assert.deepEqual(quickScaleTimes(9999, 99), { commandTimeoutS: 600, stabilityS: 30 });
  assert.deepEqual(quickScaleTimes("60", "5"), { commandTimeoutS: 60, stabilityS: 5 });
});

const ID = "dddddddd-0000-4000-8000-000000000007", W = "aaaaaaaa-0000-4000-8000-000000000001";
/** `uuid.uuid5(UUID("8c3e5a17-…"), "pesagem:" + W)` no Python: o id que o StarChef dá ao prato (pesagem_por_uuid.py). */
const ITEM = "83a9ad06-39f3-55e5-8391-f83b7cede5e5";

test("o prato tem aqui o MESMO id que o StarChef dá a ele: a venda, o cancelamento e a cozinha citam o item de lá", () => {
  assert.equal(weighingItemId(W), ITEM);
  assert.equal(weighingItemId(W.toUpperCase()), ITEM);
  assert.equal(uuid5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "python.org"), "886313e1-3b8a-5372-9b90-0c9aee199e5d", "exemplo da documentação do Python");
});
function rig(o: { scaleStatus?: number; autoStatus?: number } = {}) {
  const h = open(":memory:"), calls: [string, Record<string, unknown>][] = [], b = { offline: false };
  saveReference(h, { stations: [], scales: [{ id: "bal-1", name: "Balança do salão", port: "COM3", protocol: "toledo", baudRate: 9600, productId: "kilo" }], methods: [], printers: [], quickScale: { commandTimeoutS: 30, stabilityS: 2 } });
  const insert = h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES (?,?,'',?,?,?,?,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')");
  insert.run("kilo", "1", "Refeição por Kilo", "refeicao por kilo", "KG", 7990);
  insert.run("cola", "2", "Cola", "cola", "UN", 650);
  const api = { request: async (m: string, path: string, body: Record<string, unknown>) => {
    if (b.offline) throw new OfflineError("x");
    if (m === "GET" && path.startsWith("/commands/?")) return { results: [{ id: ID, number: 7, code: "700", status: "free" }], next: null };
    if (m === "GET") return { command: { id: ID, number: 7 }, items: [] };
    calls.push([path.replace(ID, "ID"), body]);
    if (path.includes("/checkout-command/") && o.scaleStatus) throw new ApiError(o.scaleStatus, "x");
    if (path.includes("/checkout-command/") && body.comanda_automatica) {
      if (o.autoStatus) throw new ApiError(o.autoStatus, "Nenhuma comanda livre para a comanda automática.");
      return { command: { id: ID, number: 7, code: "700", status: "occupied" } };
    }
    return {};
  } } as unknown as ApiClient;
  const c = { h, api, operatorId: "u", restaurantId: "R" };
  const sync = new CommercialSync({ current: () => c, onChange: () => {} });
  const push = async () => { h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run(); await sync.run(); };
  return { h, b, c: C.local(c), online: c, calls, push };
}

test("estação: balança deste PC, produto por quilo dela e só produtos por quilo para escolher", () => {
  const r = rig();
  const i = quickScaleInfo(r.h, "bal-1");
  assert.deepEqual([i.scaleId, i.scaleName, i.productId, i.commandTimeoutS, i.stabilityS], ["bal-1", "Balança do salão", "kilo", 30, 2]);
  assert.deepEqual(i.products.map((p) => p.id), ["kilo"]);
  assert.equal(quickScaleInfo(r.h, null).scaleId, null, "balança configurada só aqui");
});

test("pesagem na comanda: pela fila, sem esperar a rede; a mesma pesagem não entra duas vezes; vai ao StarChef como pesagem da balança", async () => {
  const r = rig();
  await C.refreshCommands(r.online);
  const w = await weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo" }, "bal-1");
  assert.equal(w.command, "7");
  assert.match(w.label, /COMANDA 7[^]*0,650 kg[^]*R\$\s79,90[^]*TOTAL\s+R\$\s51,94/);
  assert.equal((await weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo" }, "bal-1")).duplicate, true);
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE event_type='command.items'").get()!.n, 1);
  const items = (await C.commandItems(r.c, ID)).items;
  assert.deepEqual(items.map((i) => [i.id, i.qtyMilli, i.totalCents]), [[ITEM, 650, 5194]], "na comanda daqui já aparece");
  await r.push();
  assert.deepEqual(r.calls, [["/scales/bal-1/checkout-command/", { command_code: "700", weight_kg: "0.650", tare_kg: "0.000", id: W, weighed_product: "kilo", print: false }]]);
  assert.equal(r.h.raw.prepare("SELECT action FROM audit_logs WHERE action='scale.weighing'").all().length, 1);
});

test("comanda automática: o StarChef escolhe a comanda (fila de todas as balanças) e o prato entra na fila daqui com ela; repetido, não pergunta de novo", async () => {
  const r = rig();
  await C.refreshCommands(r.online);
  r.calls.length = 0;
  const w = await weighInto(r.c, { weighingId: W, code: "", auto: true, grams: 650, productId: "kilo", extras: [{ productId: "cola", quantity: 1 }] }, "bal-1", r.online.api);
  assert.equal(w.command, "7");
  assert.match(w.label, /COMANDA 7/);
  assert.deepEqual(r.calls, [["/scales/bal-1/checkout-command/", { comanda_automatica: true, id: W, weight_kg: "0.650", tare_kg: "0.000", weighed_product: "kilo", print: false }]], "sem command_code: quem escolhe é o StarChef");
  const again = await weighInto(r.c, { weighingId: W, code: "", auto: true, grams: 650, productId: "kilo" }, "bal-1", r.online.api);
  assert.deepEqual([again.duplicate, again.command, r.calls.length], [true, "700", 1], "resposta perdida: a mesma pesagem não anda a fila");
  assert.deepEqual((await C.commandItems(r.c, ID)).items.map((i) => i.qtyMilli), [650, 1000], "o prato e o extra na comanda escolhida");
  r.calls.length = 0;
  await r.push();
  assert.deepEqual(r.calls.map(([p, b]) => [p, b.command_code ?? null, p.includes("/scales/") ? b.id : null]), [["/scales/bal-1/checkout-command/", "700", W], ["/commands/ID/items/", null, null]],
    "o envio repete o id da pesagem (o StarChef a reconhece) na comanda escolhida");
});

test("comanda automática recusada: sem balança do StarChef, sem rede ou sem comanda livre; nada entra na fila", async () => {
  const r = rig({ autoStatus: 409 });
  const one = { weighingId: W, code: "", auto: true, grams: 650, productId: "kilo" };
  await assert.rejects(weighInto(r.c, one, null, r.online.api), /precisa da balança cadastrada no StarChef/);
  await assert.rejects(weighInto(r.c, one, "bal-1", r.online.api), /Nenhuma comanda livre/);
  r.b.offline = true;
  await assert.rejects(weighInto(r.c, one, "bal-1", r.online.api), /Sem conexão com o StarChef: a comanda automática/);
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM sync_outbox").get()!.n, 0);
});

test("pesagem repetida: a conferência lê só os lançamentos do último dia, não todos os de comanda da história", async () => {
  // Numa loja de um ano (550 mil linhas na fila), ler todos os lançamentos de comanda custava 300 ms por prato neste PC.
  const r = rig();
  await C.refreshCommands(r.online);
  const seen: string[] = [];
  const raw = new Proxy(r.h.raw, { get: (t, k) => (k === "prepare" ? (sql: string) => { seen.push(sql); return t.prepare(sql); } : Reflect.get(t, k, t)) });
  await weighInto({ ...r.c, h: { ...r.h, raw } }, { weighingId: W, code: "700", grams: 650, productId: "kilo" }, "bal-1");
  const sql = seen.find((q) => q.includes("$.item.id") && q.startsWith("SELECT 1"))!;
  const plan = (r.h.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(new Date().toISOString(), "x") as { detail: string }[]).map((p) => p.detail).join(" ; ");
  assert.match(plan, /ix_outbox_type_created \(event_type=\? AND created_at>\?\)/, plan);
  // um lançamento antigo com o mesmo id não conta (a pesagem repetida volta em minutos); o de hoje, sim
  r.h.raw.prepare("UPDATE sync_outbox SET created_at=? WHERE event_type='command.items'").run(new Date(Date.now() - 2 * 86_400_000).toISOString());
  assert.equal((await weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo" }, "bal-1")).duplicate, false);
  assert.equal((await weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo" }, "bal-1")).duplicate, true);
});

test("pesagem: balança removida do StarChef (ou sem permissão) entra como item por quilo; balança só daqui, direto como item", async () => {
  const r = rig({ scaleStatus: 404 });
  await C.refreshCommands(r.online);
  await weighInto(r.c, { weighingId: W, code: "7", grams: 500, productId: "kilo" }, "bal-1");
  await r.push();
  assert.deepEqual(r.calls.map(([p]) => p), ["/scales/bal-1/checkout-command/", "/commands/ID/items/"]);
  assert.deepEqual(r.calls[1]![1], { id: ITEM, product: "kilo", quantity: "0.500" }, "o mesmo id do prato que a pesagem daria");

  const s = rig();
  await C.refreshCommands(s.online);
  await weighInto(s.c, { weighingId: W, code: "700", grams: 500, productId: "kilo" }, null);
  await s.push();
  assert.deepEqual(s.calls.map(([p]) => p), ["/commands/ID/items/"]);
});

test("pesagem recusada aqui: comanda que não existe, produto que não é por quilo, peso ou id inválidos", async () => {
  const r = rig();
  await C.refreshCommands(r.online);
  await assert.rejects(weighInto(r.c, { weighingId: W, code: "999", grams: 500, productId: "kilo" }, "bal-1"), /não encontrada/);
  await assert.rejects(weighInto(r.c, { weighingId: W, code: "700", grams: 500, productId: "cola" }, "bal-1"), /produto por quilo/);
  await assert.rejects(weighInto(r.c, { weighingId: W, code: "700", grams: 0, productId: "kilo" }, "bal-1"), /Peso inválido/);
  await assert.rejects(weighInto(r.c, { weighingId: "x", code: "700", grams: 500, productId: "kilo" }, "bal-1"), /identificação/);
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM sync_outbox").get()!.n, 0);
});

test("extras com o prato: entram na mesma comanda logo depois dele, pelo preço do catálogo daqui (com as escolhas), e não duplicam", async () => {
  const r = rig();
  r.h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('suco','3','','Suco','suco','UN',900,'',1,1,'t',?,NULL,'')")
    .run(JSON.stringify({ variations: [{ id: "g", name: "Grande", cents: 300 }], addons: [{ id: "gelo", name: "Gelo", cents: 50 }], notes: true }));
  await C.refreshCommands(r.online);
  const extras = [{ productId: "cola", quantity: 2, options: null }, { productId: "suco", quantity: 1, options: { variationIds: ["g"], addonIds: ["gelo"], note: "sem açúcar" }, unitCents: 1 }];
  const w = await weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo", extras }, "bal-1");
  const rows = (r.h.raw.prepare("SELECT payload p FROM sync_outbox WHERE event_type='command.items' ORDER BY seq").all() as { p: string }[]).map((x) => JSON.parse(x.p).item);
  assert.deepEqual(rows.map((i) => [i.description, i.qtyMilli, i.unitCents, i.note]), [
    ["Refeição por Kilo", 650, 7990, ""], ["Cola", 2000, 650, ""], ["Suco (Grande, +Gelo)", 1000, 1250, "sem açúcar"]], "o preço que a tela mandasse não vale");
  assert.ok(w.label.split("\n").filter((l) => /^\d+x /.test(l)).every((l) => l.length === 32), w.label); // o valor no fim da linha de 32
  assert.match(w.label, /Prato\s+R\$\s51,94[^]*2x Cola\s+R\$\s13,00[^]*1x Suco \(Grande[^\n]*R\$\s12,50[^]*TOTAL\s+R\$\s77,44/);
  // a mesma pesagem de novo (resposta perdida): nem prato nem extras duplicam
  assert.equal((await weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo", extras }, "bal-1")).duplicate, true);
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE event_type='command.items'").get()!.n, 3);
  await r.push();
  assert.deepEqual(r.calls.map(([p]) => p), ["/scales/bal-1/checkout-command/", "/commands/ID/items/", "/commands/ID/items/"], "o prato pela balança, os extras como lançamento comum");
});

test("extras recusados aqui (nada entra, nem o prato): por quilo, quantidade inválida, variação obrigatória sem escolha, fora do catálogo", async () => {
  const r = rig();
  r.h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('suco','3','','Suco','suco','UN',900,'',1,1,'t','{\"variations\":[{\"id\":\"g\",\"name\":\"Grande\",\"cents\":300}],\"addons\":[],\"notes\":true}',NULL,'')").run();
  await C.refreshCommands(r.online);
  const weigh = (extras: unknown) => weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo", extras }, "bal-1");
  await assert.rejects(weigh([{ productId: "kilo", quantity: 1 }]), /por quilo/);
  await assert.rejects(weigh([{ productId: "cola", quantity: 0 }]), /Quantidade inválida/);
  await assert.rejects(weigh([{ productId: "cola", quantity: 1.5 }]), /Quantidade inválida/);
  await assert.rejects(weigh([{ productId: "suco", quantity: 1, options: null }]), /exige variação/);
  await assert.rejects(weigh([{ productId: "x", quantity: 1 }]), /não está mais no catálogo/);
  await assert.rejects(weigh(Array.from({ length: 31 }, () => ({ productId: "cola", quantity: 1 }))), /No máximo 30/);
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM sync_outbox").get()!.n, 0);
});

test("etiqueta: número da comanda em destaque e cabe em 32 colunas", () => {
  const t = weighingLabel({ command: "12", description: "Refeição por Kilo", grams: 1234, unitCents: 6990, at: new Date("2026-12-18T15:30:00Z") });
  assert.ok(t.split("\n").every((l) => l.length <= 34), t);
  assert.match(t, /^ +PESAGEM\n-+\nCOMANDA 12\n/);
  assert.match(t, /1,234 kg[^]*TOTAL\s+R\$\s86,26/);
});

test("cadastro da loja: tempos da Balança Rápida e produto de cada balança", async () => {
  const api = { request: async (_m: string, path: string) => {
    if (path.startsWith("/restaurants/")) return { quick_scale_command_timeout_seconds: 60, quick_scale_stability_seconds: 4 };
    if (path.startsWith("/scales/")) return { results: [{ id: "b1", restaurant: "r", name: "B", port: "COM1", protocol: "toledo", product: "kilo" }] };
    return { results: [] };
  } } as unknown as ApiClient;
  const ref = await fetchReference(api, "r", "u");
  assert.deepEqual(ref.quickScale, { commandTimeoutS: 60, stabilityS: 4 });
  assert.equal(ref.scales[0]!.productId, "kilo");
});

test("prato cancelado antes de ir à nuvem sai da fila e nada vai ao StarChef", async () => {
  const r = rig();
  await C.refreshCommands(r.online);
  await weighInto(r.c, { weighingId: W, code: "700", grams: 650, productId: "kilo" }, "bal-1");
  await C.voidItem(r.c, ID, ITEM, { reason: "prato errado", cashPassword: "" });
  assert.equal((await C.commandItems(r.c, ID)).items.length, 0);
  await r.push();
  assert.deepEqual(r.calls, []);
});
