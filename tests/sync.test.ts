import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, SessionExpired } from "../src/main/backend/api.ts";
import type { ApiClient } from "../src/main/backend/api.ts";
import { methodFor, saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { update } from "../src/main/fiscal/documents.ts";
import { addMovement, closeCash, openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import type { Reference } from "../src/shared/ipc.ts";
import { addItem, addPayment, newSale, setDiscount, setDocument, setSurcharge } from "../src/shared/sale.ts";

const REF: Reference = { printers: [], scales: [], stations: [{ id: "st", name: "Caixa" }], methods: [
  { id: "m-vou", name: "Voucher", type: "voucher", reference: true }, { id: "m-cash", name: "Dinheiro", type: "cash", reference: false },
  { id: "m-cred-ref", name: "Cartão de Crédito", type: "card", reference: true }, { id: "m-cred", name: "Cartao de credito", type: "card", reference: false },
  { id: "m-deb", name: "Cartão de Débito", type: "card", reference: false }, { id: "m-pix", name: "PIX", type: "pix", reference: true }] };

type Call = { method: string; path: string; body: Record<string, unknown>; key?: string };
function rig() {
  const h = open(":memory:"), calls: Call[] = [], clock = { t: Date.parse("2026-11-24T15:00:00Z") }, op = { id: "u1" };
  saveReference(h, REF);
  const b = { fail: null as null | ((c: Call) => Error | null), openStatus: "open", remoteStatus: "open", total: "", paid: "paid", current: null as Record<string, unknown> | null };
  const api = { request: async (method: string, path: string, body: Record<string, unknown>, key?: string) => {
    const c = { method, path, body, key };
    calls.push(c);
    const e = b.fail?.(c);
    if (e) throw e;
    if (path === "/cash-register/open/") return { id: "rc1", status: b.openStatus, cash_station: body.cash_station };
    if (path.startsWith("/cash-register/current/")) { if (b.current) return b.current; throw new ApiError(404, "nada"); }
    if (path === "/orders/submit/") return { order: { sequence: 77, total: b.total || body.expected_total, payment_status: b.paid } };
    return { id: "rc1", status: b.remoteStatus };
  } } as unknown as ApiClient;
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: op.id, restaurantId: "R" }), onChange: () => {}, now: () => clock.t });
  const status = () => h.raw.prepare("SELECT event_type t, status s FROM sync_outbox ORDER BY seq").all().map((r) => `${(r as { t: string }).t}:${(r as { s: string }).s}`);
  const reason = () => (h.raw.prepare("SELECT failure_reason r FROM sync_outbox WHERE failure_reason IS NOT NULL ORDER BY seq LIMIT 1").get() as { r: string } | undefined)?.r ?? "";
  const run = async (ms = 0) => { clock.t += ms; await sync.run(); };
  const cash = () => openCash(h, { openingCents: 10000, stationId: "st", operatorId: op.id });
  const sell = (id = "v1") => completeSale(h, addPayment(addItem(newSale(id), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, qtyMilli: 2000 }, `${id}i`), "cash", 2000, `${id}p`), op.id);
  return { h, b, calls, sync, run, status, reason, cash, sell, op };
}

test("forma de pagamento: tipo, subtipo no nome e sem exigir referência", () => {
  assert.deepEqual((["cash", "pix", "credit", "debit"] as const).map((m) => methodFor(REF, m)), ["m-cash", "m-pix", "m-cred", "m-deb"]);
  assert.equal(methodFor({ ...REF, methods: [{ id: "c", name: "Cartão", type: "card", reference: false }] }, "debit"), "c");
  assert.equal(methodFor({ ...REF, methods: [{ id: "c", name: "Crédito", type: "card", reference: false }] }, "debit"), null);
});

