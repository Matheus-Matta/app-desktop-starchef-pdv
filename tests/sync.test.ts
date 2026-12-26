import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, SessionExpired } from "../src/main/backend/api.ts";
import type { ApiClient } from "../src/main/backend/api.ts";
import { methodFor, payable, saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { update } from "../src/main/fiscal/documents.ts";
import { addMovement, closeCash, openCash } from "../src/main/services/cash.ts";
import { enqueue, type Q } from "../src/main/services/common.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import type { Reference } from "../src/shared/ipc.ts";
import { addItem, addPayment, newSale, setDiscount, setDocument, setSurcharge } from "../src/shared/sale.ts";

const REF: Reference = { printers: [], scales: [], stations: [{ id: "st", name: "Caixa" }], methods: [
  { id: "m-vou", name: "Voucher", type: "voucher", reference: true }, { id: "m-cash", name: "Dinheiro", type: "cash", reference: false },
  { id: "m-cred-ref", name: "Cartão de Crédito", type: "card", reference: true }, { id: "m-cred", name: "Cartao de credito", type: "card", reference: false },
  { id: "m-deb", name: "Cartão de Débito", type: "card", reference: false }, { id: "m-pix", name: "PIX", type: "pix", reference: true }] };

type Call = { method: string; path: string; body: Record<string, unknown>; key?: string };
function rig(signed = false) {
  const h = open(":memory:"), calls: Call[] = [], clock = { t: Date.parse("2026-11-24T15:00:00Z") }, op = { id: "u1" };
  saveReference(h, REF);
  const b = { fail: null as null | ((c: Call) => Error | null), openStatus: "open", remoteStatus: "open", total: "", paid: "paid", current: null as Record<string, unknown> | null, methods: [] as Record<string, unknown>[] };
  const api = { request: async (method: string, path: string, body: Record<string, unknown>, key?: string) => {
    const c = { method, path, body, key };
    calls.push(c);
    const e = b.fail?.(c);
    if (e) throw e;
    if (path.startsWith("/payments/methods/")) return { results: b.methods };
    if (path === "/cash-register/open/") return { id: "rc1", status: b.openStatus, cash_station: body.cash_station };
    if (path.startsWith("/cash-register/current/")) { if (b.current) return b.current; throw new ApiError(404, "nada"); }
    if (path === "/orders/submit/") return { order: { sequence: 77, total: b.total || body.expected_total, payment_status: b.paid } };
    return { id: "rc1", status: b.remoteStatus };
  } } as unknown as ApiClient;
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: op.id, restaurantId: "R" }), onChange: () => {}, now: () => clock.t,
    ...(signed ? { sign: async () => ({ chave: "k", valor: "v" }) } : {}) });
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
  assert.deepEqual([b.id, b.order_type, b.expected_total, b.items, b.close], ["v1", "counter", "13.00", [{ id: "v1i", product: "p", quantity: "2", unit_price: "6.50" }], { discount: "0.00", service_fee_enabled: false }]);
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
  assert.deepEqual(b.items, [{ id: "i1", product: "k", weight_kg: "0.450", unit_price: "69.90" }, { id: "i2", product: "p", quantity: "1", unit_price: "6.50" }]);
  assert.equal((r.calls[1]!.body as { precos_do_terminal?: boolean }).precos_do_terminal, true, "venda paga aqui: vale o preço cobrado");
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

test("comanda cobrada depois de cancelar um item dela sem rede: a venda espera o cancelamento chegar (lá o item ainda está)", async () => {
  const r = rig();
  r.cash();
  const card = "dddddddd-0000-4000-8000-000000000007";
  enqueue(r.h.db as unknown as Q, { eventType: "command.void", entityType: "command", entityId: card, operatorId: "u1", payload: { itemId: "x", reason: "errado" } });
  completeSale(r.h, addPayment(addItem(newSale("v1"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650, command: { id: card, itemId: "ci", label: "7" } }, "i"), "cash", 650, "pg"), "u1");
  r.b.fail = (c) => (c.path.endsWith("/void/") ? new OfflineError("x", 500) : null);
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "command.void:failed", "sale.completed:pending"]);
  assert.match(r.sync.list(r.h).find((i) => i.type === "sale.completed")!.reason!, /cancelamento/);
  assert.ok(!r.calls.some((c) => c.path === "/orders/submit/"));
  r.b.fail = null;
  await r.run(1e9);
  await r.run(1e9);
  assert.deepEqual(r.status(), ["cash.opened:sent", "command.void:sent", "sale.completed:sent"]);
});

