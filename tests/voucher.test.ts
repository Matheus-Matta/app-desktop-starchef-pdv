import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { methodFor, saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { MIGRATIONS } from "../src/main/database/migrations.ts";
import { buildIni, type Snapshot } from "../src/main/fiscal/ini.ts";
import { cashDocument, closeCash, currentCash, openCash } from "../src/main/services/cash.ts";
import { report } from "../src/main/services/reports.ts";
import { saleReceipt } from "../src/main/hardware/printers/receipts.ts";
import { completeSale, loadSale } from "../src/main/services/sales.ts";
import { saleBody } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale, parseSale, totals } from "../src/shared/sale.ts";

const REF = { stations: [], printers: [], scales: [], methods: [{ id: "v", name: "Vale", type: "voucher", reference: true }, { id: "c", name: "Cartão", type: "card", reference: true }] };
const base = () => addItem(newSale("s"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 1000 }, "i");

test("voucher com referência: gravado, enviado e fora da gaveta", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 5000, stationId: "x", operatorId: "u" });
  const sale = addPayment(addPayment(base(), "voucher", 600, "a", " 123456 "), "credit", 400, "b");
  completeSale(h, sale, "u");
  assert.equal(currentCash(h.db)!.expectedCents, 5000);
  assert.deepEqual(loadSale(h, "s")!.payments.map((p) => [p.method, p.reference]).sort(), [["credit", undefined], ["voucher", "123456"]]);
  const payload = JSON.parse((h.raw.prepare("SELECT payload p FROM sync_outbox WHERE event_type='sale.completed'").get() as { p: string }).p);
  const body = saleBody(payload, "R", "caixa", REF) as { payments: Record<string, unknown>[] };
  assert.deepEqual(body.payments.map((p) => [p.payment_method, p.metadata, p.card_subtype]), [["v", { reference: "123456" }, undefined], ["c", undefined, "credit"]]);
});

test("voucher não dá troco nem passa do restante (loja que não deixa); loja sem voucher não tem forma", () => {
  assert.throws(() => addPayment(base(), "voucher", 1001, "a"), /troco só em dinheiro: receba no máximo R\$\s10,00/);
  assert.equal(totals(addPayment(base(), "voucher", 1000, "a")).change, 0);
  // "Permitir troco em cartão, PIX e voucher": o excedente vira troco; na cobrança integrada (TEF) nunca
  assert.equal(totals(addPayment(base(), "voucher", 1500, "a", "", undefined, true)).change, 500);
  assert.equal(totals(addPayment(base(), "pix", 2000, "a", "", undefined, true)).change, 1000);
  assert.throws(() => addPayment(base(), "credit", 1500, "a", "", "tef-1", true), /integrado não pode exceder/);
  assert.throws(() => addPayment(addPayment(base(), "pix", 1000, "a"), "cash", 100, "b"), /já está paga/);
  assert.equal(methodFor({ ...REF, methods: [] }, "voucher"), null);
  assert.equal(addPayment(base(), "cash", 1000, "a", "x").payments[0]!.reference, undefined);
  assert.throws(() => parseSale({ ...base(), payments: [{ id: "a", method: "voucher", amountCents: 1, reference: "x".repeat(61) }] }), /referência/);
});

test("troco em cartão: só se a loja deixar (conferido também ao gravar); o troco sai da gaveta", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 5000, stationId: "x", operatorId: "u" });
  const over = addPayment(base(), "voucher", 1500, "a", "", undefined, true);
  saveReference(h, { ...REF, methods: [...REF.methods, { id: "d", name: "Dinheiro", type: "cash", reference: false }] });
  assert.throws(() => completeSale(h, over, "u"), /troco só em dinheiro/);
  saveReference(h, { ...REF, methods: [...REF.methods, { id: "d", name: "Dinheiro", type: "cash", reference: false }], nonCashChange: true });
  const done = completeSale(h, over, "u");
  assert.equal(done.changeCents, 500);
  assert.equal(currentCash(h.db)!.expectedCents, 4500, "os R$ 5 de troco saíram da gaveta");
  // o recibo mostra o troco (sem pagamento em dinheiro, depois da última forma); relatório e fechamento fecham com o vendido
  const paper = saleReceipt(loadSale(h, "s")!, { store: { name: "Loja", operator: "" }, number: 1, at: "2026-12-18T12:00:00Z", columns: 40 });
  assert.match(paper, /VALE ALIMENTACAO +R\$ 15.00\nTroco +R\$ 5.00\n/);
  const day = new Date().toLocaleDateString("sv-SE");
  const r = report(h, { from: day, to: day });
  assert.deepEqual(r.methods.map((m) => [m.method, m.totalCents]), [["voucher", 1500], ["cash", -500]]);
  assert.equal(r.methods.reduce((a, m) => a + m.totalCents, 0), r.totalCents);
  closeCash(h, { countedCents: 4500, operatorId: "u" });
  const closing = cashDocument(h, "closing") as { methods: { method: string; cents: number }[] };
  assert.deepEqual(closing.methods, [{ method: "voucher", cents: 1500 }, { method: "cash", cents: -500 }]);
});

test("nota: voucher é tPag 10 sem grupo do cartão; crédito, débito e PIX levam tpIntegra", () => {
  const issuer = new Proxy({}, { get: () => "1" });
  const s = { environment: "2", issuer, lines: [], document: null, change: 0, total: 4, payments: ["10", "03", "04", "17"].map((tPag) => ({ tPag, cents: 1 })) } as unknown as Snapshot;
  const ini = buildIni(s, { series: 1, number: 1, cNF: "1", issuedAt: new Date(), tpEmis: "1" });
  const pags = ini.split(/(?=\[pag\d)/).slice(1).map((x) => [/tPag=(\d+)/.exec(x)![1], x.includes("tpIntegra=2")]);
  assert.deepEqual(pags, [["10", false], ["03", true], ["04", true], ["17", true]]);
});

test("banco v6 com dados sobe até a versão atual sem perder pagamento nem nota", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-mig-")), path = join(dir, "x.sqlite");
  const old = open(path, MIGRATIONS.filter((m) => m.version <= 6));
  old.raw.exec(`INSERT INTO cash_sessions (id,status,opening_cents,opened_at,terminal_id) VALUES ('c','open',0,'t','t');
    INSERT INTO sales (id,number,terminal_id,cash_session_id,status,subtotal_cents,discount_cents,surcharge_cents,total_cents,paid_cents,change_cents,created_at,completed_at) VALUES ('s',1,'t','c','completed',5,0,0,5,5,0,'t','t');
    INSERT INTO payments (id,sale_id,method,amount_cents) VALUES ('p','s','pix',5);
    INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,message,attempts,created_at,updated_at,xml) VALUES ('d','s','65','2',5,9,'1','{}','authorized','1','',0,'t','t','<x/>')`);
  old.raw.close();
  const h = open(path);
  assert.deepEqual(h.raw.prepare("SELECT method, amount_cents, reference FROM payments").all(), [{ method: "pix", amount_cents: 5, reference: null }]);
  assert.deepEqual(h.raw.prepare("SELECT number, status, xml FROM fiscal_documents").all(), [{ number: 9, status: "authorized", xml: "<x/>" }]);
  assert.deepEqual(h.raw.pragma("foreign_key_check"), []);
  h.raw.close();
  rmSync(dir, { recursive: true, force: true });
});