test("caixa, venda, sangria e fechamento: o caixa em ordem (a venda em paralelo), com chave idempotente e UUIDs daqui", async () => {
  const r = rig();
  r.cash();
  r.sell();
  addMovement(r.h, { kind: "withdrawal", amountCents: 500, reason: "troco", operatorId: "u1" });
  closeCash(r.h, { countedCents: 10800, operatorId: "u1" });
  await r.run();
  // pista do caixa em ordem; a venda espera a abertura e vai na mesma passada, antes do fechamento
  assert.deepEqual(r.calls.map((c) => c.path), ["/cash-register/open/", "/cash-register/rc1/withdrawal/", "/orders/submit/", "/cash-register/rc1/close/"]);
  assert.ok(r.status().every((s) => s.endsWith(":sent")));
  assert.deepEqual(r.calls[0]!.body, { cash_station: "st", opening_amount: "100.00" });
  for (const i of [0, 1, 3]) assert.match(r.calls[i]!.key!, /^[0-9a-f-]{36}$/);
  const b = r.calls[2]!.body as { id: string; items: unknown[]; payments: Record<string, unknown>[]; close: unknown; expected_total: string; order_type: string };
  assert.deepEqual([b.id, b.order_type, b.expected_total, b.items, b.close], ["v1", "counter", "13.00", [{ id: "v1i", product: "p", quantity: "2" }], { discount: "0.00", service_fee_enabled: false }]);
  assert.deepEqual([b.payments[0]!.id, b.payments[0]!.amount, b.payments[0]!.payment_method, b.payments[0]!.cash_register], ["v1p", "20.00", "m-cash", "rc1"]);
  assert.deepEqual(r.calls[3]!.body, { actual_amount: "108.00" });
  await r.run(1e9);
  assert.equal(r.calls.length, 4, "enviado não é reenviado");
});

