import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";

import { type ApiClient, ApiError } from "../src/main/backend/api.ts";
import { DomainError } from "../src/main/services/common.ts";
import { fetchReference, saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { ascii, drawerPulse, qrCode, ticket } from "../src/main/hardware/printers/escpos.ts";
import { danfe, saleReceipt, wrap } from "../src/main/hardware/printers/receipts.ts";
import { fit, PrintService } from "../src/main/hardware/printers/service.ts";
import { PrinterError, send } from "../src/main/hardware/printers/transport.ts";
import type { Snapshot } from "../src/main/fiscal/ini.ts";
import { openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { parsePrinterSettings, PRINTER_DEFAULTS, type PrinterSettings } from "../src/shared/printer.ts";
import type { DanfeQuestion } from "../src/shared/ipc.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const P: PrinterSettings = { ...PRINTER_DEFAULTS, connection: "network", target: "127.0.0.1", drawer: true };
const has = (b: Uint8Array, seq: number[]) => Buffer.from(b).includes(Buffer.from(seq));
const sale = (id = "v", method: "cash" | "pix" = "cash") => addPayment(addItem(newSale(id), { productId: "p", code: "K", description: "Refeição por Kilo com nome bem comprido para quebrar a linha", unit: "KG", unitCents: 6990, qtyMilli: 450 }, `${id}i`), method, method === "cash" ? 5000 : 3146, `${id}p`);

test("texto: acento vira letra base; comando escondido no cadastro é descartado", () => {
  assert.equal(Buffer.from(ascii("Ação – pão º ©")).toString(), "Acao - pao o ?");
  assert.equal(Buffer.from(ascii("X\u001bp\u0000\u001d\u0056\nY")).toString(), "XpVY");
});

test("gaveta: pino 2/5 e tempos em passos de 2 ms", () => {
  assert.deepEqual(drawerPulse({ drawerPin: 2, drawerOnMs: 50, drawerOffMs: 500 }), [0x1b, 0x70, 0, 25, 250]);
  assert.deepEqual(drawerPulse({ drawerPin: 5, drawerOnMs: 1, drawerOffMs: 9999 }), [0x1b, 0x70, 1, 1, 255]);
});

test("cupom: avança antes de cortar e a gaveta vem depois do corte, no mesmo trabalho", () => {
  const b = Buffer.from(ticket("LOJA\nTOTAL 1,00", P, { openDrawer: true }));
  const feed = b.lastIndexOf(Buffer.from([0x1b, 0x64, 7])), cut = b.lastIndexOf(Buffer.from([0x1d, 0x56, 0])), drawer = b.lastIndexOf(Buffer.from([0x1b, 0x70]));
  assert.ok(feed > 0 && feed < cut && cut < drawer);
  assert.equal(has(ticket("x", { ...P, cut: false }), [0x1d, 0x56, 0]), false);
  assert.deepEqual(qrCode("x".repeat(701)), []);
  assert.ok(has(Uint8Array.from(qrCode("https://nfce")), [...Buffer.from("https://nfce")]));
});

test("cupom da venda no modelo do StarChef (recibo): cabeçalho da loja, itens, totais e o nome da forma do cadastro", () => {
  const establishment = { tradeName: "Burger Palace", legalName: "Burger Palace Ltda", cnpj: "00.000.000/3491-00", ie: "", phone: "(21) 3000-0100", address: "Av. Atlântica, 500", city: "São Paulo", state: "SP", zip: "01000-000" };
  for (const columns of [42, 32]) {
    const t = saleReceipt(sale(), { store: { name: "Burger Palace", operator: "Maria" }, number: 7, at: "2026-11-24T15:00:00Z", columns, establishment, method: (m) => (m === "cash" ? "Dinheiro" : "") });
    assert.ok(t.split("\n").every((l) => l.length <= columns), t);
    for (const part of ["BURGER PALACE", "RECIBO DE VENDA - NAO E DOCUMENTO FISCAL", "CNPJ: 00.000.000/3491-00", "Telefone: (21) 3000-0100", "Pedido nº 7", "BALCAO", "Operador: Maria", "FORMA(S) DE PAGAMENTO", "Obrigado pela preferência!"]) assert.ok(t.replace(/\s+/g, " ").includes(part), `${part}\n${t}`);
    if (columns === 42) assert.match(t, /0\.45 x Refei.*R\$ 31\.46[\s\S]*Subtotal +R\$ 31\.46[\s\S]*TOTAL +R\$ 31\.46[\s\S]*Dinheiro +R\$ 50\.00\nTroco +R\$ 18\.54/);
  }
  assert.deepEqual(wrap("a".repeat(10), 4), ["aaaa", "aaaa", "aa"]);
});

test("DANFE: homologação, contingência, chave, tributos (mesmo zerados) e consumidor", () => {
  const snapshot = { environment: "2", crt: "1", issuer: { cnpj: "11222333000181", ie: "1", legalName: "LOJA LTDA", tradeName: "Loja", street: "Rua A", number: "1", district: "C", city: "Rio", cityIbge: "3304557", uf: "RJ", zip: "1" },
    lines: [{ code: "1", description: "Cola", unit: "UN", qtyMilli: 1000, unitCents: 700, vProd: 700, vDesc: 50, vOutro: 0, approx: 0 }], document: "52998224725", payments: [{ tPag: "01", cents: 1000 }], change: 350, total: 650 } as unknown as Snapshot;
  const key = "33261111222333000181650500000000071876543211";
  const t = danfe({ snapshot, series: 50, number: 7, accessKey: key, protocol: null, issuedAt: "2026-11-24T15:00:00Z", contingency: true, portalUrl: "https://www.nfce.fazenda.rj.gov.br", hasQr: false, copy: "Via Consumidor" }, 42);
  assert.ok(t.split("\n").every((l) => l.length <= 42), t);
  const flat = t.replace(/\s+/g, " ");
  for (const part of ["SEM VALOR FISCAL", "EMITIDA EM CONTINGENCIA", "11.222.333/0001-81", "DESCONTO R$ -0,50", "TOTAL A PAGAR R$ 6,50", "TROCO 3,50", "12.741", "CPF: 52998224725", "Serie 50", "QR CODE INDISPONIVEL", "Via Consumidor"]) assert.ok(flat.includes(part), `${part}\n${t}`);
  assert.ok(t.replace(/\s/g, "").includes(key));
  assert.ok(!t.includes("PROTOCOLO"));
});

test("configuração inválida é recusada", () => {
  const ok = { connection: "network", target: "192.168.0.50", port: 9100 };
  assert.ok(parsePrinterSettings(ok));
  for (const bad of [{ connection: "x" }, { target: "" }, { target: "a b;rm" }, { port: 0 }, { drawerOnMs: 9999 }, { connection: "serial", target: "C:\\x" }, { connection: "windows", target: "x\u0000y" }]) assert.throws(() => parsePrinterSettings({ ...ok, ...bad }), TypeError);
});

test("rede: entrega todos os bytes; impressora fora do ar vira aviso claro", async () => {
  const got: Buffer[] = [];
  const server = createServer((s) => s.on("data", (d) => got.push(d)));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port, bytes = ticket("linha\n".repeat(3000), P);
  await send({ ...P, port }, bytes);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(Buffer.concat(got).length, bytes.length);
  await new Promise((r) => server.close(r));
  await assert.rejects(send({ ...P, port }, bytes), PrinterError);
});

test("fila do Windows inexistente é recusada sem travar", { skip: process.platform !== "win32" }, async () => {
  await assert.rejects(send({ ...P, connection: "windows", target: "Impressora Que Nao Existe 123" }, ticket("x", P)), /não existe/);
});

function rig(over: Partial<PrinterSettings> = {}) {
  const h = open(":memory:"), jobs: Buffer[] = [], errors: string[] = [], asks: DanfeQuestion[] = [], state = { fail: false };
  openCash(h, { openingCents: 0 });
  const svc = new PrintService({ store: () => ({ name: "Loja", operator: "Ana" }), onError: (m) => errors.push(m), ask: (q) => asks.push(q), send: async (_p, b) => { if (state.fail) throw new PrinterError("sem papel"); jobs.push(Buffer.from(b)); } });
  svc.configure({ ...P, ...over });
  const doc = (saleId: string, status: string, created = new Date().toISOString()) => h.raw.prepare(`INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,qrcode,message,issued_at,attempts,created_at,updated_at)
    VALUES (?,?,'65','2',50,?,'1',?,?,'1',?,'https://qr','',?,0,?,?)`).run(`d-${saleId}`, saleId, Math.floor(Math.random() * 1e6), JSON.stringify({ environment: "2", issuer: { cnpj: "1", ie: "", legalName: "L", tradeName: "L", street: "", number: "", district: "", city: "", uf: "" }, lines: [], document: null, payments: [], change: 0, total: 0 }), status, "3".repeat(44), created, created, created);
  const loja = (printing: { autoReceipt: boolean; askDanfe: boolean }) => saveReference(h, { stations: [], methods: [], printers: [], scales: [], printing });
  return { h, svc, jobs, errors, asks, state, doc, loja, settle: () => new Promise((r) => setTimeout(r, 20)) };
}

test("depois da venda: cupom com gaveta no dinheiro; no PIX a gaveta não abre", async () => {
  const r = rig();
  completeSale(r.h, sale("a"));
  completeSale(r.h, sale("b", "pix"));
  r.svc.afterSale(r.h, "a");
  r.svc.afterSale(r.h, "b");
  await r.settle();
  assert.deepEqual(r.jobs.map((j) => has(j, [0x1b, 0x70])), [true, false]);
});

test("com NFC-e o cupom não sai: sai o DANFE, uma vez só; contingência em duas vias", async () => {
  const r = rig();
  completeSale(r.h, sale("a"));
  r.doc("a", "pending");
  r.svc.afterSale(r.h, "a");
  await r.settle();
  assert.equal(r.jobs.length, 1, "só o pulso da gaveta");
  assert.equal(r.jobs[0]!.length, 5);
  r.h.raw.prepare("UPDATE fiscal_documents SET status='authorized'").run();
  r.svc.afterFiscal(r.h);
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 2);
  assert.ok(r.jobs[1]!.includes("https://qr"));
  completeSale(r.h, sale("c"));
  r.doc("c", "contingency");
  r.svc.afterFiscal(r.h);
  r.h.raw.prepare("UPDATE fiscal_documents SET status='authorized'").run();
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 4, "duas vias, e autorizar depois não reimprime");
});