test("fechamento espera o cancelamento de item feito antes dele (sem senha, só vale com o caixa aberto lá)", async () => {
  const r = rig();
  r.cash();
  enqueue(r.h.db as unknown as Q, { eventType: "table.void", entityType: "table_order", entityId: "aaaaaaaa-0000-4000-8000-000000000077", operatorId: "u1", payload: { itemId: "i1", reason: "errado" } });
  closeCash(r.h, { countedCents: 0, operatorId: "u1" });
  r.b.fail = (c) => (c.path.endsWith("/void/") ? new OfflineError("x", 500) : null);
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "table.void:failed", "cash.closed:pending"]);
  assert.match(r.sync.list(r.h).find((i) => i.type === "cash.closed")!.reason!, /cancelamentos de item/);
  assert.ok(!r.calls.some((c) => c.path.endsWith("/close/")));
  r.b.fail = null;
  await r.run(1e9);
  assert.deepEqual(r.status(), ["cash.opened:sent", "table.void:sent", "cash.closed:sent"]);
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

/** Turno de u1: a abertura chegou, a venda ficou sem rede e o caixa fechou aqui. Depois entra u2 neste PDV. */
async function lateSale(signed: boolean) {
  const r = rig(signed);
  r.cash();
  await r.run();
  r.sell("v1");
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new OfflineError("Servidor sem resposta.") : null);
  await r.run();
  closeCash(r.h, { countedCents: 11300, operatorId: "u1" });
  r.b.fail = null;
  r.op.id = "u2";
  return r;
}
const submits = (r: ReturnType<typeof rig>) => r.calls.filter((c) => c.path === "/orders/submit/");

test("venda de turno já fechado vai no turno dela com quem estiver logado (assinada pelo terminal)", async () => {
  const r = await lateSale(true);
  const item = r.sync.page(r.h).items.find((i) => i.type === "sale.completed")!;
  assert.deepEqual([item.late, item.move], [true, false], "vai sozinha: sem \"Enviar no caixa aberto\"");
  const before = submits(r).length;
  await r.run(1e9);
  const sent = submits(r).slice(before);
  assert.equal(sent.length, 1);
  assert.equal((sent[0]!.body.payments as { cash_register: string }[])[0]!.cash_register, "rc1", "no turno em que foi feita");
  assert.ok(sent[0]!.body.assinatura, "assinada pelo terminal");
  // o fechamento é de u1: continua esperando ele
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:sent", "cash.closed:pending"]);
});

test("venda de turno já fechado: sem assinatura neste PDV, continua esperando o operador dela", async () => {
  const r = await lateSale(false);
  const before = submits(r).length;
  await r.run(1e9);
  assert.equal(submits(r).length, before);
});

test("venda de outro operador recusada no turno dela (StarChef antigo) não muda de gaveta sozinha", async () => {
  const r = await lateSale(true);
  r.cash(); // u2 abre o caixa dele
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new ApiError(400, "A sessão de caixa usada neste pagamento não está mais aberta para este operador.") : null);
  await r.run(1e9);
  const row = r.h.raw.prepare("SELECT status s, failure_reason f, operator_id o, json_extract(payload,'$.cashSessionId') c FROM sync_outbox WHERE event_type='sale.completed'").get() as { s: string; f: string; o: string; c: string };
  const own = (r.h.raw.prepare("SELECT id FROM cash_sessions WHERE operator_id='u1'").get() as { id: string }).id;
  assert.deepEqual([row.s, row.o, row.c], ["blocked", "u1", own]);
  assert.match(row.f, /turno em que ela foi feita.*3\.2\.20/);
  assert.equal(r.sync.page(r.h).items.find((i) => i.type === "sale.completed")!.move, true, "quem decide usa \"Enviar no caixa aberto\"");
});

test("sessão vencida para a fila sem bloquear nada", async () => {
  const r = rig();
  r.cash();
  r.b.fail = () => new SessionExpired("x");
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:pending"]);
});