test("peso, desconto, acréscimo, CPF e cartão no corpo da venda; item cancelado não vai", async () => {
  const r = rig();
  r.cash();
  let s = addItem(newSale("v"), { productId: "k", code: "K", description: "Kilo", unit: "KG", unitCents: 6990, qtyMilli: 450 }, "i1");
  s = addItem(s, { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i2");
  s = addItem(s, { productId: "p2", code: "2", description: "Água", unit: "UN", unitCents: 650 }, "i3");
  s = { ...s, items: s.items.map((i) => (i.id === "i3" ? { ...i, cancelled: true } : i)) };
  s = setDocument(setSurcharge(setDiscount(s, "i1", 46), "i2", 50), "52998224725");
  s = addPayment(s, "debit", 3800, "pg");
  completeSale(r.h, s, "u1");
  await r.run();
  const b = r.calls[1]!.body as { items: unknown; close: unknown; payments: Record<string, unknown>[] };
  assert.deepEqual(b.items, [{ id: "i1", product: "k", weight_kg: "0.450" }, { id: "i2", product: "p", quantity: "1" }]);
  assert.deepEqual(b.close, { discount: "0.46", service_fee_enabled: true, service_fee: "0.50", fiscal_customer_cpf: "52998224725" });
  assert.deepEqual([b.payments[0]!.card_subtype, b.payments[0]!.payment_method], ["debit", "m-deb"]);
});

test("sem rede: para, espera e retoma sem duplicar; nada é perdido", async () => {
  const r = rig();
  r.cash();
  r.sell();
  r.b.fail = () => new OfflineError("Servidor sem resposta.");
  await r.run();
  assert.deepEqual([r.calls.length, r.status()], [1, ["cash.opened:failed", "sale.completed:pending"]]);
  await r.run(1000);
  assert.equal(r.calls.length, 1, "respeita o recuo; a venda espera a abertura sem chamar o servidor");
  r.b.fail = null;
  await r.run(600_000);
  await r.run(600_000);
  assert.ok(r.status().every((s) => s.endsWith(":sent")), String(r.status()));
});

test("queda no meio do envio ('sending'): reenvia a mesma operação com a mesma chave e o mesmo UUID", async () => {
  const r = rig();
  r.cash();
  await r.run();
  const key = r.calls[0]!.key;
  r.h.raw.prepare("UPDATE sync_outbox SET status='sending'").run();
  await r.run();
  assert.equal(r.calls[1]!.key, key);
});

test("recusa do servidor bloqueia com o motivo, não repete sozinha e não trava as outras vendas", async () => {
  const r = rig();
  r.cash();
  r.sell("v1");
  r.sell("v2");
  r.b.fail = (c) => (c.body?.id === "v1" ? new ApiError(409, "O total mudou: a tela mostrou R$ 13,00") : null);
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:blocked", "sale.completed:sent"]);
  assert.match(r.reason(), /total mudou/);
  const n = r.calls.length;
  await r.run(1e9);
  assert.equal(r.calls.length, n);
  assert.deepEqual(r.sync.counts(r.h), { pending: 0, blocked: 1 });
  r.b.fail = null;
  r.sync.retry(r.h, r.sync.list(r.h)[0]!.id, "u1");
  await r.run();
  assert.deepEqual(r.sync.counts(r.h), { pending: 0, blocked: 0 });
});

test("500 numa operação não impede as seguintes; 503 para a fila", async () => {
  for (const [code, sent] of [[500, true], [503, false]] as const) {
    const r = rig();
    r.cash();
    await r.run();
    r.sell("v1");
    r.sell("v2");
    r.b.fail = (c) => (c.body?.id === "v1" ? new OfflineError("x", code) : null);
    await r.run();
    assert.equal(r.status()[2], `sale.completed:${sent ? "sent" : "pending"}`);
  }
});

test("fechamento espera as vendas que ainda vão; a recusada não trava o caixa", async () => {
  const r = rig();
  r.cash();
  r.sell("v1");
  r.sell("v2");
  closeCash(r.h, { countedCents: 11300, operatorId: "u1" });
  // v2 ainda no caminho (500): o fechamento espera
  r.b.fail = (c) => (c.body?.id === "v1" ? new ApiError(400, "preço mudou") : c.body?.id === "v2" ? new OfflineError("x", 500) : null);
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:blocked", "sale.completed:failed", "cash.closed:pending"]);
  assert.match(r.sync.list(r.h).find((i) => i.type === "cash.closed")!.reason!, /Fechamento espera \d operação/);
  assert.ok(!r.calls.some((c) => c.path.endsWith("/close/")));
  // v2 chegou: o caixa fecha mesmo com a v1 recusada, que fica para o operador reenviar
  r.b.fail = (c) => (c.body?.id === "v1" ? new ApiError(400, "preço mudou") : null);
  await r.run(1e9);
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:blocked", "sale.completed:sent", "cash.closed:sent"]);
});

test("abertura que espera gerente: as vendas aguardam, sem bloquear, e seguem depois da aprovação", async () => {
  const r = rig();
  r.b.openStatus = r.b.remoteStatus = "pending_approval";
  r.cash();
  r.sell();
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:pending"]);
  assert.match(r.reason(), /aprovação do gerente/);
  r.b.remoteStatus = "open";
  await r.run(60_000);
  assert.ok(r.status().every((s) => s.endsWith(":sent")));
});

test("409 na abertura: adota o caixa se for deste operador/estação; de outro, bloqueia", async () => {
  for (const [current, expected] of [[{ id: "rc9", status: "open", cash_station: "st" }, "sent"], [{ id: "rc9", status: "open", cash_station: "outra" }, "blocked"], [null, "blocked"]] as const) {
    const r = rig();
    r.b.current = current;
    r.b.fail = (c) => (c.path === "/cash-register/open/" ? new ApiError(409, "Caixa ocupado por João") : null);
    r.cash();
    await r.run();
    assert.equal(r.status()[0], `cash.opened:${expected}`);
    if (expected === "blocked") assert.match(r.reason(), /ocupado por João/);
    else assert.equal((r.h.raw.prepare("SELECT remote_id r FROM cash_sessions").get() as { r: string }).r, "rc9");
  }
});

test("eventos de outro operador não são enviados com o login deste", async () => {
  const r = rig();
  r.cash();
  r.sell();
  r.op.id = "u2";
  await r.run();
  assert.equal(r.calls.length, 0);
  r.op.id = "u1";
  await r.run();
  assert.equal(r.calls.length, 2);
});

test("sessão vencida para a fila sem bloquear nada", async () => {
  const r = rig();
  r.cash();
  r.b.fail = () => new SessionExpired("x");
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:pending"]);
});

test("total ou pagamento diferente no StarChef não passa por enviado", async () => {
  for (const set of [(b: ReturnType<typeof rig>["b"]) => { b.total = "12.99"; }, (b: ReturnType<typeof rig>["b"]) => { b.paid = "partial"; }]) {
    const r = rig();
    set(r.b);
    r.cash();
    r.sell();
    await r.run();
    assert.equal(r.status()[1], "sale.completed:blocked");
    assert.match(r.reason(), /Confira o pedido 77/);
  }
});

function note(r: ReturnType<typeof rig>, status: string, xml: string | null) {
  r.h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,xml,message,attempts,created_at,updated_at) VALUES ('d','v1','65','2',50,7,'1','','pending','1',NULL,'',0,'t','t')").run();
  update(r.h, "d", { status: status as "authorized", xml }, true);
}

test("nota pronta: espera a venda, manda o XML uma vez e acompanha contingência → autorizada", async () => {
  const r = rig();
  r.cash();
  r.sell();
  note(r, "contingency", "<assinada/>");
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new ApiError(409, "preço") : null);
  await r.run();
  assert.equal(r.status()[2], "fiscal_document.updated:pending", "venda recusada segura a nota, sem bloquear");
  r.b.fail = null;
  r.sync.retry(r.h, r.sync.list(r.h).find((x) => x.status === "blocked")!.id, "u1");
  await r.run(60_000);
  const sent = () => r.calls.filter((c) => c.path === "/invoices/register/").map((c) => c.body);
  assert.deepEqual(sent(), [{ order: "v1", xml: "<assinada/>" }]);
  update(r.h, "d", { status: "authorized", xml: "<nfeProc/>" }, true);
  await r.run();
  await r.run(1e9);
  assert.deepEqual(sent().map((x) => x.xml), ["<assinada/>", "<nfeProc/>"]);
  assert.deepEqual(r.sync.counts(r.h), { pending: 0, blocked: 0 });
});