test("nota antiga não sai sozinha; nota bloqueada não deixa o cliente sem cupom", async () => {
  const r = rig({ drawer: false });
  completeSale(r.h, sale("a"));
  r.doc("a", "authorized", new Date(Date.now() - 3_600_000).toISOString());
  r.svc.afterFiscal(r.h);
  completeSale(r.h, sale("b"));
  r.doc("b", "blocked");
  r.svc.afterSale(r.h, "b");
  await r.settle();
  assert.equal(r.jobs.length, 1);
  assert.ok(r.jobs[0]!.includes("NAO E DOCUMENTO FISCAL"));
});

test("loja com recibo automático desligado (StarChef): o cupom não sai sozinho, a gaveta abre e o recibo sai pelo botão", async () => {
  const r = rig();
  r.loja({ autoReceipt: false, askDanfe: false });
  completeSale(r.h, sale("a"));
  r.svc.afterSale(r.h, "a");
  await r.settle();
  assert.equal(r.jobs.length, 1);
  assert.equal(r.jobs[0]!.length, 5, "só o pulso da gaveta");
  await r.svc.receipt(r.h, "a");
  assert.ok(r.jobs[1]!.includes("NAO E DOCUMENTO FISCAL"));
});

test("loja que pergunta antes do DANFE: pergunta ao concluir a venda; sim sai quando a nota ficar pronta, não fica sem papel", async () => {
  const r = rig({ drawer: false });
  r.loja({ autoReceipt: true, askDanfe: true });
  completeSale(r.h, sale("a"));
  r.doc("a", "pending");
  r.svc.afterSale(r.h, "a");
  assert.deepEqual(r.asks.map((q) => q.saleId), ["a"], "pergunta já, com a nota ainda sendo emitida");
  assert.equal(await r.svc.asked(r.h, "d-a"), false, "ainda não pronta: fica combinado");
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 0);
  r.h.raw.prepare("UPDATE fiscal_documents SET status='authorized' WHERE id='d-a'").run();
  r.svc.afterFiscal(r.h);
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 1, "saiu sozinha, uma vez");
  assert.ok(r.jobs[0]!.includes("https://qr"));

  // Não: a nota fica pronta e nada sai.
  completeSale(r.h, sale("b"));
  r.doc("b", "pending");
  r.svc.afterSale(r.h, "b");
  r.svc.declined(r.h, "d-b");
  r.h.raw.prepare("UPDATE fiscal_documents SET status='contingency' WHERE id='d-b'").run();
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 1);

  // Sem resposta ainda: a nota pronta espera; o sim depois imprime na hora (contingência: duas vias).
  completeSale(r.h, sale("c"));
  r.doc("c", "pending");
  r.svc.afterSale(r.h, "c");
  r.h.raw.prepare("UPDATE fiscal_documents SET status='contingency' WHERE id='d-c'").run();
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 1);
  assert.equal(await r.svc.asked(r.h, "d-c"), true);
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 3, "contingência: duas vias, uma vez só");

  // Sim e a nota não saiu: avisa.
  completeSale(r.h, sale("e"));
  r.doc("e", "pending");
  await r.svc.asked(r.h, "d-e");
  r.h.raw.prepare("UPDATE fiscal_documents SET status='rejected', message='462 CSC' WHERE id='d-e'").run();
  r.svc.afterFiscal(r.h);
  assert.match(r.errors.at(-1) ?? "", /não saiu: 462 CSC/);
  await assert.rejects(r.svc.asked(r.h, "nao-existe"), /não está mais disponível/);

  // Nota bloqueada já na venda: não pergunta (sai o cupom).
  completeSale(r.h, sale("f"));
  r.doc("f", "blocked");
  r.svc.afterSale(r.h, "f");
  assert.equal(r.asks.some((q) => q.saleId === "f"), false);

  // Loja sem recibo automático: a bloqueada pergunta com o motivo, e o sim imprime o cupom não fiscal.
  await r.settle();
  r.loja({ autoReceipt: false, askDanfe: true });
  completeSale(r.h, sale("g"));
  r.doc("g", "blocked");
  r.h.raw.prepare("UPDATE fiscal_documents SET message='Sem perfil fiscal: cenoura.' WHERE id='d-g'").run();
  const before = r.jobs.length;
  r.svc.afterSale(r.h, "g");
  await r.settle();
  assert.equal(r.jobs.length, before, "nada sai sozinho");
  assert.deepEqual(r.asks.filter((q) => q.saleId === "g").map((q) => q.problem), ["Sem perfil fiscal: cenoura."]);
  assert.equal(await r.svc.asked(r.h, "d-g"), true);
  assert.ok(r.jobs.at(-1)!.includes("NAO E DOCUMENTO FISCAL"));

  // terminal com o DANFE automático desligado: nem pergunta
  const t = rig({ autoDanfe: false });
  t.loja({ autoReceipt: true, askDanfe: true });
  completeSale(t.h, sale("a"));
  t.doc("a", "pending");
  t.svc.afterSale(t.h, "a");
  t.svc.afterFiscal(t.h);
  assert.equal(t.asks.length, 0);
});

