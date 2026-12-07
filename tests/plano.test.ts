import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ApiError, OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { MIGRATIONS } from "../src/main/database/migrations.ts";
import type { Answer } from "../src/main/fiscal/communicator.ts";
import { type FiscalKit, kitVersion, saveKit } from "../src/main/fiscal/kit.ts";
import { FiscalService } from "../src/main/fiscal/service.ts";
import { openCash } from "../src/main/services/cash.ts";
import { getOrder, listOrders } from "../src/main/services/orders.ts";
import { commandItems, listCommands, refreshCommands } from "../src/main/services/commands.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { saleBody } from "../src/main/sync/body.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { decide, MAX_ATTEMPTS, UpdateGuard } from "../src/main/update/guard.ts";
import { displayText, parseDisplay } from "../src/shared/display.ts";
import { splitPart } from "../src/shared/money.ts";
import { addItem, addPayment, cleanDocument, newSale, parseSale, setService, totals, validDocument } from "../src/shared/sale.ts";

const REF = { stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] };
const base = () => addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 1000 }, "i");
const ans = (data: Record<string, unknown>, over: Partial<Answer> = {}): Answer => ({ status: 200, data, trusted: true, notSent: false, ...over });

test("dividir por pessoa fecha no centavo", () => {
  for (const [total, people] of [[1000, 3], [1, 2], [9999, 7], [100, 1]] as const) {
    let left: number = total, paid = 0;
    for (let k: number = people; k > 0 && left > 0; k--) { const p = splitPart(left, k); paid += p; left -= p; }
    assert.deepEqual([left, paid], [0, total]);
  }
  for (const bad of [0, -2, 1.5, NaN]) assert.equal(splitPart(500, bad), 500);
});

test("cliente na venda de balcão vai no envio, sem virar entrega", () => {
  const s = setService(base(), { kind: "counter", customerId: "c", customerName: "Ana", addressId: null, addressText: "" });
  assert.deepEqual(parseSale(JSON.parse(JSON.stringify(s))).service, s.service);
  const b = saleBody({ id: "v", document: null, totals: totals(s), items: s.items, payments: [], completedAt: "", service: s.service }, "R", "", REF);
  assert.deepEqual([b.order_type, b.customer], ["counter", "c"]);
});

test("visor do cliente: textos prontos, entrada estranha não quebra", () => {
  const st = (over = {}) => displayText(parseDisplay({ store: "Loja", phase: "sale", totalCents: 1500, remainingCents: 500, changeCents: 0, item: { description: "Buffet", qtyMilli: 450, unit: "KG", totalCents: 3146 }, ...over }));
  assert.match(st().detail, /0,450 KG/);
  assert.match(st({ phase: "payment" }).label, /A pagar/);
  assert.match(st({ phase: "payment", changeCents: 200, remainingCents: 0 }).label, /Troco/);
  assert.equal(st({ phase: "idle" }).value, "");
  for (const x of [null, 1, { item: 5, totalCents: -1, phase: "x" }]) assert.equal(displayText(parseDisplay(x)).item, "Seja bem-vindo");
});

const KIT = (over = {}) => ({ restaurantId: "R", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, backendSeries: [1], provider: "manual", portalUrl: "", defaultProfile: null, profiles: {}, fetchedAt: String(Math.random()),
  issuer: { cnpj: "11222333000181", ie: "1", legalName: "L", tradeName: "L", street: "R", number: "1", district: "B", city: "C", cityIbge: "3304557", uf: "RJ", zip: "20000000" }, ...over }) as FiscalKit;

test("cadastro fiscal: só mudança de conteúdo cria versão, e diz o que mudou", () => {
  const h = open(":memory:");
  assert.equal(kitVersion(h), null);
  saveKit(h, KIT());
  saveKit(h, KIT());
  assert.equal(kitVersion(h)!.version, 1);
  saveKit(h, Object.fromEntries(Object.entries(KIT()).reverse()) as unknown as FiscalKit);
  assert.equal(kitVersion(h)!.version, 1, "ordem dos campos não é mudança");
  saveKit(h, KIT({ crt: "3" }));
  saveKit(h, null);
  assert.equal(kitVersion(h)!.version, 2);
  assert.equal((h.raw.prepare("SELECT changed c FROM fiscal_kit_versions WHERE version=2").get() as { c: string }).c, "crt");
});