test("pagamento incompleto no StarChef não passa por enviado; pago com outro total (venda assinada) é enviada, com registro", async () => {
  const r = rig();
  r.b.paid = "partial";
  r.cash();
  r.sell();
  await r.run();
  assert.equal(r.status()[1], "sale.completed:blocked");
  assert.match(r.reason(), /Confira o pedido 77/);
  // A venda existe e está paga lá: reenviar não mudaria nada, e "Recusada" para sempre seria mentira.
  const s = rig();
  s.b.total = "12.99";
  s.cash();
  s.sell();
  await s.run();
  assert.equal(s.status()[1], "sale.completed:sent");
  const a = s.h.raw.prepare("SELECT detail FROM audit_logs WHERE action='sale.total_diverged'").get() as { detail: string } | undefined;
  assert.match(a?.detail ?? "", /StarChef R\$ 12\.99, aqui R\$ 13\.00 \(pedido 77\)/);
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
  assert.match(text, /Morango: 0,350 kg → 1 un; Morango: R\$ 30,00 → R\$ 6,00; Cola: R\$ 6,50 → R\$ 7,00; acréscimo de R\$ 3,50/);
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

test("F9 em páginas, pela data: pendentes, enviadas ou todas; mais recentes ou mais antigas primeiro", async () => {
  const r = rig();
  r.cash();
  for (let i = 0; i < 130; i++) {
    r.sell(`v${String(i).padStart(3, "0")}`);
    r.h.raw.prepare("UPDATE sync_outbox SET created_at=? WHERE entity_id=?").run(new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), `v${String(i).padStart(3, "0")}`);
  }
  const all = r.sync.page(r.h, { filter: "open", pageSize: 50 });
  assert.deepEqual([all.total, all.pages, all.items.length], [131, 3, 50], "mais de 100: todas aparecem, em páginas");
  const last = r.sync.page(r.h, { filter: "open", pageSize: 50, page: 3 });
  assert.equal(last.items.length, 31);
  const newest = r.sync.page(r.h, { filter: "all", order: "newest", pageSize: 10 }).items.map((i) => i.createdAt);
  assert.deepEqual(newest, [...newest].sort().reverse());
  const oldest = r.sync.page(r.h, { filter: "all", order: "oldest", pageSize: 10 }).items;
  assert.equal(oldest[0]!.createdAt, "2026-12-01T00:00:00.000Z");
  assert.equal(r.sync.page(r.h, { page: 99, pageSize: 50 }).page, 3, "página além da última vira a última");
  await r.run();
  assert.equal(r.sync.page(r.h, { filter: "open" }).total, 0);
  assert.equal(r.sync.page(r.h, { filter: "sent" }).total, 131);
});

test("venda presa num caixa já fechado: 'Enviar no caixa aberto' manda no turno de agora sem mexer na venda daqui", async () => {
  const r = rig();
  const first = r.cash();
  r.sell("v1");
  r.sell("v2");
  r.b.fail = (c) => (c.body?.id === "v1" ? new ApiError(400, "preço mudou") : null);
  await r.run();
  closeCash(r.h, { countedCents: 12600, operatorId: "u1" });
  await r.run(1e9);
  // agora o StarChef recusa a venda: o caixa dela fechou lá
  r.b.fail = (c) => ((c.body?.payments as { cash_register?: string }[] | undefined)?.[0]?.cash_register === "rc1" ? new ApiError(400, "A sessão de caixa usada neste pagamento não está mais aberta para este operador.") : null);
  const v1 = () => r.sync.page(r.h, { filter: "open" }).items.find((i) => i.type === "sale.completed")!;
  assert.equal(v1().move, false, "sem caixa aberto, não há para onde ir");
  assert.throws(() => r.sync.moveToOpenCash(r.h, v1().id, "u1"), /Abra o caixa/);
  const second = r.cash();
  assert.notEqual(second.id, first.id);
  assert.equal(v1().move, true);
  r.b.fail = (c) => (c.path === "/cash-register/open/" ? null : (c.body?.payments as { cash_register?: string }[] | undefined)?.[0]?.cash_register === "rc1" && c.body?.id === "v1" ? new ApiError(400, "não está mais aberta") : null);
  assert.match(r.sync.moveToOpenCash(r.h, v1().id, "u1"), /vai no caixa aberto/);
  const sent = JSON.parse((r.h.raw.prepare("SELECT payload FROM sync_outbox WHERE entity_id='v1'").get() as { payload: string }).payload) as { cashSessionId: string };
  assert.equal(sent.cashSessionId, second.id);
  assert.equal((r.h.raw.prepare("SELECT cash_session_id c FROM sales WHERE id='v1'").get() as { c: string }).c, first.id, "a venda daqui continua no turno dela");
  r.b.fail = null;
  await r.run(1e9);
  assert.equal(r.sync.page(r.h, { filter: "open" }).total, 0);
  assert.ok(r.h.raw.prepare("SELECT 1 FROM audit_logs WHERE action='sync.move_cash'").get());
});

test("abertura recusada: a venda diz o motivo (não espera calada); reenviada a abertura, quem dependia volta sozinho", async () => {
  const r = rig();
  const c = r.cash();
  r.sell("v1");
  r.b.fail = (x) => (x.path === "/cash-register/open/" ? new ApiError(400, "Estação inativa.") : null);
  await r.run();
  await r.run(30_000); // a venda corre junto da abertura: na passada seguinte já sabe que ela foi recusada
  assert.deepEqual(r.status(), ["cash.opened:blocked", "sale.completed:blocked"]);
  assert.match(r.sync.page(r.h, { filter: "open" }).items.find((i) => i.type === "sale.completed")!.reason!, /abertura deste caixa foi recusada.*Estação inativa/);
  r.b.fail = null;
  r.sync.retry(r.h, r.sync.page(r.h).items.find((i) => i.type === "cash.opened")!.id, "u1");
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:sent"]);
  assert.ok(c.id);
});

test("caixa que nunca abriu no StarChef e já fechou aqui: vendas no caixa aberto e as operações dele descartadas", async () => {
  const r = rig();
  r.cash();
  r.sell("v1");
  r.b.fail = (x) => (x.path === "/cash-register/open/" ? new ApiError(400, "Estação inativa.") : null);
  await r.run();
  closeCash(r.h, { countedCents: 11300, operatorId: "u1" });
  await r.run(1e9);
  assert.deepEqual(r.status(), ["cash.opened:blocked", "sale.completed:blocked", "cash.closed:blocked"]);
  const opening = () => r.sync.page(r.h, { order: "oldest" }).items.find((i) => i.type === "cash.opened")!.id;
  assert.throws(() => r.sync.discard(r.h, opening(), "u1"), /1 venda\(s\) por enviar/);
  r.b.fail = null;
  r.cash();
  r.sync.moveToOpenCash(r.h, r.sync.page(r.h).items.find((i) => i.type === "sale.completed")!.id, "u1");
  await r.run(1e9);
  r.sync.discard(r.h, opening(), "u1");
  r.sync.discard(r.h, r.sync.page(r.h).items.find((i) => i.type === "cash.closed" && i.status === "blocked")!.id, "u1");
  assert.deepEqual(r.sync.counts(r.h), { pending: 0, blocked: 0 });
});

test("voucher cadastrado com outro tipo: vale o nome (Vale refeição, Ticket...); sem nada parecido, não inventa", () => {
  const only = (methods: Reference["methods"]) => methodFor({ ...REF, methods }, "voucher");
  assert.equal(only([{ id: "o", name: "Vale Refeição", type: "other", reference: false }, { id: "c", name: "Dinheiro", type: "cash", reference: false }]), "o");
  assert.equal(only([{ id: "t", name: "Ticket", type: "card", reference: false }]), "t");
  assert.equal(only([{ id: "v", name: "Voucher", type: "voucher", reference: false }, { id: "o", name: "Vale", type: "other", reference: false }]), "v", "o tipo certo vem antes");
  assert.equal(only([{ id: "x", name: "Avaliação", type: "other", reference: false }, { id: "c", name: "Cartão de crédito", type: "card", reference: false }]), null);
});

const voucherSale = (r: ReturnType<typeof rig>, id: string) => completeSale(r.h, addPayment(addItem(newSale(id), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, `${id}i`), "voucher", 650, `${id}p`), "u1");

test("voucher que não estava no cadastro guardado (criado depois do login): baixa as formas e envia, sem recusar", async () => {
  const r = rig();
  r.b.methods = [{ id: "m-vr", name: "Voucher Refeição", method_type: "voucher", restaurant: "R" }, { id: "m-cash", name: "Dinheiro", method_type: "cash", restaurant: "R" }];
  r.cash();
  voucherSale(r, "v1");
  // depois da venda, o cadastro guardado ficou sem o voucher (o id mudou lá)
  saveReference(r.h, { ...REF, methods: REF.methods.filter((m) => m.type !== "voucher") });
  await r.run();
  assert.ok(r.status().every((s) => s.endsWith(":sent")), String(r.status()));
  const sale = r.calls.find((c) => c.path === "/orders/submit/")!.body as { payments: { payment_method: string }[] };
  assert.equal(sale.payments[0]!.payment_method, "m-vr");
});

test("voucher com id velho (apagado e recriado no StarChef): baixa as formas e reenvia uma vez com o id de agora", async () => {
  const r = rig();
  r.b.methods = [{ id: "m-vou-novo", name: "Voucher", method_type: "voucher", restaurant: "R" }];
  r.b.fail = (c) => (c.path === "/orders/submit/" && (c.body.payments as { payment_method: string }[])[0]?.payment_method === "m-vou" ? new ApiError(400, "Forma de pagamento inválida, inativa ou de outro restaurante.") : null);
  r.cash();
  voucherSale(r, "v1");
  await r.run();
  assert.ok(r.status().every((s) => s.endsWith(":sent")), String(r.status()));
  assert.deepEqual(r.calls.filter((c) => c.path === "/orders/submit/").map((c) => (c.body.payments as { payment_method: string }[])[0]!.payment_method), ["m-vou", "m-vou-novo"]);
});

test("sem voucher nem no StarChef: recusa dizendo o que cadastrar", async () => {
  const r = rig();
  r.cash();
  voucherSale(r, "v1"); // venda feita antes (o voucher saiu do StarChef depois)
  saveReference(r.h, { ...REF, methods: REF.methods.filter((m) => m.type !== "voucher") });
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:blocked"]);
  assert.match(r.reason(), /tipo Voucher \(ou uma "Outros", do tipo Outro\) vinculada a este restaurante/);
});

test("Reenviar tudo: recusadas e sem conexão voltam à fila e vão da mais antiga para a mais nova", async () => {
  const r = rig();
  r.cash();
  for (const id of ["v1", "v2", "v3"]) r.sell(id);
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new ApiError(409, "O total mudou") : null);
  await r.run();
  assert.equal(r.sync.counts(r.h).blocked, 3);
  r.sync.prioritize(r.h, r.sync.page(r.h, { order: "newest" }).items.find((i) => i.type === "sale.completed")!.id, "u1");
  r.b.fail = null;
  const before = r.calls.length;
  assert.equal(r.sync.retryAll(r.h, "u1"), 3);
  await r.run();
  assert.deepEqual(r.calls.slice(before).map((c) => c.body.id), ["v1", "v2", "v3"], "a ordem do que aconteceu, sem a prioridade antiga");
  assert.deepEqual(r.sync.counts(r.h), { pending: 0, blocked: 0 });
});