test("cadastro da loja: lê as duas opções de impressão; sem acesso ao cadastro valem os padrões do StarChef", async () => {
  const api = (store: Record<string, unknown> | null) => ({ request: async (_m: string, path: string) => {
    if (path.startsWith("/restaurants/")) { if (!store) throw new ApiError(403, "sem acesso"); return store; }
    return { results: [] };
  } }) as unknown as ApiClient;
  assert.deepEqual((await fetchReference(api({ auto_print_receipt: false, ask_print_danfe: true }), "r", "u")).printing, { autoReceipt: false, askDanfe: true, nfce: "always" });
  assert.deepEqual((await fetchReference(api({}), "r", "u")).printing, { autoReceipt: true, askDanfe: false, nfce: "always" });
  assert.deepEqual((await fetchReference(api(null), "r", "u")).printing, { autoReceipt: true, askDanfe: false, nfce: "always" });
  // "Emitir ao confirmar a impressão" liga a pergunta (é ela que emite); modo desconhecido vale "sempre"
  assert.deepEqual((await fetchReference(api({ nfce_emission_mode: "on_print", ask_print_danfe: false }), "r", "u")).printing, { autoReceipt: true, askDanfe: true, nfce: "on_print" });
  assert.equal((await fetchReference(api({ nfce_emission_mode: "never" }), "r", "u")).printing?.nfce, "never");
  assert.equal((await fetchReference(api({ nfce_emission_mode: "talvez" }), "r", "u")).printing?.nfce, "always");
});