test("situação da SEFAZ: só com emissão ligada; resposta estranha é 'desconhecida'", async () => {
  const h = open(":memory:"), calls: string[] = [];
  let answer = ans({ online: true });
  const s = new FiscalService({ allowProduction: false, transport: { health: async () => ({ ok: false, engine: "", message: "" }), call: async (p) => { calls.push(p); return answer; } } });
  saveKit(h, KIT());
  await s.checkSefaz(h);
  assert.deepEqual([calls.length, (await s.info(h)).sefaz.state], [0, "unknown"]);
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.terminal',?,'t')").run(JSON.stringify({ enabled: true, series: 5, cscId: "1" }));
  for (const [a, want] of [[ans({ online: true }), "online"], [ans({ online: false }), "offline"], [ans({ erro: "sem_comunicacao" }, { status: 503 }), "offline"], [ans({}, { trusted: false }), "unknown"]] as const) {
    answer = a;
    await s.checkSefaz(h);
    assert.equal((await s.info(h)).sefaz.state, want);
  }
  assert.ok(calls.every((c) => c === "/v1/status-servico"));
  saveKit(h, KIT({ environment: "1" }));
  calls.length = 0;
  await s.checkSefaz(h);
  assert.equal(calls.length, 0, "desenvolvimento nunca fala com a produção");
});

test("situação da nota sem DANFE (recusada, na fila com erro, conferindo) vai ao StarChef; erro do servidor não trava; sem rede espera; espera a venda", async () => {
  type Case = { fail?: Error; status?: string; sale?: string; want: string; calls?: number; motivo?: string };
  const cases: Case[] = [{ want: "sent" }, { fail: new ApiError(400, "Envie o XML"), want: "sent" }, { fail: new ApiError(500, "Erro interno"), want: "sent" },
    { fail: new OfflineError("x"), want: "failed" }, { status: "pending", want: "sent" }, { status: "uncertain", want: "sent" },
    { sale: "pending", want: "pending", calls: 0 }, { sale: "blocked", want: "pending", calls: 0 }]; // venda recusada: espera ela ser refeita, não perde o erro
  for (const { fail, status = "rejected", sale = "sent", want, calls = 1 } of cases) {
    const h = open(":memory:"), bodies: Record<string, unknown>[] = [];
    openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
    saveReference(h, REF);
    completeSale(h, addPayment(base(), "cash", 1000, "pg"), "u");
    h.raw.prepare("UPDATE sync_outbox SET status=?").run(sale);
    h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,message,attempts,created_at,updated_at) VALUES ('d','v','65','2',5,9,'1','{}',?,'1','778 NCM inexistente',0,'t','t')").run(status);
    const cols = (h.raw.pragma("table_info(sync_outbox)") as { name: string }[]).map((c) => c.name);
    const row = h.raw.prepare("SELECT * FROM sync_outbox LIMIT 1").get() as Record<string, unknown>;
    Object.assign(row, { id: "ev", seq: 99, event_type: "fiscal_document.updated", entity_type: "fiscal_document", entity_id: "d", status: "pending", attempts: 0, payload: JSON.stringify({ status, message: "778 NCM inexistente", series: 5, number: 9 }) });
    h.raw.prepare(`INSERT INTO sync_outbox (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`).run(row);
    const api = { request: async (_m: string, p: string, b: Record<string, unknown>) => { if (p === "/invoices/register/") { bodies.push(b); if (fail) throw fail; } return {}; } } as unknown as ApiClient;
    await new CommercialSync({ current: () => ({ h, api, operatorId: "u", restaurantId: "R" }), onChange: () => {} }).run();
    const label = `${status}/${sale}/${fail?.message ?? "ok"}`;
    assert.equal((h.raw.prepare("SELECT status s FROM sync_outbox WHERE id='ev'").get() as { s: string }).s, want, label);
    assert.equal(bodies.length, calls, label);
    if (calls) assert.deepEqual(bodies[0]!.recusa, { situacao: status, motivo: "778 NCM inexistente", chave: "", serie: 5, numero: 9 }, label);
  }
});

test("consulta de pedidos: filtros, e resposta estranha não quebra", async () => {
  const paths: string[] = [];
  const api = { request: async (_m: string, p: string) => { paths.push(p); return p.includes("?") ? { results: [{ id: "x", sequence: 7, total: "12.50", payment_status: "paid", fiscal: null }, {}] } : { items: [{ product_name: "Cola", quantity: "2.000", total_price: "13.00" }], payments: "?" }; } } as unknown as ApiClient;
  const c = { h: open(":memory:"), api, operatorId: "u", restaurantId: "R" };
  const l = (await listOrders(c, { text: "ana", day: "2026-11-25", pending: true })).items;
  assert.deepEqual([l[0]!.number, l[0]!.totalCents, l.length], ["7", 1250, 2]);
  assert.match(paths[0]!, /search=ana.*opened_after=2026-11-25.*payment_pending=true/);
  await assert.rejects(listOrders(c, { day: "ontem" }), /Data/);
  await assert.rejects(getOrder(c, "../x"), /inválido/);
  const d = await getOrder(c, "dddddddd-0000-4000-8000-000000000007");
  assert.deepEqual([d.items[0]!.quantity, d.items[0]!.totalCents, d.payments], ["2", 1300, []]);
});

