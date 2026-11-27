import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import type { Answer } from "../src/main/fiscal/communicator.ts";
import { exportXml } from "../src/main/fiscal/export.ts";
import { buildIni, checkTotals, snapshot } from "../src/main/fiscal/ini.ts";
import { type FiscalKit, saveKit } from "../src/main/fiscal/kit.ts";
import { FiscalService } from "../src/main/fiscal/service.ts";
import { saleReceipt } from "../src/main/hardware/printers/receipts.ts";
import { openCash } from "../src/main/services/cash.ts";
import { report } from "../src/main/services/reports.ts";
import { completeSale, loadSale } from "../src/main/services/sales.ts";
import { saleBody } from "../src/main/sync/body.ts";
import { addItem, addPayment, cancelItem, newSale, parseSale, setDiscount, setFee, totals } from "../src/shared/sale.ts";

const KIT = { restaurantId: "r", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, strict: false, backendSeries: [1], provider: "manual", portalUrl: "", defaultProfile: "p", fetchedAt: "",
  issuer: { cnpj: "11222333000181", ie: "1", legalName: "L", tradeName: "L", street: "R", number: "1", district: "B", city: "C", cityIbge: "3304557", uf: "RJ", zip: "20000000" },
  profiles: { p: { id: "p", name: "X", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 0 } } } as unknown as FiscalKit;
const REF = (feeBp = 1000) => ({ feeBp, stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] });
const card = (cents: number, n: number) => ({ productId: "p", code: "1", description: "X", unit: "UN" as const, unitCents: cents, command: { id: "c", itemId: `ci${n}`, label: "7" } });
const bill = () => setFee(addItem(addItem(addItem(newSale("v"), card(333, 1), "a"), card(333, 2), "b"), card(334, 3), "c"), { bp: 1000, on: true });

test("taxa: 10% do subtotal (sem tirar o desconto), com opção de retirar", () => {
  const s = setDiscount(bill(), "a", 100), t = totals(s);
  assert.deepEqual([t.subtotal, t.fee, t.surcharges, t.total], [1000, 100, 100, 1000]);
  assert.equal(totals(setFee(s, { bp: 1000, on: false })).total, 900);
  assert.throws(() => setFee(addPayment(s, "cash", 1, "x"), { bp: 1000, on: false }), /pagamento/);
  assert.equal("fee" in cancelItem(cancelItem(cancelItem(s, "a"), "b"), "c"), false, "sem comanda não há taxa");
  assert.deepEqual(parseSale(JSON.parse(JSON.stringify(s))).fee, { bp: 1000, on: true });
  for (const fee of [{ bp: 10001, on: true }, { bp: -1, on: true }, { bp: 1000 }, 5]) assert.throws(() => parseSale({ ...s, fee }), /taxa/);
});

test("taxa no envio, no banco, no cupom, no relatório e ao recarregar a venda", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
  saveReference(h, REF());
  const s = addPayment(bill(), "cash", 1100, "pg");
  completeSale(h, s, "u");
  const b = saleBody({ id: "v", document: null, totals: totals(s), items: s.items, payments: s.payments, completedAt: "" }, "R", "c", REF()) as { close: Record<string, unknown>; expected_total: string };
  assert.deepEqual([b.close.service_fee, b.close.service_fee_enabled, b.expected_total], ["1.00", true, "11.00"]);
  assert.equal(totals(loadSale(h, "v")!).total, 1100);
  const text = saleReceipt(s, { store: { name: "L", operator: "A" }, number: 1, at: new Date().toISOString(), columns: 42 });
  // Recibo do StarChef: a taxa é a linha "Serviço"; comanda cobrada sai como conta de comandas.
  assert.match(text, /CONTA DE COMANDAS[\s\S]*Subtotal +R\$ 10\.00\nServiço +R\$ 1\.00\nDesconto +R\$ 0\.00\nEntrega +R\$ 0\.00\nTOTAL +R\$ 11\.00/);
  const d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  assert.equal(report(h, { from: day, to: day }).surchargeCents, 100);
});