test("loja que emite ao confirmar a impressão (terminal emissor): pergunta sem nota; sim emite e imprime quando ficar pronta, não sai o recibo", async () => {
  const r = rig({ drawer: false });
  saveReference(r.h, { stations: [], methods: [], printers: [], scales: [], printing: { autoReceipt: true, askDanfe: true, nfce: "on_print" } });
  const issued: string[] = [], answers: string[] = [];
  let here = true;
  r.svc.useFiscal({ here: () => here, issue: (_h, saleId) => { issued.push(saleId); r.doc(saleId, "pending"); return `d-${saleId}`; }, answered: (_h, saleId, yes) => answers.push(`${saleId}:${yes ? "sim" : "não"}`) });

  completeSale(r.h, sale("a"));
  r.svc.afterSale(r.h, "a");
  await r.settle();
  assert.equal(r.jobs.length, 0, "nem recibo nem DANFE antes da resposta");
  assert.deepEqual(r.asks.map((q) => [q.saleId, q.docId, q.issue]), [["a", "", true]]);
  assert.equal(await r.svc.asked(r.h, "", "a"), false, "a nota nasceu agora e ainda vai à SEFAZ");
  assert.deepEqual(issued, ["a"]);
  r.h.raw.prepare("UPDATE fiscal_documents SET status='authorized' WHERE id='d-a'").run();
  r.svc.afterFiscal(r.h);
  await r.settle();
  assert.equal(r.jobs.length, 1);
  assert.ok(r.jobs[0]!.includes("https://qr"), "saiu o DANFE");

  // Não: sem nota, sai o recibo da loja (recibo automático ligado)
  completeSale(r.h, sale("b"));
  r.svc.afterSale(r.h, "b");
  r.svc.declined(r.h, "", "b");
  await r.settle();
  assert.deepEqual(issued, ["a"], "o não não emite");
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents WHERE sale_id='b'").get()!.n, 0);
  assert.ok(r.jobs.at(-1)!.includes("NAO E DOCUMENTO FISCAL"));
  assert.deepEqual(answers, ["a:sim", "b:não"]);

  // A nota é da nuvem (este terminal não emite): a pergunta que emite não aparece aqui
  here = false;
  completeSale(r.h, sale("c"));
  r.svc.afterSale(r.h, "c");
  assert.equal(r.asks.some((q) => q.saleId === "c"), false);

  // Terminal com o DANFE automático desligado: a pergunta vem assim mesmo (senão a loja nunca teria nota) e o sim imprime
  const t = rig({ autoDanfe: false, drawer: false });
  saveReference(t.h, { stations: [], methods: [], printers: [], scales: [], printing: { autoReceipt: true, askDanfe: true, nfce: "on_print" } });
  t.svc.useFiscal({ here: () => true, issue: (_h, saleId) => { t.doc(saleId, "pending"); return `d-${saleId}`; }, answered: () => undefined });
  completeSale(t.h, sale("a"));
  t.svc.afterSale(t.h, "a");
  assert.equal(t.asks.length, 1);
  await t.svc.asked(t.h, "", "a");
  t.h.raw.prepare("UPDATE fiscal_documents SET status='authorized'").run();
  t.svc.afterFiscal(t.h);
  await t.settle();
  assert.equal(t.jobs.length, 1);
  assert.ok(t.jobs[0]!.includes("https://qr"));

  // A impressora saiu da configuração entre a pergunta e o "sim": a nota nasce assim mesmo (o cliente pediu a NFC-e)
  completeSale(t.h, sale("b"));
  t.svc.afterSale(t.h, "b");
  t.svc.configure(null);
  await assert.rejects(t.svc.asked(t.h, "", "b"), /Nenhuma impressora/);
  assert.equal(t.h.raw.prepare("SELECT count(*) n FROM fiscal_documents WHERE sale_id='b'").get()!.n, 1, "emitida");

  // A emissão falhou no "sim" (desligaram a emissão neste PDV entre a venda e a resposta): o cliente sai com o cupom
  const u = rig({ drawer: false });
  saveReference(u.h, { stations: [], methods: [], printers: [], scales: [], printing: { autoReceipt: true, askDanfe: true, nfce: "on_print" } });
  u.svc.useFiscal({ here: () => true, issue: () => { throw new DomainError("A NFC-e desta venda não é emitida por este terminal."); }, answered: () => undefined });
  completeSale(u.h, sale("a"));
  u.svc.afterSale(u.h, "a");
  await assert.rejects(u.svc.asked(u.h, "", "a"), /NFC-e não emitida: .*O cupom não fiscal foi impresso/);
  assert.equal(u.jobs.length, 1);
  assert.ok(u.jobs[0]!.includes("NAO E DOCUMENTO FISCAL"));
});