test("fila com mais de 200: a passada emenda o próximo lote sem esperar o intervalo", async () => {
  const r = rig();
  r.cash();
  for (let i = 0; i < 230; i++) r.sell(`v${i}`);
  await r.run();
  assert.deepEqual(r.sync.counts(r.h), { pending: 0, blocked: 0 });
});

test("voucher sem forma Voucher no StarChef: vai como \"Outros\" (tipo Outro), sem recusar", () => {
  const only = (methods: Reference["methods"]) => methodFor({ ...REF, methods }, "voucher");
  assert.equal(only([{ id: "o", name: "Outros", type: "other", reference: false }, { id: "c", name: "Dinheiro", type: "cash", reference: false }]), "o");
  assert.equal(only([{ id: "o", name: "Outras formas", type: "other", reference: false }]), "o");
  assert.equal(only([{ id: "v", name: "Voucher", type: "voucher", reference: false }, { id: "o", name: "Outros", type: "other", reference: false }]), "v", "o Voucher vem antes");
  assert.equal(only([{ id: "x", name: "Cortesia", type: "other", reference: false }]), null, "outra forma qualquer do tipo Outro não serve");
});

test("venda recusada de turno já fechado: reenviada vai NO TURNO DELA (o de agora não muda); só se o StarChef recusar lá, vai no caixa aberto", async () => {
  const r = rig();
  const first = r.cash();
  r.sell("v1");
  r.sell("v2");
  r.b.fail = (c) => (c.path === "/orders/submit/" ? new ApiError(409, "O total mudou: a tela mostrou R$ 13,00 e a conta agora é R$ 14,00.") : null);
  await r.run();
  closeCash(r.h, { countedCents: 12600, operatorId: "u1" });
  await r.run(1e9);
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:blocked", "sale.completed:blocked", "cash.closed:sent"]);
  const second = openCash(r.h, { openingCents: 12600, stationId: "st", operatorId: "u1" });
  const session = (id: string) => (JSON.parse((r.h.raw.prepare("SELECT payload FROM sync_outbox WHERE entity_id=?").get(id) as { payload: string }).payload) as { cashSessionId: string }).cashSessionId;
  // v1: o StarChef aceita no turno fechado (venda assinada). v2: servidor antigo recusa lá uma vez.
  let refused = 0;
  r.b.fail = (c) => (c.path === "/orders/submit/" && c.body.id === "v2" && refused++ === 0 ? new ApiError(400, "A sessão de caixa usada neste pagamento não está mais aberta para este operador.") : null);
  r.sync.retryAll(r.h, "u1");
  assert.equal(session("v1"), first.id, "o Reenviar não muda o caixa de ninguém");
  await r.run(1e9);
  await r.run(1e9);
  assert.equal(session("v1"), first.id, "v1 entrou no turno dela");
  assert.equal(session("v2"), second.id, "v2, recusada no turno dela, foi no caixa aberto");
  assert.deepEqual(r.sync.counts(r.h), { pending: 0, blocked: 0 });
  assert.equal((r.h.raw.prepare("SELECT count(*) n FROM audit_logs WHERE action='sync.move_cash'").get() as { n: number }).n, 1);
});

