import assert from "node:assert/strict";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { buildIni, type Snapshot } from "../src/main/fiscal/ini.ts";
import { openCash } from "../src/main/services/cash.ts";
import { completeSale, loadSale, saveDrafts } from "../src/main/services/sales.ts";
import type { TefProvider, TefResult } from "../src/main/tef/provider.ts";
import { installed } from "../src/main/tef/provider.ts";
import { TefService } from "../src/main/tef/service.ts";
import { addItem, addPayment, newSale, type Sale } from "../src/shared/sale.ts";

const OK: TefResult = { status: "approved", approval: { nsu: "777", authorization: "A1", brand: "01", acquirerCnpj: "11222333000181", receipt: "via" } };
const LOST: TefResult = { status: "unknown", message: "Sem resposta." };

function rig() {
  const h = open(":memory:"), log: string[] = [];
  openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
  const b = { charge: OK as TefResult, query: { status: "declined", message: "não cobrada" } as TefResult, fail: false, during: () => {} };
  const p: TefProvider = { name: "Teste", methods: ["credit", "pix"],
    charge: async () => { log.push("charge"); b.during(); return b.charge; }, query: async () => { log.push("query"); return b.query; },
    confirm: async () => { log.push("confirm"); if (b.fail) throw new Error("fora"); }, undo: async () => { log.push("undo"); if (b.fail) throw new Error("fora"); } };
  const svc = new TefService({ provider: () => p, onMessage: () => {} });
  const sale = addItem(newSale("s"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 1000 }, "i");
  const charge = (over = {}) => svc.charge(h, { sale, method: "credit", amountCents: 1000, ...over }, "u");
  const pay = async (): Promise<Sale> => { const r = await charge(); return addPayment(sale, "credit", 1000, "pg", r.reference, r.tefId); };
  const status = () => (h.raw.prepare("SELECT status s FROM tef_transactions ORDER BY created_at, rowid").all() as { s: string }[]).map((r) => r.s).join();
  return { h, b, log, svc, sale, charge, pay, status };
}

test("sem fornecedor instalado o PDV segue manual", async () => {
  assert.equal(installed(), null);
  const h = open(":memory:"), svc = new TefService({ provider: installed, onMessage: () => {} });
  assert.deepEqual(svc.info(h), { provider: null, methods: [], pending: 0 });
  await assert.rejects(svc.charge(h, { sale: newSale("s"), method: "credit", amountCents: 1 }, null), /Nenhum TEF/);
});

test("cobra, grava a venda e só então confirma", async () => {
  const r = rig(), sale = await r.pay();
  assert.deepEqual([r.status(), r.log], ["approved", ["charge"]]);
  completeSale(r.h, sale, "u");
  assert.equal(r.status(), "confirming");
  await r.svc.settle(r.h);
  assert.deepEqual([r.status(), r.log], ["confirmed", ["charge", "confirm"]]);
  assert.ok(loadSale(r.h, "s")!.payments[0]!.tefId);
  completeSale(r.h, sale, "u"); // repetir a venda não mexe na cobrança
  assert.equal(r.status(), "confirmed");
});

test("confirmação que falha é repetida; a venda não volta atrás", async () => {
  const r = rig();
  completeSale(r.h, await r.pay(), "u");
  r.b.fail = true;
  await r.svc.settle(r.h);
  assert.equal(r.status(), "confirming");
  r.b.fail = false;
  await r.svc.settle(r.h);
  assert.equal(r.status(), "confirmed");
});

test("a tela não inventa cobrança: valor, forma, venda ou id trocados são recusados", async () => {
  const r = rig(), good = await r.pay(), id = good.payments[0]!.tefId!;
  const bad = [addPayment(r.sale, "credit", 1000, "x", "", "inventado"), addPayment(r.sale, "debit", 1000, "x", "", id),
    addPayment(addPayment(r.sale, "credit", 999, "x", "", id), "cash", 1, "y"), { ...good, id: "outra" }];
  for (const s of bad) assert.throws(() => completeSale(r.h, s, "u"), /TEF/);
  assert.throws(() => completeSale(r.h, addPayment(r.sale, "cash", 1000, "x"), "u"), /sem conclusão/, "aprovada fora da venda");
  assert.equal(r.status(), "approved", "nada mudou");
  completeSale(r.h, good, "u");
});

test("recusado: volta para a tela e pode cobrar de novo", async () => {
  const r = rig();
  r.b.charge = { status: "declined", message: "Saldo insuficiente" };
  await assert.rejects(r.charge(), /Saldo/);
  r.b.charge = OK;
  await r.charge();
  assert.equal(r.status(), "declined,approved");
});

test("resposta perdida: não deixa cobrar de novo até consultar; aprovada é desfeita", async () => {
  const r = rig();
  r.b.charge = LOST;
  await assert.rejects(r.charge(), /consultada/);
  await assert.rejects(r.charge(), /ainda não tem resultado/);
  r.b.query = LOST;
  await r.svc.settle(r.h);
  assert.equal(r.status(), "started");
  r.b.query = OK;
  await r.svc.settle(r.h);
  assert.equal(r.status(), "undone");
});

test("queda depois de aprovar: fora de rascunho é desfeita, dentro é mantida", async () => {
  const a = rig();
  await a.pay();
  await a.svc.recover(a.h);
  assert.equal(a.status(), "undone");
  const b = rig(), sale = await b.pay();
  saveDrafts(b.h, { current: sale, suspended: [] });
  await b.svc.recover(b.h);
  assert.equal(b.status(), "approved");
  completeSale(b.h, sale, "u");
});

test("remover o pagamento desfaz; falha mantém pendente e trava a venda", async () => {
  const r = rig(), sale = await r.pay(), id = sale.payments[0]!.tefId!;
  r.b.fail = true;
  await assert.rejects(r.svc.undo(r.h, id, "u"), /ainda não desfez/);
  assert.throws(() => completeSale(r.h, sale, "u"), /TEF/);
  r.b.fail = false;
  await r.svc.undo(r.h, id, "u");
  assert.equal(r.status(), "undone");
  completeSale(r.h, addPayment(r.sale, "cash", 1000, "c"), "u");
});

test("uma cobrança por vez e limites de valor e forma", async () => {
  const r = rig();
  let second: Promise<unknown> | undefined;
  r.b.during = () => { second = assert.rejects(r.charge(), /em andamento/); };
  await r.charge();
  await second;
  await assert.rejects(r.charge({ amountCents: 1001 }), /Valor/);
  await assert.rejects(r.charge({ method: "cash" }), /integrada/);
  await assert.rejects(r.charge({ method: "voucher" }), /integrada/);
});

test("nota: pagamento integrado leva tpIntegra=1, credenciadora, bandeira e autorização", () => {
  const issuer = new Proxy({}, { get: () => "1" });
  const s = { environment: "2", issuer, lines: [], document: null, change: 0, total: 1, payments: [{ tPag: "03", cents: 1, card: { acquirerCnpj: "11222333000181", brand: "01", authorization: "A1" } }] } as unknown as Snapshot;
  const ini = buildIni(s, { series: 1, number: 1, cNF: "1", issuedAt: new Date(), tpEmis: "1" });
  for (const line of ["tpIntegra=1", "CNPJ=11222333000181", "tBand=01", "cAut=A1"]) assert.ok(ini.split("[pag001]")[1]!.includes(line), line);
});
