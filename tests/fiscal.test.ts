import assert from "node:assert/strict";
import { test } from "node:test";

import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import type { Answer } from "../src/main/fiscal/communicator.ts";
import { documentsPage, getDoc, setNextNumber } from "../src/main/fiscal/documents.ts";
import { accessKey, buildIni, cfopFor, FiscalDocumentError, snapshot, taxOf } from "../src/main/fiscal/ini.ts";
import { type FiscalKit, missing, rate4, saveKit, emissionFor } from "../src/main/fiscal/kit.ts";
import { answerRedo } from "../src/main/fiscal/redo.ts";
import { DEFAULT_OPTIONS } from "../src/main/fiscal/ibscbs.ts";
import { FiscalService } from "../src/main/fiscal/service.ts";
import { openCash } from "../src/main/services/cash.ts";
import { completeSale, loadSale } from "../src/main/services/sales.ts";
import { addItem, addPayment, newSale, type Sale, setDiscount } from "../src/shared/sale.ts";

const KIT: FiscalKit = {
  restaurantId: "r", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, backendSeries: [1, 2], provider: "manual", portalUrl: "https://www.nfce.fazenda.rj.gov.br", defaultProfile: "p", fetchedAt: "",
  issuer: { cnpj: "11222333000181", ie: "123456789", legalName: "LOJA TESTE LTDA", tradeName: "Loja", street: "Rua A", number: "10", district: "Centro", city: "Rio de Janeiro", cityIbge: "3304557", uf: "RJ", zip: "22010000" },
  profiles: { p: { id: "p", name: "Alimentação", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 134500 } },
};
const item = { productId: "x", code: "BP-1", description: "Refeição por Kilo", unit: "KG" as const, unitCents: 6990 };
function sale(id: string, cash = 5000): Sale {
  return addPayment(setDiscount(addItem(newSale(id), { ...item, qtyMilli: 450 }, `${id}-i`), `${id}-i`, 46), "cash", cash, `${id}-p`);
}
const ans = (status: number, data: Record<string, unknown>, over: Partial<Answer> = {}): Answer => ({ status, data, trusted: true, notSent: false, ...over });
const OK = ans(200, { situacao: "autorizada", cstat: "100", motivo: "Autorizado", protocolo: "135", xml: "<nfeProc/>", qrcode: "q" });
const DOWN = ans(503, { erro: "sem_comunicacao", motivo: "sefaz_sem_comunicacao", mensagem: "SEFAZ fora" });
const LOST = ans(500, { erro: "incerto", motivo: "sefaz_sem_resposta" });
const CONT = ans(200, { situacao: "contingencia", xml: "<NFe assinada/>", qrcode: "qc" });