test("abertura que espera o turno anterior diz o que prende ele (fechamento recusado), em vez de esperar calada", async () => {
  const r = rig();
  r.cash();
  closeCash(r.h, { countedCents: 10000, operatorId: "u1" });
  r.b.fail = (c) => (c.path.endsWith("/close/") ? new ApiError(400, "Caixa com pendência") : null);
  await r.run();
  r.b.fail = (c) => (c.path === "/cash-register/open/" ? new ApiError(409, "Já existe caixa aberto nesta estação.") : null);
  r.b.current = { id: "rc1", status: "open", cash_station: "st" };
  r.cash();
  await r.run();
  const opening = r.h.raw.prepare("SELECT failure_reason f FROM sync_outbox WHERE event_type='cash.opened' AND status='pending'").get() as { f: string };
  assert.match(opening.f, /turno anterior.*o fechamento dele foi recusado\(a\) pelo StarChef \(Caixa com pendência\)/);
});

test("fechamento não espera venda de outro operador no mesmo turno (só iria quando ele entrasse)", async () => {
  const r = rig();
  r.cash();
  r.op.id = "u2";
  r.sell("v1");
  r.op.id = "u1";
  closeCash(r.h, { countedCents: 11300, operatorId: "u1" });
  await r.run();
  assert.deepEqual(r.status(), ["cash.opened:sent", "sale.completed:pending", "cash.closed:sent"]);
});