test("a tela não inventa taxa: percentual diferente do cadastro é recusado", () => {
  const h = open(":memory:");
  openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
  for (const bp of [0, 500]) {
    saveReference(h, REF(bp));
    assert.throws(() => completeSale(h, addPayment(bill(), "cash", 1100, "pg"), "u"), /taxa/);
  }
  completeSale(h, addPayment(setFee(bill(), { bp: 1000, on: false }), "cash", 1000, "pg"), "u");
});

test("taxa na nota: rateada em vOutro, soma no centavo e total igual ao cobrado", () => {
  for (const [cents, fee] of [[333, 1000], [1, 1000], [99999, 1234]] as const) {
    let s = newSale("v");
    for (let i = 0; i < 7; i++) s = addItem(s, card(cents + i, i), `i${i}`);
    s = setFee(s, { bp: fee, on: true });
    s = addPayment(s, "cash", totals(s).total, "pg");
    const n = snapshot(s, KIT, () => null);
    checkTotals(n);
    assert.equal(n.lines.reduce((a, l) => a + l.vOutro, 0), totals(s).fee);
    assert.ok(n.lines.every((l) => l.vOutro >= 0));
    assert.match(buildIni(n, { series: 1, number: 1, cNF: "1", issuedAt: new Date(), tpEmis: "1" }), new RegExp(`vNF=${Math.floor(totals(s).total / 100)}\\.${String(totals(s).total % 100).padStart(2, "0")}`));
  }
});

// ---------------------------------------------------------------- inutilização
const ans = (data: Record<string, unknown>, over: Partial<Answer> = {}): Answer => ({ status: 200, data, trusted: true, notSent: false, ...over });
const OK = ans({ situacao: "inutilizada", cstat: "102", protocolo: "135", xml: "<procInutNFe/>" });
function rig(answers: Answer[] = [OK]) {
  const h = open(":memory:"), calls: Record<string, unknown>[] = [];
  h.raw.pragma("foreign_keys = OFF");
  saveKit(h, KIT);
  openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
  const svc = new FiscalService({ allowProduction: false, transport: { health: async () => ({ ok: true, engine: "", message: "" }), call: async (path, body) => { calls.push({ path, ...body }); return answers.shift() ?? assert.fail("chamada inesperada"); } } });
  let n = 0;
  const doc = (number: number, status: string, tp = "1") => {
    const id = `d${++n}`;
    h.raw.prepare("INSERT INTO sales (id,number,terminal_id,cash_session_id,status,subtotal_cents,discount_cents,surcharge_cents,total_cents,paid_cents,change_cents,created_at,completed_at) VALUES (?,?,'t','c','completed',1000,0,0,1000,1000,0,'t','t')").run("s" + id, n);
    h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,message,attempts,created_at,updated_at) VALUES (?,?,'65','2',50,?,'1','{}',?,?,'',0,?,'t')").run(id, "s" + id, number, status, tp, new Date(2026, 5, 1).toISOString());
    return id;
  };
  h.raw.prepare("INSERT INTO fiscal_sequences (environment,series,next_number) VALUES ('2',50,20)").run();
  const go = (first: number, last = first, reason = "numeros pulados por falha") => svc.voidNumbers(h, { series: 50, first, last, reason }, "u");
  const free = () => svc.voids(h).candidates.map((c) => c.number);
  const voids = () => (h.raw.prepare("SELECT status s FROM fiscal_voids ORDER BY created_at, rowid").all() as { s: string }[]).map((r) => r.s);
  return { h, svc, calls, doc, go, free, voids };
}

test("candidatos: buracos e notas mortas; nunca o que pode ter saído nem o que veio antes daqui", () => {
  const r = rig();
  r.doc(10, "authorized"); r.doc(11, "rejected"); r.doc(12, "uncertain"); r.doc(13, "contingency", "9"); r.doc(14, "rejected", "9"); r.doc(15, "cancelled"); r.doc(16, "pending"); r.doc(18, "blocked");
  assert.deepEqual(r.free(), [11, 17, 18, 19]);
  assert.deepEqual(rig().free(), []);
});