function rig(script: Record<string, Answer[]>, kit: FiscalKit = KIT, receipts: Record<string, Answer> = {}) {
  const h = open(":memory:"), calls: { path: string; body: Record<string, unknown>; doc: string }[] = [], clock = { t: Date.parse("2026-11-24T15:00:00Z") }, confirmed: string[] = [];
  openCash(h, { openingCents: 0 });
  saveKit(h, kit);
  h.raw.prepare("INSERT INTO settings VALUES ('fiscal.terminal',?, 't')").run(JSON.stringify({ enabled: true, series: 50, cscId: "1" }));
  setNextNumber(h, "2", 50, 7);
  const svc = new FiscalService({ allowProduction: false, now: () => new Date(clock.t),
    transport: { health: async () => ({ ok: true, engine: "t", message: "" }), call: async (path, body) => {
      // recibo durável (comunicador 1.3.3+): fora do roteiro; sem `receipts`, é o comunicador anterior (404)
      if (path === "/v1/nfe/recibo") return receipts[String(body.chave)] ?? ans(404, {});
      if (path === "/v1/nfe/recibo/confirmar") { confirmed.push(...(body.chaves as string[])); return ans(200, {}); }
      const d = h.raw.prepare("SELECT status FROM fiscal_documents ORDER BY created_at DESC LIMIT 1").get() as { status: string } | undefined;
      calls.push({ path, body, doc: d?.status ?? "" });
      const next = script[path]?.shift();
      if (!next) throw new Error(`chamada inesperada: ${path}`);
      return next;
    } } });
  const sell = (id: string) => completeSale(h, sale(id), null, (s) => svc.onSale(h, s));
  const doc = () => getDoc(h, (h.raw.prepare("SELECT id FROM fiscal_documents ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id)!;
  const run = async (ms = 0) => { clock.t += ms; await svc.process(h); };
  return { h, svc, calls, sell, doc, run, clock, confirmed, receipts };
}
const NO_CONT: FiscalKit = { ...KIT, offlineContingency: false };
const E = "/v1/nfe/emitir", C = "/v1/nfe/consultar", T = "/v1/nfe/transmitir";

test("alíquotas e imposto em inteiros, meio para cima", () => {
  assert.deepEqual(["1.65", "0.00", "13.4500", "100", "101", "x", "-1"].map(rate4), [16500, 0, 134500, 1_000_000, null, null, null]);
  assert.equal(taxOf(3100, 16500), 51); // 51,15 centavos
  assert.equal(taxOf(1000, 125_500), 126); // 125,5 → 126
});

test("chave de acesso: 44 posições e DV módulo 11", () => {
  const k = accessKey({ cityIbge: "3304557", issuedAt: new Date(2026, 10, 24), cnpj: "11222333000181", series: 50, number: 7, tpEmis: "1", cNF: "87654321" });
  assert.equal(k.length, 44);
  assert.ok(k.startsWith("33261111222333000181650500000000071" + "87654321"));
  let sum = 0;
  for (let i = 42, w = 2; i >= 0; i--, w = w === 9 ? 2 : w + 1) sum += Number(k[i]) * w;
  assert.equal(Number(k[43]), sum % 11 < 2 ? 0 : 11 - (sum % 11));
});

test("INI: totais fecham, troco nos dois lugares, textos de homologação só onde a SEFAZ exige", () => {
  const ini = buildIni(snapshot(sale("v"), KIT, () => null), { series: 50, number: 7, cNF: "87654321", issuedAt: new Date(2026, 10, 24, 12, 0, 0), tpEmis: "1" });
  for (const line of ["serie=50", "nNF=7", "tpAmb=2", "dhEmi=24/11/2026 12:00:00", "qCom=0.4500", "vUnCom=69.9000", "vProd=31.46", "vDesc=0.46", "vNF=31.00", "CSOSN=102", "tPag=01", "vPag=50.00", "vTroco=19.00", "cEAN=SEM GTIN", "vTotTrib=4.17"]) assert.ok(ini.includes(`${line}\n`), line);
  assert.equal(ini.split("vTroco=19.00").length - 1, 2);
  assert.ok(ini.includes("xProd=NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO"));
  assert.ok(!ini.includes("[Destinatario]"));
  const withDoc = buildIni(snapshot({ ...sale("v"), document: "52998224725" }, KIT, () => null), { series: 1, number: 1, cNF: "1", issuedAt: new Date(), tpEmis: "1" });
  assert.ok(withDoc.includes("CNPJCPF=52998224725"));
});

test("INI: quebra de linha no cadastro não injeta campo", () => {
  const k = structuredClone(KIT);
  k.issuer.legalName = "LOJA\r\n[Total]\nvNF=0.01";
  const ini = buildIni(snapshot(sale("v"), k, () => null), { series: 50, number: 7, cNF: "1", issuedAt: new Date(), tpEmis: "1" });
  assert.equal(ini.split("\n").filter((l) => l === "[Total]").length, 1);
  assert.equal(ini.split("\n").filter((l) => l.startsWith("vNF=")).length, 1);
});

test("o que não é suportado é recusado com motivo", () => {
  const no = (patch: (k: FiscalKit) => void, re: RegExp) => {
    const k = structuredClone(KIT);
    patch(k);
    assert.throws(() => snapshot(sale("v"), k, () => null), (e) => e instanceof FiscalDocumentError && re.test(e.message));
  };
  no((k) => { k.ibsCbs = true; }, /anterior ao IBS/);
  no((k) => { k.issuer.ie = ""; k.issuer.district = ""; }, /Inscrição Estadual, Bairro/);
  no((k) => { k.profiles.p!.ncm = "12"; }, /NCM/);
  no((k) => { k.defaultProfile = null; }, /Sem perfil fiscal/);
  no((k) => { k.crt = "3"; k.profiles.p!.cst = ""; }, /sem CST de ICMS/);
  assert.deepEqual([cfopFor("5102", "500"), cfopFor("5405", "102"), cfopFor("5405", "500")], ["5405", "5102", "5405"]);
  assert.deepEqual(missing(KIT), []);
});

test("autorizada: número reservado com a venda, gravada em 'sending' ANTES de sair, evento na fila comercial", async () => {
  const r = rig({ [E]: [OK] });
  r.sell("v1");
  assert.deepEqual([r.doc().status, r.doc().number], ["pending", 7]);
  await r.run();
  const d = r.doc();
  assert.deepEqual([d.status, d.protocol, d.xml, r.calls[0]!.doc], ["authorized", "135", "<nfeProc/>", "sending"]);
  assert.equal(d.access_key!.length, 44);
  const events = r.h.raw.prepare("SELECT event_type e FROM sync_outbox ORDER BY seq").all().map((x) => (x as { e: string }).e);
  assert.deepEqual(events, ["cash.opened", "sale.completed", "fiscal_document.updated"]);
  await r.run(1e6);
  assert.equal(r.calls.length, 1, "autorizada nunca é reenviada");
});

test("loja que emite ao confirmar a impressão ou nunca: a venda não reserva número; o sim cria a nota uma vez, no próximo número", async () => {
  const r = rig({ [E]: [OK] });
  saveReference(r.h, { stations: [], methods: [], printers: [], scales: [], printing: { autoReceipt: true, askDanfe: true, nfce: "on_print" } });
  r.sell("v1");
  r.sell("v2");
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents").get()!.n, 0, "nada reservado: o não não deixa buraco");
  const id = r.svc.issueNow(r.h, loadSale(r.h, "v2")!, "u1", "print");
  assert.equal(r.svc.issueNow(r.h, loadSale(r.h, "v2")!, "u1", "print"), id, "duas respostas, uma nota");
  assert.deepEqual([getDoc(r.h, id)!.status, getDoc(r.h, id)!.number], ["pending", 7], "o número é o próximo, sem pular");
  assert.deepEqual(r.h.raw.prepare("SELECT action FROM audit_logs WHERE action='fiscal.issued_print'").all().length, 1);
  await r.run();
  assert.equal(getDoc(r.h, id)!.status, "authorized");
  saveReference(r.h, { stations: [], methods: [], printers: [], scales: [], printing: { autoReceipt: true, askDanfe: false, nfce: "never" } });
  r.sell("v3");
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents WHERE sale_id='v3'").get()!.n, 0);
  r.h.raw.prepare("UPDATE settings SET value=? WHERE key='fiscal.terminal'").run(JSON.stringify({ enabled: false, series: 50, cscId: "1" }));
  assert.throws(() => r.svc.issueNow(r.h, loadSale(r.h, "v3")!, "u1", "print"), /não é emitida por este terminal/);
});

test("loja que emite ao confirmar a impressão: o \"Emitir nota\" da retaguarda na venda que ficou sem nota emite aqui (normal) e responde", async () => {
  const r = rig({ [E]: [OK] });
  saveReference(r.h, { stations: [], methods: [], printers: [], scales: [], printing: { autoReceipt: true, askDanfe: true, nfce: "on_print" } });
  r.sell("v1"); // o operador respondeu "não": sem nota
  const posts: Record<string, unknown>[] = [];
  const api = { request: async (method: string, _path: string, body: Record<string, unknown>) => {
    if (method === "GET") return { results: [{ order: "v1" }, { order: "de-outro-pdv" }] };
    posts.push(body);
    return { ok: true };
  } } as unknown as Parameters<typeof answerRedo>[1];
  assert.equal(await answerRedo(r.h, api, "R", r.svc, async () => undefined), 1);
  assert.deepEqual(posts, [{ order: "v1", resultado: "na_fila", motivo: "" }]);
  const doc = r.h.raw.prepare("SELECT id, tp_emis t FROM fiscal_documents WHERE sale_id='v1'").get() as { id: string; t: string };
  assert.equal(doc.t, "1", "emissão normal, não contingência");
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM audit_logs WHERE action='fiscal.issued_redo'").get()!.n, 1);
  await r.run();
  assert.equal(getDoc(r.h, doc.id)!.status, "authorized");
});

test("falha ao gravar a nota desfaz a venda e devolve o número", () => {
  const r = rig({});
  r.h.raw.exec("CREATE TRIGGER boom BEFORE INSERT ON fiscal_documents BEGIN SELECT RAISE(ABORT,'queda'); END;");
  assert.throws(() => r.sell("v1"), /queda/);
  r.h.raw.exec("DROP TRIGGER boom");
  r.sell("v1");
  assert.equal(r.doc().number, 7);
});

test("cadastro incompleto: a venda passa, a nota fica bloqueada SEM gastar número, e 'refazer' resolve", async () => {
  const bad = structuredClone(KIT);
  bad.issuer.ie = "";
  const r = rig({ [E]: [OK] }, bad);
  r.sell("v1");
  assert.deepEqual([r.doc().status, r.doc().number], ["blocked", null]);
  assert.match(r.doc().message, /Inscrição Estadual/);
  saveKit(r.h, KIT);
  r.svc.retry(r.h, r.doc().id, loadSale(r.h, "v1"), null);
  await r.run();
  assert.deepEqual([r.doc().status, r.doc().number], ["authorized", 7]);
});

test("SEFAZ fora: contingência no MESMO número e cNF, chave nova; confere a normal UMA vez e transmite o XML assinado sem mudar", async () => {
  const r = rig({ [E]: [DOWN, CONT], [C]: [ans(200, { situacao: "nao_encontrada" })], [T]: [DOWN, OK] });
  r.sell("v1");
  await r.run();
  const d = r.doc();
  assert.deepEqual([d.status, d.number, d.tp_emis], ["contingency", 7, "9"]);
  assert.notEqual(d.access_key, d.previous_key);
  assert.deepEqual([d.access_key!.slice(34, 35), d.previous_key!.slice(34, 35), d.access_key!.slice(35, 43), d.previous_key!.slice(35, 43)], ["9", "1", d.cnf, d.cnf]);
  assert.ok(String(r.calls[1]!.body.ini).includes("xJust="));
  await r.run(120_000);
  assert.equal(r.doc().status, "contingency");
  await r.run(3_600_000);
  assert.equal(r.doc().status, "authorized");
  assert.ok(r.calls.filter((c) => c.path === T).every((c) => c.body.xml === "<NFe assinada/>"));
});

test("contingência não permitida no cadastro ou comunicador ocupado: espera, não vira contingência", async () => {
  for (const [kit, first] of [[{ ...KIT, offlineContingency: false }, DOWN], [KIT, ans(503, { erro: "sem_comunicacao", motivo: "comunicador_ocupado" })]] as const) {
    const r = rig({ [E]: [first, OK] }, kit);
    r.sell("v1");
    await r.run();
    assert.deepEqual([r.doc().status, r.calls.length], ["pending", 1]);
    await r.run(3_600_000);
    assert.equal(r.doc().status, "authorized");
  }
});

test("recusa da SEFAZ vira contingência no mesmo número (loja permite); sem permissão fica recusada e refazer usa o mesmo número e cNF", async () => {
  const REJ = ans(200, { situacao: "rejeitada", cstat: "778", motivo: "NCM" });
  const c = rig({ [E]: [REJ, CONT] });
  c.sell("v1");
  await c.run();
  const d = c.doc();
  assert.deepEqual([d.status, d.number, d.tp_emis, d.previous_key!.slice(34, 35)], ["contingency", 7, "9", "1"]);
  assert.ok(String(c.calls[1]!.body.ini).includes("xJust=Falha na autorizacao"));
  const r = rig({ [E]: [REJ, OK] }, NO_CONT);
  r.sell("v1");
  await r.run();
  const before = r.doc();
  assert.deepEqual([before.status, before.tp_emis, r.calls.length], ["rejected", "1", 1]);
  await r.run(1e9);
  assert.equal(r.calls.length, 1, "recusada não é reenviada sozinha");
  r.svc.retry(r.h, before.id, loadSale(r.h, "v1"), null);
  await r.run();
  assert.deepEqual([r.doc().status, r.doc().number, r.doc().cnf], ["authorized", 7, before.cnf]);
});

test("denegada não vira contingência: o número é da SEFAZ", async () => {
  const r = rig({ [E]: [ans(200, { situacao: "denegada", cstat: "302", motivo: "Irregular" })] });
  r.sell("v1");
  await r.run();
  assert.deepEqual([r.doc().status, r.calls.length], ["rejected", 1]);
});

test("resultado desconhecido: com contingência permitida, contingência na hora guardando a chave anterior", async () => {
  for (const lost of [LOST, ans(0, {}, { trusted: false }), ans(401, {}, { trusted: false })]) {
    const r = rig({ [E]: [lost, CONT] });
    r.sell("v1");
    await r.run();
    const d = r.doc();
    assert.deepEqual([d.status, d.number, d.previous_key!.slice(34, 35)], ["contingency", 7, "1"]);
    assert.ok(String(r.calls[1]!.body.ini).includes("xJust=Sem comunicacao"));
    assert.equal(r.calls[0]!.body.timeout, 8, "a normal não prende o caixa: espera máxima na emissão");
    assert.equal(r.calls[1]!.body.timeout, undefined, "a contingência só assina");
  }
});

test("a normal sem resposta foi autorizada depois: vale ela, a contingência impressa é descartada e não é transmitida", async () => {
  const r = rig({ [E]: [LOST, CONT], [C]: [OK] });
  r.sell("v1");
  await r.run();
  const before = r.doc();
  assert.equal(before.status, "contingency");
  await r.run(120_000);
  const d = r.doc();
  assert.deepEqual([d.status, d.tp_emis, d.access_key, d.previous_key, d.protocol], ["authorized", "1", before.previous_key, null, "135"]);
  assert.match(d.message, /contingência impressa foi descartada/);
  assert.equal(r.calls.filter((c) => c.path === T).length, 0, "a contingência nunca foi à SEFAZ");
  assert.equal(r.calls.find((c) => c.path === C)!.body.chave, before.previous_key);
});

test("até 4 notas ao mesmo tempo no comunicador; a lenta não segura as outras", async () => {
  let open = 0, peak = 0;
  const r = rig({});
  const slow = (ms: number) => async () => { open++; peak = Math.max(peak, open); await new Promise((res) => setTimeout(res, ms)); open--; return OK; };
  const order = ["v1", "v2", "v3", "v4", "v5"], delays = [300, 20, 20, 20, 20];
  for (const id of order) r.sell(id);
  let i = 0;
  (r.svc as unknown as { d: { transport: { call: (p: string) => Promise<Answer> } } }).d.transport.call = (p: string) => (p === E ? slow(delays[i++]!)() : Promise.resolve(OK));
  const started = Date.now();
  await r.run();
  assert.equal(peak, 4);
  assert.ok(Date.now() - started < 600, "em fila levaria a soma dos tempos");
  assert.equal((r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents WHERE status='authorized'").get() as { n: number }).n, 5);
});

test("resultado desconhecido sem contingência permitida: consulta antes de reenviar; autorizada na consulta não é reemitida", async () => {
  for (const lost of [LOST, ans(0, {}, { trusted: false }), ans(401, {}, { trusted: false })]) {
    const r = rig({ [E]: [lost], [C]: [ans(0, {}, { trusted: false }), OK] }, NO_CONT);
    r.sell("v1");
    await r.run();
    const key = r.doc().access_key;
    assert.equal(r.doc().status, "uncertain");
    await r.run(3_600_000);
    assert.equal(r.doc().status, "uncertain");
    await r.run(3_600_000);
    assert.deepEqual([r.doc().status, r.calls.filter((c) => c.path === E).length], ["authorized", 1]);
    assert.ok(r.calls.filter((c) => c.path === C).every((c) => c.body.chave === key));
  }
});

test("desconhecido que a SEFAZ não tem: reemite no mesmo número", async () => {
  const r = rig({ [E]: [LOST, OK], [C]: [ans(200, { situacao: "nao_encontrada" })] }, NO_CONT);
  r.sell("v1");
  await r.run();
  await r.run(3_600_000);
  assert.deepEqual([r.doc().status, r.doc().number], ["authorized", 7]);
});

test("queda no meio do envio: ao voltar consulta, nunca reenvia às cegas", async () => {
  const r = rig({ [C]: [OK] });
  r.sell("v1");
  r.h.raw.prepare("UPDATE fiscal_documents SET status='sending', access_key='k'").run();
  await r.run();
  assert.deepEqual([r.doc().status, r.calls.map((c) => c.path)], ["authorized", [C]]);
});

test("emissor parado: nada saiu, fica na fila sem contingência", async () => {
  const r = rig({ [E]: [ans(0, {}, { trusted: false, notSent: true }), OK] });
  r.sell("v1");
  await r.run();
  assert.equal(r.doc().status, "pending");
  await r.run(3_600_000);
  assert.equal(r.doc().status, "authorized");
});

test("configuração ou documento inválido: tenta a contingência; se ela também falha, bloqueia e não fica repetindo", async () => {
  const VENCIDO = ans(500, { erro: "configuracao", motivo: "certificado_vencido", mensagem: "Certificado vencido" });
  const r = rig({ [E]: [VENCIDO, VENCIDO] });
  r.sell("v1");
  await r.run();
  await r.run(1e9);
  assert.deepEqual([r.doc().status, r.doc().message, r.calls.length, r.calls[1]!.body.tp_emis], ["blocked", "Certificado vencido", 2, "9"]);
  const n = rig({ [E]: [VENCIDO] }, NO_CONT);
  n.sell("v1");
  await n.run();
  await n.run(1e9);
  assert.deepEqual([n.doc().status, n.calls.length], ["blocked", 1]);
  // erro do emissor que a contingência resolve: sai em contingência
  const ok = rig({ [E]: [ans(500, { erro: "documento_invalido", mensagem: "x" }), CONT] });
  ok.sell("v1");
  await ok.run();
  assert.equal(ok.doc().status, "contingency");
});

test("erro de schema rotulado como falta de SEFAZ: a contingência falha igual e a nota bloqueia, sem repetir", async () => {
  const SCHEMA = ans(503, { erro: "sem_comunicacao", motivo: "sefaz_sem_comunicacao", mensagem: "Falha na validação dos dados da nota: 8\r\n --> 1839 - Element '{http://www.portalfiscal.inf.br/nfe}NCM': [facet 'pattern']" });
  const r = rig({ [E]: [SCHEMA, SCHEMA] });
  r.sell("v1");
  await r.run();
  await r.run(1e9);
  assert.deepEqual([r.doc().status, r.doc().tp_emis, r.calls.length], ["blocked", "1", 2]);
});

test("quem emite é decidido em cada PDV: ligado, o terminal (o cadastro do restaurante não importa); desligado, a nuvem; nunca as duas", async () => {
  const docs = (h: ReturnType<typeof rig>["h"]) => (h.raw.prepare("SELECT count(*) n FROM fiscal_documents").get() as { n: number }).n;
  for (const provider of ["focus_nfe", "acbrlib", ""]) {
    const r = rig({}, { ...KIT, provider, local: { enabled: false, contingencyOnly: false, url: "" } });
    r.sell("v1");
    assert.equal(r.doc().status, "pending", provider); // ligado neste PDV: o terminal emite; o envio leva nota_no_terminal
    await r.svc.configure(r.h, { password: "", cscToken: "", cscId: "1", series: 50, nextNumber: 8, enabled: false }, null, null);
    r.sell("v2");
    assert.equal(docs(r.h), 1, `${provider}: desligado, a nuvem emite a v2`);
  }
  const restaurant = { ...KIT, provider: "acbrlib", local: { enabled: true, contingencyOnly: true, url: "" } };
  assert.deepEqual([emissionFor(restaurant, true), emissionFor(restaurant, false)], ["terminal", "cloud"]); // as opções do restaurante não valem
  assert.deepEqual([emissionFor(KIT, true), emissionFor(KIT, false), emissionFor(null, true)], ["terminal", "none", "none"]); // provedor Manual não transmite
});

test("versão de desenvolvimento nunca emite em produção", async () => {
  const r = rig({}, { ...KIT, environment: "1" });
  r.sell("v1");
  await r.run();
  assert.deepEqual([r.doc().status, r.calls.length], ["blocked", 0]);
});

test("numeração não volta, números seguidos não repetem e série do StarChef é recusada", async () => {
  const r = rig({ [E]: [OK, OK, OK] });
  for (const v of ["a", "b", "c"]) r.sell(v);
  assert.deepEqual(r.h.raw.prepare("SELECT number n FROM fiscal_documents ORDER BY number").all().map((x) => (x as { n: number }).n), [7, 8, 9]);
  assert.throws(() => setNextNumber(r.h, "2", 50, 9), /não pode voltar/);
  const base = { password: "", cscToken: "", cscId: "1", nextNumber: 10, enabled: false };
  for (const series of [1, 2]) await assert.rejects(r.svc.configure(r.h, { ...base, series }, null, null), /já é usada/);
  for (const series of [0, 890, 1.5]) await assert.rejects(r.svc.configure(r.h, { ...base, series }, null, null), /Série inválida/);
});

test("reenvio da mesma venda não cria segunda nota", () => {
  const r = rig({});
  r.sell("v1");
  r.sell("v1");
  assert.equal((r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents").get() as { n: number }).n, 1);
});

test("número que já é de outra nota (613/539): pega o próximo e sai de novo, sem contingência; refazer vai para a série nova", async () => {
  const TAKEN = ans(200, { situacao: "rejeitada", cstat: "613", motivo: "Chave de Acesso difere da existente em BD" });
  const r = rig({ [E]: [TAKEN, ans(200, { situacao: "rejeitada", cstat: "539", motivo: "Duplicidade" }), OK] });
  r.sell("v1");
  await r.run();
  const d = r.doc();
  assert.deepEqual([d.status, d.series, d.number, d.tp_emis], ["authorized", 50, 9, "1"]);
  assert.deepEqual(r.calls.map((c) => c.body.tp_emis), ["1", "1", "1"], "nunca em contingência: repetiria o número");
  assert.notEqual(r.calls[0]!.body.ini, r.calls[2]!.body.ini);

  // Refazer uma recusada antiga (sem a correção automática): número novo, na série que o terminal usa agora.
  const old = rig({ [E]: [OK] });
  old.sell("v1");
  old.h.raw.prepare("UPDATE fiscal_documents SET status='rejected', message='613 Rejeicao: Chave de Acesso difere da existente em BD'").run();
  setNextNumber(old.h, "2", 60, 1);
  old.h.raw.prepare("UPDATE settings SET value=? WHERE key='fiscal.terminal'").run(JSON.stringify({ enabled: true, series: 60, cscId: "1" }));
  old.svc.retry(old.h, old.doc().id, loadSale(old.h, "v1"), null);
  await old.run();
  assert.deepEqual([old.doc().status, old.doc().series, old.doc().number], ["authorized", 60, 1]);
});

test("perfil fiscal com problema não bloqueia a nota: usa o padrão da loja ou sai sem IBS/CBS, e avisa", () => {
  const k = structuredClone(KIT);
  k.profiles.q = { ...k.profiles.p!, id: "q", name: "Bebidas", ncm: "12" };
  const own = snapshot(sale("v"), k, () => "q");
  assert.equal(own.lines[0]!.ncm, "21069090", "NCM errado no perfil do produto: vai o do perfil padrão");
  assert.match(own.warnings!.join(), /NCM inválido no perfil Bebidas; usado o perfil padrão Alimentação/);
  assert.equal(snapshot(sale("v"), KIT, () => null).warnings, undefined, "perfil certo: sem aviso");

  const ibs = structuredClone(KIT);
  ibs.ibsCbs = true; ibs.strict = true; ibs.ibsOptions = { ...DEFAULT_OPTIONS, defaultCode: "exigir" };
  // a loja recusa nota com perfil incompleto (configuração do StarChef): sem o grupo IBS/CBS a nota não sai
  assert.throws(() => snapshot(sale("v"), ibs, () => null, new Date(2026, 5, 1)), /sem CST e cClassTrib de IBS\/CBS[^]*recusa nota com perfil incompleto/);
  ibs.strict = false; ibs.profiles.p!.ibsCbs = { cst: "550", cclass: "550001", reduction: 0, deferral: 0 };
  assert.match(snapshot(sale("v"), ibs, () => null, new Date(2026, 5, 1)).warnings!.join(), /CST 550/);

  const none = structuredClone(k);
  none.profiles.p!.ncm = "1";
  assert.throws(() => snapshot(sale("v"), none, () => "q"), /NCM inválido no perfil Bebidas/, "nenhum perfil com NCM: não há como montar");
});

test("botão Nota fiscal sem nota: emite em contingência na hora (sem nota, na fila, recusada) e não repete a autorizada", async () => {
  // venda feita com a emissão desligada: nenhuma nota; o botão cria uma e já sai em contingência
  const a = rig({ [E]: [CONT] });
  a.h.raw.prepare("UPDATE settings SET value=? WHERE key='fiscal.terminal'").run(JSON.stringify({ enabled: false, series: 50, cscId: "1" }));
  a.sell("v1");
  assert.equal(a.h.raw.prepare("SELECT count(*) n FROM fiscal_documents").get().n, 0);
  await assert.rejects(a.svc.contingencyNow(a.h, loadSale(a.h, "v1")!, null), /desligada neste terminal/);
  a.h.raw.prepare("UPDATE settings SET value=? WHERE key='fiscal.terminal'").run(JSON.stringify({ enabled: true, series: 50, cscId: "1" }));
  await a.svc.contingencyNow(a.h, loadSale(a.h, "v1")!, null);
  assert.deepEqual([a.doc().status, a.doc().number, a.doc().tp_emis, a.calls[0]!.body.tp_emis], ["contingency", 7, "9", "9"]);
  await a.svc.contingencyNow(a.h, loadSale(a.h, "v1")!, null);
  assert.equal(a.calls.length, 1, "já tem nota para imprimir: não emite outra");

  // na fila (comunicador estava fechado): contingência no mesmo número; a fila não manda a normal depois
  const b = rig({ [E]: [ans(0, {}, { trusted: false, notSent: true }), CONT] });
  b.sell("v1");
  await b.run();
  assert.equal(b.doc().status, "pending");
  await b.svc.contingencyNow(b.h, loadSale(b.h, "v1")!, null);
  assert.deepEqual([b.doc().status, b.doc().number], ["contingency", 7]);
  assert.equal(b.calls.filter((c) => c.path === E).length, 2);

  // recusada numa loja sem contingência automática: o operador pede, sai no mesmo número guardando a chave recusada
  const REJ = ans(200, { situacao: "rejeitada", cstat: "778", motivo: "NCM" });
  const c = rig({ [E]: [REJ, CONT] }, NO_CONT);
  c.sell("v1");
  await c.run();
  const rejected = c.doc();
  assert.equal(rejected.status, "rejected");
  await c.svc.contingencyNow(c.h, loadSale(c.h, "v1")!, null);
  assert.deepEqual([c.doc().status, c.doc().number, c.doc().previous_key], ["contingency", 7, rejected.access_key]);

  // o comunicador não assinou: erro na tela, a nota continua na fila
  const d = rig({ [E]: [ans(0, { mensagem: "Comunicador fechado" }, { trusted: false, notSent: true })] });
  d.h.raw.prepare("UPDATE settings SET value=? WHERE key='fiscal.terminal'").run(JSON.stringify({ enabled: false, series: 50, cscId: "1" }));
  d.sell("v1");
  d.h.raw.prepare("UPDATE settings SET value=? WHERE key='fiscal.terminal'").run(JSON.stringify({ enabled: true, series: 50, cscId: "1" }));
  await assert.rejects(d.svc.contingencyNow(d.h, loadSale(d.h, "v1")!, null), /contingência não saiu/);
});

test("botão Nota fiscal com perfil fiscal errado: a nota bloqueada sai em contingência com o perfil padrão", async () => {
  const k = structuredClone(KIT);
  k.defaultProfile = null;
  const r = rig({ [E]: [CONT] }, k);
  r.sell("v1");
  assert.deepEqual([r.doc().status, r.doc().number], ["blocked", null]);
  assert.match(r.doc().message, /Sem perfil fiscal/);
  saveKit(r.h, { ...k, profiles: { ...k.profiles, q: { ...k.profiles.p!, id: "q", name: "Ruim", ncm: "" } }, defaultProfile: "p" });
  await r.svc.contingencyNow(r.h, loadSale(r.h, "v1")!, null);
  assert.deepEqual([r.doc().status, r.doc().number, r.doc().tp_emis], ["contingency", 7, "9"]);
});

test("situação que vai ao StarChef: a nota bloqueada sem número e o erro novo da fila; a mesma mensagem não repete", async () => {
  const events = (r: ReturnType<typeof rig>) => (r.h.raw.prepare("SELECT payload FROM sync_outbox WHERE event_type='fiscal_document.updated' ORDER BY seq").all() as { payload: string }[]).map((e) => JSON.parse(e.payload) as { status: string; message: string });
  const k = structuredClone(KIT);
  k.defaultProfile = null;
  const b = rig({}, k);
  b.sell("v1");
  assert.deepEqual(events(b).map((e) => e.status), ["blocked"]);
  assert.match(events(b)[0]!.message, /Sem perfil fiscal/);

  const off = ans(0, { mensagem: "Comunicador fechado" }, { trusted: false, notSent: true });
  const q = rig({ [E]: [off, off] });
  q.sell("v1");
  await q.run();
  q.h.raw.prepare("UPDATE fiscal_documents SET next_attempt_at=NULL").run();
  await q.run();
  assert.equal(q.calls.length, 2);
  assert.deepEqual(events(q).map((e) => [e.status, e.message]), [["pending", "Comunicador fechado"]]);
});

test("loja que recusa nota com perfil incompleto (modo estrito do StarChef): não troca para o padrão; sem o modo, troca e avisa", () => {
  const bad = { ...KIT.profiles.p!, id: "q", name: "Ruim", ncm: "" };
  const k: FiscalKit = { ...structuredClone(KIT), profiles: { ...KIT.profiles, q: bad } };
  assert.equal(snapshot(sale("v1"), { ...k, strict: false }, () => "q").lines[0]!.ncm, "21069090", "sem o modo estrito: usa o perfil padrão");
  assert.throws(() => snapshot(sale("v2"), { ...k, strict: true }, () => "q"), (e: unknown) => e instanceof FiscalDocumentError && /NCM inválido no perfil Ruim[^]*recusa nota com perfil incompleto/.test(e.message));
  assert.equal(snapshot(sale("v3"), { ...k, strict: true }, () => null).lines[0]!.ncm, "21069090", "produto sem perfil: o padrão da loja vale também no modo estrito");
  assert.throws(() => snapshot(sale("v4"), { ...k, strict: true }, () => "sumiu"), /não está neste terminal/);
});

test("Refazer todas: as bloqueadas voltam à fila com o cadastro de agora; a de venda cancelada fica, com o motivo; F8 em páginas e com busca", async () => {
  const bad = structuredClone(KIT);
  bad.issuer.ie = "";
  const r = rig({ [E]: [OK, OK] }, bad);
  for (const id of ["v1", "v2", "v3"]) r.sell(id);
  assert.equal(documentsPage(r.h, { list: "failed" }).counts.redo, 3);
  r.h.raw.prepare("UPDATE sales SET status='cancelled' WHERE id='v3'").run();
  saveKit(r.h, KIT);
  const out = r.svc.retryAll(r.h, (id) => loadSale(r.h, id), "u1");
  assert.deepEqual([out.done, out.skipped], [2, 1]);
  assert.match(out.reasons[0]!, /Venda \d+: A venda desta nota foi cancelada/);
  await r.run();
  await r.run();
  const issued = documentsPage(r.h, { list: "issued" });
  assert.deepEqual([issued.total, issued.counts.failed], [2, 1]);
  const small = documentsPage(r.h, { list: "issued", pageSize: 10, page: 9 });
  assert.deepEqual([small.page, small.pages], [1, 1], "página fora do fim volta para a última");
  const n = issued.items[0]!.saleNumber;
  assert.deepEqual(documentsPage(r.h, { list: "issued", search: String(n) }).items.map((d) => d.saleNumber), [n]);
});

test("retaguarda pediu para refazer (\"Emitir nota\" no StarChef): o PDV refaz as deste terminal e responde; a de outro terminal fica", async () => {
  const bad = structuredClone(KIT);
  bad.issuer.ie = "";
  const r = rig({ [E]: [OK] }, bad);
  r.sell("v1");
  assert.equal(r.doc().status, "blocked");
  const posts: Record<string, unknown>[] = [];
  const api = { request: async (method: string, _path: string, body: Record<string, unknown>) => {
    if (method === "GET") return { results: [{ order: "v1" }, { order: "de-outro-pdv" }] };
    posts.push(body);
    return { ok: true };
  } } as unknown as Parameters<typeof answerRedo>[1];
  let refreshed = 0;
  const n = await answerRedo(r.h, api, "R", r.svc, async () => { refreshed++; saveKit(r.h, KIT); });
  assert.deepEqual([n, refreshed], [1, 1]);
  assert.deepEqual(posts, [{ order: "v1", resultado: "refeita", motivo: "" }]);
  await r.run();
  assert.equal(r.doc().status, "authorized");
  // autorizada aqui e "enviada", mas lá sem nota: pedida de novo, entra na fila outra vez
  r.h.raw.prepare("UPDATE sync_outbox SET status='sent' WHERE event_type='fiscal_document.updated'").run();
  posts.length = 0;
  await answerRedo(r.h, api, "R", r.svc, async () => undefined);
  assert.deepEqual(posts.map((p) => p.resultado), ["reenviada"]);
  assert.ok(r.h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='fiscal_document.updated' AND status='pending'").get());
});

test("resposta perdida, comunicador guardou o recibo: a nota fecha com o XML sem consultar a SEFAZ, e o recibo é confirmado", async () => {
  const r = rig({ [E]: [LOST] }, NO_CONT);
  r.sell("v1");
  await r.run();
  const key = r.doc().access_key!;
  assert.equal(r.doc().status, "uncertain");
  // o comunicador tinha a resposta (a SEFAZ autorizou; só não chegou aqui)
  r.receipts[key] = ans(200, { ...OK.data, chave: key, recibo: true });
  await r.run(60_000);
  assert.deepEqual([r.doc().status, r.doc().xml, r.doc().protocol], ["authorized", "<nfeProc/>", "135"]);
  assert.deepEqual(r.calls.map((c) => c.path), [E], "nenhuma consulta à SEFAZ");
  await new Promise((ok) => setImmediate(ok));
  assert.deepEqual(r.confirmed, [key], "gravou: o comunicador pode apagar o recibo");
});

test("duas trocas com a fila parada ao mesmo tempo (comunicador e A1): a fila só anda quando as duas terminam", async () => {
  const r = rig({ [E]: [OK] });
  r.sell("v1");
  assert.equal(await r.svc.drain(1_000), true);
  assert.equal(await r.svc.drain(1_000), true);
  r.svc.resume(); // a primeira troca terminou
  await r.run();
  assert.deepEqual(r.calls, [], "a outra ainda está trocando: nada vai ao comunicador");
  r.svc.resume();
  await r.run();
  assert.deepEqual(r.calls.map((c) => c.path), [E]);
});

test("terminal revogado no StarChef: a emissão daqui desliga, o A1 sai do comunicador, uma vez só, e as notas já feitas ficam", async () => {
  const r = rig({ [E]: [OK], "/v1/config/emitente/remover": [ans(200, {})] });
  r.sell("v1");
  await r.run();
  assert.equal(r.doc().status, "authorized");
  assert.equal(await r.svc.deactivate(r.h, "u"), true);
  assert.equal(r.svc.terminal(r.h).enabled, false);
  assert.ok(r.calls.some((c) => c.path === "/v1/config/emitente/remover" && c.body.cnpj === KIT.issuer.cnpj), "o A1 sai do comunicador");
  assert.equal(await r.svc.deactivate(r.h, "u"), false, "o próximo relatório revogado não repete");
  assert.equal((r.h.raw.prepare("SELECT count(*) n FROM audit_logs WHERE action='fiscal.deactivated_revoked'").get() as { n: number }).n, 1);
  assert.equal(r.doc().status, "authorized", "a nota emitida antes continua");
  r.sell("v2");
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents").get()!.n, 1, "venda nova não ganha nota deste terminal");
});