test("pagamento mostra só as formas que o StarChef do restaurante tem (cadastro guardado, sem rede)", () => {
  const only = (methods: Reference["methods"]) => payable({ ...REF, methods });
  assert.deepEqual(payable(REF), ["cash", "pix", "credit", "debit", "voucher"]);
  assert.deepEqual(only([{ id: "c", name: "Dinheiro", type: "cash", reference: false }, { id: "p", name: "PIX", type: "pix", reference: false }]), ["cash", "pix"]);
  assert.deepEqual(only([{ id: "c", name: "Dinheiro", type: "cash", reference: false }, { id: "o", name: "Outros", type: "other", reference: false }]), ["cash"], "\"Outros\" não faz aparecer o Voucher");
  assert.deepEqual(only([{ id: "k", name: "Cartão", type: "card", reference: false }]), ["credit", "debit"]);
  assert.deepEqual(only([]), ["cash", "pix", "credit", "debit", "voucher"], "nunca sincronizou: não para o caixa");
});

test("concluir a venda: forma que o StarChef do restaurante não tem é barrada aqui também (a tela pode estar velha)", () => {
  const r = rig();
  r.cash();
  saveReference(r.h, { ...REF, methods: REF.methods.filter((m) => m.type !== "voucher") });
  assert.throws(() => voucherSale(r, "v1"), /Voucher não é forma de pagamento deste restaurante/);
  r.sell("v2"); // dinheiro segue
});
