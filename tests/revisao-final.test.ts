/** Correções das últimas rodadas de análise: cupom sem internet, cozinha que não derruba a venda, nota de venda cancelada no StarChef, rede da loja. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, type ApiClient } from "../src/main/backend/api.ts";
import { open } from "../src/main/database/index.ts";
import type { Answer } from "../src/main/fiscal/communicator.ts";
import { cancelOrphans } from "../src/main/fiscal/orphans.ts";
import { FiscalService } from "../src/main/fiscal/service.ts";
import * as C from "../src/main/lan/closing.ts";
import { openCash } from "../src/main/services/cash.ts";
import { checkCoupon, refreshCoupons } from "../src/main/services/coupons.ts";
import { KitchenService } from "../src/main/services/kitchen.ts";
import { settleCancelled } from "../src/main/services/orders.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { addItem, addPayment, newSale, setCoupon } from "../src/shared/sale.ts";

const cola = { productId: "p1", code: "1", description: "Cola", unit: "UN" as const, unitCents: 3000 };

test("cupom com 1 uso: sem internet, a segunda venda deste caixa é recusada; a cópia nova do StarChef volta a valer", async () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0 });
  let remaining = 1;
  const api = { request: async () => ({ results: [{ code: "UNICO", name: "Único", discount_kind: "amount", discount_value: "5.00", is_enabled: true, remaining_uses: remaining }] }) };
  const c = { h, api, operatorId: "u", restaurantId: "R" } as never;
  await refreshCoupons(c);
  const first = addItem(newSale("v1"), cola, "i1");
  const r = await checkCoupon(c, "UNICO", first);
  assert.equal(r.cents, 500);
  completeSale(h, addPayment(setCoupon(first, r), "cash", 2500, "p1"));
  await assert.rejects(checkCoupon(c, "UNICO", addItem(newSale("v2"), cola, "i2")), /limite de usos/, "a venda ainda na fila já usou o cupom");
  // Enviada, mas a cópia é de antes dela: continua contando.
  h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  await assert.rejects(checkCoupon(c, "UNICO", addItem(newSale("v2"), cola, "i2")), /limite de usos/);
  // A cópia nova já conta o uso que chegou lá: se o StarChef diz que resta 1 (limite aumentado), vale.
  await new Promise((ok) => setTimeout(ok, 5));
  remaining = 1;
  await refreshCoupons(c);
  assert.equal((await checkCoupon(c, "UNICO", addItem(newSale("v2"), cola, "i2"))).cents, 500);
  remaining = 0;
  await refreshCoupons(c);
  await assert.rejects(checkCoupon(c, "UNICO", addItem(newSale("v2"), cola, "i2")), /limite de usos/);
});

test("cozinha com erro ao montar os cupons: a venda grava mesmo assim, sem lote (o StarChef imprime como sempre)", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0 });
  const kitchen = new KitchenService({ send: async () => {}, queues: () => { throw new Error("cadastro de impressora estranho"); }, operator: () => "Ana", onError: () => {} });
  const errors: unknown[] = [], log = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    const done = completeSale(h, addPayment(addItem(newSale("v"), cola, "i"), "cash", 3000, "p"), "u", (sale) => kitchen.onSale(h, sale));
    assert.equal(done.duplicate, false);
  } finally { console.error = log; }
  assert.equal((h.raw.prepare("SELECT count(*) n FROM sales").get() as { n: number }).n, 1);
  assert.equal((h.raw.prepare("SELECT count(*) n FROM kitchen_batches").get() as { n: number }).n, 0);
  assert.equal(errors.length, 1, "o erro vai para o log");
});

const ans = (data: Record<string, unknown>, over: Partial<Answer> = {}): Answer => ({ status: 200, data, trusted: true, notSent: false, ...over });

const SALE = "0b9e2f3c-6a1d-4e8b-9c7f-2d4a5b6c7d8e";

/** Venda autorizada aqui e cancelada no StarChef depois (o pedido não tinha nota lá). */
function orphan(sefaz: Answer[], fiscalState: string | null | Error) {
  const h = open(":memory:"), calls: string[] = [], bodies: unknown[] = [];
  openCash(h, { openingCents: 0, stationId: "s", operatorId: "u" });
  completeSale(h, addPayment(addItem(newSale(SALE), cola, "i"), "cash", 3000, "pg"), "u");
  h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,protocol,message,attempts,created_at,updated_at) VALUES ('d',?,'65','2',50,7,'1',?,'authorized','1',?,'135','',0,'t','t')")
    .run(SALE, JSON.stringify({ environment: "2", issuer: { uf: "RJ", cnpj: "1" } }), "3".repeat(44));
  settleCancelled({ h, operatorId: "u" }, [{ id: SALE, status: "cancelled", cancelReason: "cliente desistiu" } as never]);
  const api = { request: async (m: string, path: string, body?: unknown) => {
    calls.push(`${m} ${path}`); bodies.push(body);
    if (m === "GET") { if (fiscalState instanceof Error) throw fiscalState; return { id: SALE, status: "cancelled", fiscal: fiscalState === null ? null : { fiscal_state: fiscalState } }; }
    return {};
  } } as unknown as ApiClient;
  const svc = new FiscalService({ allowProduction: false, transport: { health: async () => ({ ok: true, engine: "", message: "" }), call: async (path) => { calls.push(path); return sefaz.shift() ?? assert.fail("chamada inesperada " + path); } } });
  const doc = () => h.raw.prepare("SELECT status, cancel_state c, cancel_protocol p, message m FROM fiscal_documents").get() as { status: string; c: string | null; p: string | null; m: string };
  return { h, calls, bodies, run: () => cancelOrphans(h, api, svc), doc };
}