test("inutiliza, guarda protocolo e XML, e o número some da lista", async () => {
  const r = rig();
  r.doc(10, "authorized"); r.doc(13, "authorized");
  await r.go(11, 12);
  const c = r.calls[0]!;
  assert.deepEqual([c.path, c.ano, c.serie, c.numero_inicial, c.numero_final, c.ambiente], ["/v1/nfe/inutilizar", 26, 50, 11, 12, "2"]);
  assert.deepEqual([r.free(), r.voids()], [[14, 15, 16, 17, 18, 19], ["done"]]);
  await assert.rejects(r.go(11, 12), /não pode/);
  const dir = mkdtempSync(join(tmpdir(), "starchef-inu-")), d = new Date(), month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  exportXml(r.h, month, dir);
  assert.ok(readdirSync(dir).includes("inutilizacao-2-50-11-12.xml"));
  assert.match(readFileSync(join(dir, `notas-${month}.csv`), "utf8"), /50;11 a 12;inutilizada;;135/);
  rmSync(dir, { recursive: true, force: true });
});

test("recusas antes de qualquer chamada", async () => {
  const r = rig();
  r.doc(10, "authorized"); r.doc(11, "uncertain"); r.doc(13, "rejected");
  for (const [a, b] of [[10, 10], [11, 11], [12, 13 + 90], [9, 9], [13, 12], [1, 1001]] as const) await assert.rejects(r.go(a, b));
  await assert.rejects(r.go(12, 12, "curto"), /15 a 255/);
  saveKit(r.h, { ...KIT, environment: "1" });
  await assert.rejects(r.go(12), /desenvolvimento/);
  assert.equal(r.calls.length, 0);
});

test("resposta perdida: só a mesma faixa repete, e confirma; refazer a nota espera", async () => {
  const r = rig([ans({ erro: "incerto" }, { status: 500 }), ans({ situacao: "inutilizada", cstat: "563" })]);
  r.doc(10, "authorized");
  const id = r.doc(11, "rejected");
  await assert.rejects(r.go(11, 12), /MESMA faixa/);
  assert.deepEqual(r.voids(), ["sending"]);
  await assert.rejects(r.go(11), /exatamente/);
  assert.throws(() => r.svc.retry(r.h, id, bill(), "u"), /sendo inutilizado/);
  await r.go(11, 12);
  assert.deepEqual([r.voids(), r.calls.length], [["done"], 2]);
});

test("SEFAZ recusa, emissor antigo ou não enviado: o número volta a ficar livre", async () => {
  for (const [a, re] of [[ans({ situacao: "rejeitada", cstat: "241", motivo: "já utilizado" }), /241/], [ans({}, { status: 404, trusted: false }), /não faz/], [ans({ mensagem: "parado" }, { status: 0, trusted: false, notSent: true }), /parado/], [ans({ erro: "sem_comunicacao", mensagem: "fora" }, { status: 503 }), /fora/]] as const) {
    const r = rig([a]);
    r.doc(10, "authorized"); r.doc(12, "authorized");
    await assert.rejects(r.go(11), re);
    assert.deepEqual([r.voids(), r.free().includes(11)], [["rejected"], true]);
  }
});

test("nota recusada com número inutilizado é refeita com OUTRO número", async () => {
  const r = rig();
  r.doc(10, "authorized");
  const id = r.doc(11, "rejected");
  await r.go(11);
  r.svc.retry(r.h, id, addPayment(addItem(newSale("x"), { productId: "p", code: "1", description: "X", unit: "UN", unitCents: 1000 }, "i"), "cash", 1000, "p"), "u");
  const d = r.h.raw.prepare("SELECT number, status FROM fiscal_documents WHERE id=?").get(id);
  assert.deepEqual(d, { number: 20, status: "pending" });
  assert.ok(!r.free().includes(11));
});