test("servidor sem a rota (405) espera atualizar; nota sem XML é avisada; recusada não é enviada", async () => {
  for (const [status, xml, fail, expected] of [["authorized", "<x/>", 405, "pending"], ["authorized", null, 0, "blocked"], ["rejected", null, 0, "sent"], ["authorized", "<x/>", 409, "blocked"]] as const) {
    const r = rig();
    r.cash();
    r.sell();
    note(r, status, xml);
    r.b.fail = (c) => (fail && c.path === "/invoices/register/" ? new ApiError(fail, "recusa") : null);
    await r.run();
    assert.equal(r.status()[2], `fiscal_document.updated:${expected}`);
  }
});

test("desconto sem gerente é recusado na hora da venda, não depois", () => {
  const r = rig();
  r.cash();
  const s = addPayment(setDiscount(addItem(newSale("v"), { productId: "p", code: "1", description: "C", unit: "UN", unitCents: 650 }, "i"), "i", 50), "cash", 600, "p");
  assert.throws(() => completeSale(r.h, s, "u1", undefined, false), /gerente/);
  assert.equal(completeSale(r.h, s, "u1", undefined, true).number, 1);
});

test("Enviar agora: fura a vez na fila dela, tenta já (até a recusada) e não pula o que o caixa precisa", async () => {
  const r = rig();
  r.cash();
  await r.run();
  r.sell("v1");
  r.sell("v2");
  r.sell("v3");
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new OfflineError("x", 503) : null); // sem rede para vendas
  await r.run();
  const id = (sale: string) => (r.h.raw.prepare("SELECT id FROM sync_outbox WHERE entity_id=?").get(sale) as { id: string }).id;
  r.sync.prioritize(r.h, id("v3"), "u1");
  r.sync.prioritize(r.h, id("v2"), "u1");
  assert.deepEqual(r.sync.list(r.h).filter((i) => i.priority).length, 2);
  r.b.fail = null;
  const before = r.calls.length;
  await r.run(); // sem esperar o intervalo: as pedidas vão já, a última pedida primeiro
  assert.deepEqual(r.calls.slice(before).map((c) => c.body.id), ["v2", "v3"]);
  assert.ok(!r.sync.list(r.h).some((i) => i.priority), "enviada não fica com a marca");
  assert.throws(() => r.sync.prioritize(r.h, id("v2"), "u1"), /não está esperando/);
});

