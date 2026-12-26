import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError, type ApiClient } from "../src/main/backend/api.ts";
import { open } from "../src/main/database/index.ts";
import type { Answer } from "../src/main/fiscal/communicator.ts";
import { FiscalService } from "../src/main/fiscal/service.ts";
import { cancelSale, recentSales, saleDetail } from "../src/main/services/cancel.ts";
import { closeCash, currentCash, openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const ans = (status: number, data: Record<string, unknown>, over: Partial<Answer> = {}): Answer => ({ status, data, trusted: true, notSent: false, ...over });
const DONE = ans(200, { situacao: "cancelada", protocolo: "135260000000099" });
const LOST = ans(500, { erro: "incerto" });

function rig(note: string | null = "authorized", sefaz: Answer[] = [DONE]) {
  const h = open(":memory:"), steps: string[] = [], bodies: Record<string, unknown>[] = [];
  openCash(h, { openingCents: 10000, stationId: "s", operatorId: "u" });
  completeSale(h, addPayment(addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i"), "cash", 1000, "pg"), "u");
  h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  if (note) h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,protocol,message,attempts,created_at,updated_at) VALUES ('d','v','65','2',50,7,'1',?,?,'1',?,'135','',0,'t','t')")
    .run(JSON.stringify({ environment: "2", issuer: { uf: "RJ", cnpj: "1" } }), note, "3".repeat(44));
  const b = { fail: null as null | ((p: string) => Error | null), reply: {} as Record<string, unknown> };
  const api = { request: async (_m: string, path: string, body: Record<string, unknown>) => {
    steps.push(path.replace("/orders/v", "/orders/ID"));
    bodies.push(body);
    const e = b.fail?.(path);
    if (e) throw e;
    return path.endsWith("/cancel/") ? b.reply : {};
  } } as unknown as ApiClient;
  const svc = new FiscalService({ allowProduction: false, transport: { health: async () => ({ ok: true, engine: "", message: "" }), call: async (path) => {
    steps.push(path);
    return sefaz.shift() ?? assert.fail("chamada inesperada " + path);
  } } });
  const go = (over = {}) => cancelSale({ h, api, operatorId: "u" }, { saleId: "v", reason: "cliente desistiu da compra", cashPassword: "segredo", ...over }, (x, id, r) => svc.cancel(x, id, r));
  const state = () => [(h.raw.prepare("SELECT status s FROM sales").get() as { s: string }).s, (h.raw.prepare("SELECT status s FROM fiscal_documents").get() as { s: string } | undefined)?.s];
  return { h, b, steps, bodies, go, state, sefaz };
}
const ALL = ["/invoices/register/", "/v1/nfe/cancelar", "/invoices/register/", "/orders/ID/cancel/"];

test("ordem: autorização, SEFAZ, nota, pedido; o dinheiro sai do caixa e a senha não fica em disco", async () => {
  const r = rig();
  assert.equal(currentCash(r.h.db)!.expectedCents, 10650);
  await r.go();
  assert.deepEqual(r.steps, ALL);
  assert.deepEqual(r.state(), ["cancelled", "cancelled"]);
  assert.equal(currentCash(r.h.db)!.expectedCents, 10000);
  assert.deepEqual(r.bodies[0]!.cancelamento, { verificar: true, chave: "3".repeat(44) });
  assert.deepEqual(r.bodies[1]!.cancelamento, { chave: "3".repeat(44), protocolo: "135260000000099", justificativa: "cliente desistiu da compra" });
  assert.equal(recentSales(r.h)[0]!.cancelled, true);
  const d = saleDetail(r.h, recentSales(r.h)[0]!.id);
  assert.ok(d.payment === "cancelled" && d.items.length > 0 && d.payments.length > 0);
  assert.throws(() => saleDetail(r.h, "x"), /não encontrada/);
  const dump = ["sync_outbox", "audit_logs", "settings", "sales", "fiscal_documents"].map((t) => JSON.stringify(r.h.raw.prepare(`SELECT * FROM ${t}`).all())).join();
  assert.ok(!dump.includes("segredo"));
  assert.equal(r.bodies.at(-1)!.cash_password, "segredo", "a senha do restaurante vai só no pedido de cancelamento");
  assert.equal(r.bodies.some((b) => "authorization_username" in b), false);
  await assert.rejects(r.go(), /já está cancelada/);
});

test("sem autorização ou sem rede nada é tocado na SEFAZ", async () => {
  for (const e of [new ApiError(403, "Credenciais sem permissão"), new OfflineError("x")]) {
    const r = rig();
    r.b.fail = () => e;
    await assert.rejects(r.go(), /permissão|exige conexão/);
    assert.deepEqual(r.steps, ["/invoices/register/"]);
    assert.deepEqual(r.state(), ["completed", "authorized"]);
  }
});

test("SEFAZ recusa (fora do prazo): a venda continua de pé", async () => {
  const r = rig("authorized", [ans(200, { situacao: "rejeitada", cstat: "501", motivo: "Prazo de cancelamento superior" })]);
  await assert.rejects(r.go(), /Prazo/);
  assert.deepEqual(r.state(), ["completed", "authorized"]);
  assert.ok(!r.steps.includes("/orders/ID/cancel/"));
});

test("resposta perdida: a próxima tentativa CONSULTA antes; já cancelada não é pedida de novo", async () => {
  const r = rig("authorized", [LOST, DONE]);
  await assert.rejects(r.go(), /não respondeu/);
  assert.deepEqual(r.state(), ["completed", "authorized"]);
  r.steps.length = 0;
  await r.go();
  assert.deepEqual(r.steps, ["/invoices/register/", "/v1/nfe/consultar", "/invoices/register/", "/orders/ID/cancel/"]);
  assert.deepEqual(r.state(), ["cancelled", "cancelled"]);
});

test("resposta perdida e a SEFAZ ainda tem a nota autorizada: pede o cancelamento de novo", async () => {
  const r = rig("authorized", [LOST, ans(200, { situacao: "autorizada" }), DONE]);
  await assert.rejects(r.go());
  await r.go();
  assert.deepEqual(r.state(), ["cancelled", "cancelled"]);
});

test("queda depois da SEFAZ: repetir continua de onde parou, sem cancelar a nota outra vez", async () => {
  const r = rig();
  r.b.fail = (p) => (p === "/invoices/register/" && r.steps.includes("/v1/nfe/cancelar") ? new OfflineError("x") : null);
  await assert.rejects(r.go(), /conexão/);
  assert.deepEqual(r.state(), ["completed", "cancelled"]);
  r.b.fail = null;
  r.steps.length = 0;
  await r.go();
  assert.deepEqual(r.steps, ["/invoices/register/", "/orders/ID/cancel/"]);
  assert.deepEqual(r.state(), ["cancelled", "cancelled"]);
});

test("servidor que ainda não aceita o cancelamento é descoberto ANTES da SEFAZ", async () => {
  const r = rig();
  r.b.fail = (p) => (p === "/invoices/register/" ? new ApiError(400, "Envie o XML") : null);
  await assert.rejects(r.go(), /atualize o servidor/);
  assert.ok(!r.steps.includes("/v1/nfe/cancelar"));
  assert.deepEqual(r.state(), ["completed", "authorized"]);
});

test("venda sem nota, com nota recusada ou bloqueada: só o pedido", async () => {
  for (const note of [null, "rejected", "blocked"]) {
    const r = rig(note);
    await r.go();
    assert.deepEqual(r.steps, ["/orders/ID/cancel/"]);
  }
});

test("recusas antes de qualquer chamada", async () => {
  for (const note of ["pending", "sending", "uncertain", "contingency"]) {
    const r = rig(note);
    await assert.rejects(r.go(), /ainda não tem resposta/);
    assert.equal(r.steps.length, 0);
  }
  const r = rig();
  await assert.rejects(r.go({ reason: "curto" }), /15 a 255/);
  await assert.rejects(r.go({ saleId: "x" }), /não encontrada/);
  r.h.raw.prepare("UPDATE sync_outbox SET status='blocked' WHERE event_type='sale.completed'").run();
  await assert.rejects(r.go(), /não chegou ao StarChef/);
  r.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  closeCash(r.h, { countedCents: 1, operatorId: "u" });
  await assert.rejects(r.go(), /já foi fechado/);
  assert.equal(r.steps.length, 0);
});

test("loja que cancela sem senha: o pedido vai sem cash_password e o StarChef autoriza pelo operador", async () => {
  const r = rig(null);
  await r.go({ cashPassword: "" });
  assert.deepEqual(r.steps, ["/orders/ID/cancel/"]);
  assert.equal("cash_password" in r.bodies.at(-1)!, false);
  assert.deepEqual(r.state(), ["cancelled", undefined]);
  const log = r.h.raw.prepare("SELECT detail FROM audit_logs WHERE action='sale.cancelled'").get() as { detail: string };
  assert.match(log.detail, /loja sem senha/);
});

test("loja com comprovante de cancelamento: o texto do StarChef volta para ESTE terminal imprimir; sem a opção, nada", async () => {
  const r = rig(null);
  assert.equal(await r.go(), null, "opção desligada: o StarChef não manda comprovante");
  assert.equal(r.bodies.at(-1)!.print_on_terminal, true);
  const s = rig(null);
  s.b.reply = { cancellation_print: { print_job_id: "j", payload: { text_content: "COMPROVANTE DE CANCELAMENTO\nTOTAL CANCELADO 6,50" } } };
  assert.match((await s.go())!, /COMPROVANTE DE CANCELAMENTO/);
});

test("venda daqui cancelada direto no StarChef: fica cancelada aqui e o dinheiro sai da gaveta esperada", async () => {
  const { settleCancelled } = await import("../src/main/services/orders.ts");
  const h = open(":memory:"), id = "0b6f2a4e-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
  openCash(h, { openingCents: 10000, stationId: "s", operatorId: "u" });
  completeSale(h, addPayment(addItem(newSale(id), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i"), "cash", 650, "pg"), "u");
  assert.equal(currentCash(h.db)!.expectedCents, 10650);
  const order = (status: string) => ({ id, status, cancelledAt: "2026-12-23T10:00:00Z", cancelReason: "cliente desistiu" }) as never;
  assert.deepEqual(settleCancelled({ h, operatorId: "u" }, [order("closed")]), [], "pedido de pé não muda nada");
  assert.deepEqual(settleCancelled({ h, operatorId: "u" }, [order("cancelled")]), [id]);
  assert.equal(currentCash(h.db)!.expectedCents, 10000);
  assert.equal(recentSales(h)[0]!.cancelled, true);
  assert.match((h.raw.prepare("SELECT cancel_reason r FROM sales").get() as { r: string }).r, /cancelada no StarChef: cliente desistiu/);
  assert.deepEqual(settleCancelled({ h, operatorId: "u" }, [order("cancelled")]), [], "de novo: nada a fazer");
});