test("impressora com falha avisa, não trava a fila e reimprime depois", async () => {
  const r = rig();
  completeSale(r.h, sale("a"));
  r.state.fail = true;
  r.svc.afterSale(r.h, "a");
  await r.settle();
  assert.deepEqual(r.errors, ["sem papel"]);
  await assert.rejects(r.svc.reprint(r.h), /sem papel/);
  r.state.fail = false;
  await r.svc.reprint(r.h);
  assert.ok(r.jobs[0]!.includes("2a VIA"));
  assert.equal(has(r.jobs[0]!, [0x1b, 0x70]), false, "reimprimir não abre a gaveta");
});

test("comprovante de cancelamento do StarChef (48 colunas) na largura desta impressora: centraliza, valor à direita, nada quebra no meio", () => {
  const t = ["LOJA DO ZE".padStart(29).padEnd(48), "-".repeat(48), "Pedido nº 77", "2 x Refrigerante lata 350ml gelado".padEnd(40) + "13.00".padStart(8), "TOTAL CANCELADO".padEnd(42) + "13.00".padStart(6), "Motivo: cliente desistiu da compra e foi embora agora"].join("\n");
  const out = fit(t, 32).split("\n");
  assert.ok(out.every((l) => l.length <= 32), out.join("|"));
  assert.equal(out[0], `${" ".repeat(11)}LOJA DO ZE`);
  assert.equal(out[1], "-".repeat(32));
  assert.equal(out[3], "2 x Refrigerante lata 350m 13.00");
  assert.equal(out[4], "TOTAL CANCELADO            13.00");
  assert.deepEqual(out.slice(5), ["Motivo: cliente desistiu da comp", "ra e foi embora agora"]);
  const wide = t.split("\n").slice(0, -1).join("\n"); // o StarChef corta cada linha em 48
  assert.equal(fit(wide, 48), wide.split("\n").map((l) => l.trimEnd()).join("\n"), "na largura do StarChef fica como veio");
});