test("pedidos sem rede: os últimos 100 com itens, filtráveis, só para o operador que os consultou", async () => {
  const uuid = (n: number) => `dddddddd-0000-4000-8000-${String(n).padStart(12, "0")}`;
  let off = false, path = "";
  const api = { request: async (_m: string, p: string) => { if (off) throw new OfflineError("x"); path = p; return { results: Array.from({ length: 130 }, (_, n) => ({ id: uuid(n), sequence: n, customer_name: n === 5 ? "José" : "", payment_status: n === 6 ? "pending" : "paid", total: "1.00", opened_at: "2026-11-25T12:00:00-03:00", items: [{ product_name: "Cola", quantity: "1.000", total_price: "1.00" }] })) }; } } as unknown as ApiClient;
  const c = { h: open(":memory:"), api, operatorId: "u", restaurantId: "R" };
  assert.equal((await listOrders(c, {})).savedAt, null);
  assert.match(path, /page_size=100/);
  off = true;
  const all = await listOrders(c, {});
  assert.equal(all.items.length, 100);
  assert.ok(all.savedAt);
  assert.deepEqual([(await listOrders(c, { text: "jose" })).items.map((o) => o.number), (await listOrders(c, { pending: true })).items.map((o) => o.number), (await listOrders(c, { day: "2026-11-20" })).items], [["5"], ["6"], []]);
  assert.equal((await getOrder(c, uuid(5))).items[0]!.description, "Cola");
  await assert.rejects(getOrder(c, uuid(120)), /Sem conexão/);
  await assert.rejects(listOrders({ ...c, operatorId: "outro" }, {}), /Sem conexão/);
});

test("comandas sem rede: todas aparecem como no último contato, com itens, e dá para cobrar pela última cópia", async () => {
  const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "aaaaaaaa-0000-4000-8000-000000000002";
  let off = false;
  const api = { request: async (_m: string, p: string) => {
    if (off) throw new OfflineError("x");
    if (p.includes("/items/")) return { command: { id: A, number: 7, status: "occupied", pending_items: 1, pending_total: "6.50" }, items: [{ id: "i1", product: "p", product_name: "Cola", quantity: "1.000", unit_price: "6.50", total_price: "6.50", status: "pending" }] };
    return { results: [{ id: A, number: 7, code: "700", status: "occupied", pending_items: 1, pending_total: "6.50", current_table_number: "3" }, { id: B, number: 8, code: "800", status: "free" }], next: null };
  } } as unknown as ApiClient;
  const c = { h: open(":memory:"), api, operatorId: "u", restaurantId: "R" };
  await refreshCommands(c);
  off = true;
  assert.deepEqual((await listCommands(c, {})).map((x) => [x.number, x.occupied, x.totalCents, x.offline]), [["7", true, 650, true], ["8", false, 0, true]]);
  assert.deepEqual((await commandItems(c, A)).items.map((i) => [i.description, i.chargeable]), [["Cola", true]]);
});

test("volta de versão: só depois de 3 aberturas falhas, com instalador íntegro e banco intocado", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-guard-")), g = new UpdateGuard(dir), exe = join(dir, "old.exe");
  writeFileSync(exe, "antigo");
  const previous = { file: exe, sha256: createHash("sha256").update("antigo").digest("hex") };
  const fail = () => { for (let i = 0; i < MAX_ATTEMPTS; i++) assert.equal(g.boot("2.0.0"), null); };
  assert.equal(g.boot("2.0.0"), null, "sem atualização pendente");
  g.begin("1.0.0", "2.0.0", previous);
  fail();
  assert.equal(g.boot("2.0.0"), exe);
  assert.deepEqual([g.blocked(), g.read()], ["2.0.0", null]);
  g.begin("1.0.0", "2.0.0", previous);
  g.boot("2.0.0");
  g.confirm();
  fail();
  assert.equal(g.boot("2.0.0"), null, "confirmada não volta");
  g.begin("1.0.0", "2.0.0", previous);
  g.markMigrated();
  fail();
  assert.equal(g.boot("2.0.0"), null, "banco já migrado");
  g.begin("1.0.0", "2.0.0", previous);
  fail();
  writeFileSync(exe, "trocado");
  assert.equal(g.boot("2.0.0"), null, "instalador adulterado");
  g.begin("1.0.0", "2.0.0", null);
  fail();
  assert.equal(g.boot("2.0.0"), null, "sem instalador anterior");
  assert.equal(decide({ from: "1", to: "2.0.0", previous, attempts: 9, migrated: false }, "1.0.0"), "none", "instalação não aconteceu");
  writeFileSync(join(dir, "pendente.json"), "lixo");
  assert.equal(g.boot("2.0.0"), null);
  rmSync(dir, { recursive: true, force: true });
});