test("nota autorizada de venda cancelada no StarChef (sem nota lá): este terminal cancela na SEFAZ, uma vez só", async () => {
  const r = orphan([ans({ situacao: "cancelada", protocolo: "135260000000099" })], null);
  assert.equal(await r.run(), 1);
  assert.deepEqual(r.calls, [`GET /orders/${SALE}/`, "/v1/nfe/cancelar"], "sem nota lá, nada a registrar");
  assert.deepEqual([r.doc().status, r.doc().p], ["cancelled", "135260000000099"]);
  assert.equal(await r.run(), 0, "já cancelada: não pede de novo");
  assert.equal((r.h.raw.prepare("SELECT count(*) n FROM audit_logs WHERE action='fiscal.orphan_cancelled'").get() as { n: number }).n, 1);
});

test("nota registrada lá depois do cancelamento do pedido: cancela na SEFAZ e registra o cancelamento no StarChef", async () => {
  const r = orphan([ans({ situacao: "cancelada", protocolo: "135260000000099" })], "authorized");
  await r.run();
  assert.deepEqual(r.calls, [`GET /orders/${SALE}/`, "/v1/nfe/cancelar", "POST /invoices/register/"]);
  assert.deepEqual((r.bodies[1] as { cancelamento: Record<string, unknown> }).cancelamento, { chave: "3".repeat(44), protocolo: "135260000000099", justificativa: "Pedido cancelado no StarChef apos a emissao da NFC-e" });
});

test("a nuvem já cancelou a nota: só anota aqui, sem ir à SEFAZ", async () => {
  const r = orphan([], "cancelled");
  assert.equal(await r.run(), 1);
  assert.deepEqual(r.calls, [`GET /orders/${SALE}/`]);
  assert.equal(r.doc().status, "cancelled");
});

test("SEFAZ recusa (prazo vencido): não repete o pedido e fica na nota e na auditoria", async () => {
  const r = orphan([ans({ situacao: "rejeitada", motivo: "Prazo de cancelamento superior ao previsto" })], null);
  assert.equal(await r.run(), 0);
  assert.equal(r.doc().status, "authorized");
  assert.equal(r.doc().c, "refused");
  assert.match(r.doc().m, /SEFAZ recusou/);
  assert.equal(await r.run(), 0);
  assert.deepEqual(r.calls.filter((x) => x === "/v1/nfe/cancelar").length, 1, "uma tentativa só");
  assert.equal((r.h.raw.prepare("SELECT count(*) n FROM audit_logs WHERE action='fiscal.orphan_refused'").get() as { n: number }).n, 1);
});

test("comunicador sem resposta: tenta de novo na próxima volta; pedido recusado pelo StarChef pula só ele", async () => {
  const r = orphan([ans({}, { trusted: false, notSent: true })], null);
  await assert.rejects(r.run());
  assert.equal(r.doc().c, null, "não marcado como recusado: volta a tentar");
  const gone = orphan([], new ApiError(404, "Não encontrado."));
  assert.equal(await gone.run(), 0);
  assert.deepEqual(gone.calls, [`GET /orders/${SALE}/`]);
});

test("rede da loja: quem já tem a reserva de uma vez em andamento não a recebe de novo em cada página", () => {
  const h = open(":memory:"), CMD = "cmd-9";
  C.onLearn(h, `res:${CMD}:1`, { holder: "pdv01", attempt: "a1", at: "2026-12-20T10:00:00.000Z", items: [] });
  h.raw.prepare("INSERT INTO lan_paxos (key,command,accepted,value,updated_at) VALUES (?,?,?,?,?)").run(`out:${CMD}:1`, CMD, "1.pdv01", JSON.stringify({ paid: "v1" }), "t");
  const ask = (have: Record<string, unknown>) => C.answer(h, { t: "slots", command: CMD, have }) as { decided: { key: string }[]; open: string[] };
  assert.deepEqual(ask({}).decided.map((d) => d.key), [`res:${CMD}:1`]);
  assert.deepEqual(ask({ reserved: [1] }).decided, [], "a reserva já está lá");
  assert.deepEqual(ask({ reserved: [1] }).open, [`out:${CMD}:1`], "o desfecho ainda em aberto continua indo");
});