test("Refazer a venda recusada porque o produto mudou: cadastro de agora, mesmo valor cobrado (diferença vira acréscimo ou desconto)", async () => {
  const r = rig();
  r.cash();
  await r.run();
  const product = (id: string, name: string, unit: string, cents: number) => r.h.raw.prepare("INSERT OR REPLACE INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES (?,?,'',?,?,?,?,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')").run(id, id, name, name, unit, cents);
  let s = addItem(newSale("v1"), { productId: "m", code: "m", description: "Morango", unit: "KG", unitCents: 3000, qtyMilli: 350 }, "i1");
  s = addItem(s, { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, qtyMilli: 2000 }, "i2");
  completeSale(r.h, addPayment(s, "cash", 2350, "pg"), "u1"); // 10,50 + 13,00
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new ApiError(400, "Produto 'morango' e vendido por unidade e nao aceita peso.") : null);
  await r.run();
  const id = (r.h.raw.prepare("SELECT id FROM sync_outbox WHERE entity_id='v1'").get() as { id: string }).id;
  assert.throws(() => r.sync.redo(r.h, id, "u1"), /não está mais no cadastro/, "produto fora do cadastro daqui");
  product("m", "Morango", "UN", 600);
  product("p", "Cola", "UN", 700);
  const text = r.sync.redo(r.h, id, "u1");
  assert.match(text, /Morango: 0.35 kg → 1 un; Morango: R\$ 30,00 → R\$ 6,00; Cola: R\$ 6,50 → R\$ 7,00; acréscimo de R\$ 3,50/);
  r.b.fail = null;
  await r.run();
  const body = r.calls.at(-1)!.body as { items: Record<string, unknown>[]; close: Record<string, unknown>; expected_total: string };
  assert.deepEqual(body.items.map((i) => [i.product, i.quantity, i.weight_kg]), [["m", "1", undefined], ["p", "2", undefined]]);
  assert.deepEqual([body.expected_total, body.close.service_fee, body.close.discount], ["23.50", "3.50", "0.00"], "o StarChef registra o que o cliente pagou");
  assert.ok(r.status().every((x) => x.endsWith(":sent")));
  assert.throws(() => r.sync.redo(r.h, id, "u1"), /Só a venda recusada/);

  // ficou mais caro: a diferença vai como desconto
  completeSale(r.h, addPayment(addItem(newSale("v2"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "j"), "cash", 650, "pg2"), "u1");
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new ApiError(409, "O total mudou") : null);
  await r.run();
  const id2 = (r.h.raw.prepare("SELECT id FROM sync_outbox WHERE entity_id='v2'").get() as { id: string }).id;
  assert.match(r.sync.redo(r.h, id2, "u1"), /desconto de R\$ 0,50/);
  r.b.fail = null;
  await r.run();
  const b2 = r.calls.at(-1)!.body as { close: Record<string, unknown>; expected_total: string };
  assert.deepEqual([b2.expected_total, b2.close.discount], ["6.50", "0.50"]);
});