test("troca que não terminou (abriu a anterior): fica anotada e não é reinstalada ao abrir; some quando a nova abre", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-guard-")), g = new UpdateGuard(dir);
  g.begin("1.0.0", "2.0.0", null);
  assert.equal(g.boot("1.0.0"), null);
  assert.equal(g.swapFailed(), "2.0.0", "abriu a 1.0.0: a troca para a 2.0.0 falhou");
  assert.equal(g.read(), null);
  g.begin("1.0.0", "2.0.0", null);
  assert.equal(g.swapFailed(), "", "nova tentativa (pelo botão) limpa o aviso");
  g.boot("2.0.0");
  assert.equal(g.swapFailed(), "", "a nova abriu");
  rmSync(dir, { recursive: true, force: true });
});

test("abrir o banco informa se migrou", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-mv-")), path = join(dir, "x.sqlite");
  const a = open(path, MIGRATIONS.filter((m) => m.version <= 9));
  assert.equal(a.migratedFrom, null, "banco novo não é migração");
  a.raw.close();
  const b = open(path);
  assert.equal(b.migratedFrom, 9);
  b.raw.close();
  const c = open(path);
  assert.equal(c.migratedFrom, null);
  c.raw.close();
  rmSync(dir, { recursive: true, force: true });
});

test("nota refeita guarda a versão do cadastro com que foi refeita", () => {
  const h = open(":memory:"), s = new FiscalService({ allowProduction: false, transport: { health: async () => ({ ok: true, engine: "", message: "" }), call: async () => ans({}) } });
  openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
  saveKit(h, KIT({ defaultProfile: "p", profiles: { p: { id: "p", name: "X", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 0 } } }));
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.terminal',?,'t')").run(JSON.stringify({ enabled: true, series: 5, cscId: "1" }));
  h.raw.prepare("INSERT INTO fiscal_sequences (environment,series,next_number) VALUES ('2',5,1)").run();
  const sale = addPayment(base(), "cash", 1000, "pg");
  completeSale(h, sale, "u", (x) => s.onSale(h, x));
  const doc = () => h.raw.prepare("SELECT id, kit_version v FROM fiscal_documents").get() as { id: string; v: number };
  assert.equal(doc().v, 1);
  h.raw.prepare("UPDATE fiscal_documents SET status='rejected'").run();
  saveKit(h, KIT({ defaultProfile: "p", cscId: "2", profiles: { p: { id: "p", name: "Y", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 0 } } }));
  s.retry(h, doc().id, sale, "u");
  assert.equal(doc().v, 2);
});

test("CPF, CNPJ numérico e CNPJ alfanumérico do consumidor", () => {
  for (const ok of ["529.982.247-25", "11.222.333/0001-81", "12.ABC.345/01DE-35", "12abc34501de35"]) assert.equal(validDocument(ok), true, ok);
  for (const bad of ["52998224724", "11222333000180", "12ABC34501DE36", "12ABC34501DEX5", "11111111111", "AAAAAAAAAAAA11", "5299822472A", ""]) assert.equal(validDocument(bad), false, bad);
  assert.equal(cleanDocument("12.abc.345/01de-35"), "12ABC34501DE35");
  const s = { ...base(), document: "12ABC34501DE35" };
  assert.equal(parseSale(JSON.parse(JSON.stringify(s))).document, "12ABC34501DE35");
  const close = (saleBody({ id: "v", document: s.document, totals: totals(s), items: s.items, payments: [], completedAt: "" }, "R", "", REF) as { close: Record<string, unknown> }).close;
  assert.equal(close.fiscal_customer_cnpj, "12ABC34501DE35");
  for (const bad of ["12abc34501de35", "12ABC34501DE3", "x"]) assert.throws(() => parseSale({ ...base(), document: bad }), /documento/);
});
