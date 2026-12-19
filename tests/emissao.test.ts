import assert from "node:assert/strict";
import { test } from "node:test";

import type { ApiClient } from "../src/main/backend/api.ts";
import { ApiError } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import type { Answer } from "../src/main/fiscal/communicator.ts";
import { setNextNumber } from "../src/main/fiscal/documents.ts";
import { type FiscalKit, fetchCsc, saveKit } from "../src/main/fiscal/kit.ts";
import { FiscalService } from "../src/main/fiscal/service.ts";
import { openCash } from "../src/main/services/cash.ts";
import { completeSale, loadSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const KIT: FiscalKit = {
  restaurantId: "R", environment: "2", crt: "3", cscId: "1", offlineContingency: true, ibsCbs: false, backendSeries: [1, 2], provider: "acbrlib", portalUrl: "", defaultProfile: "p", fetchedAt: "", configId: "cfg",
  issuer: { cnpj: "11222333000181", ie: "123456789", legalName: "LOJA TESTE LTDA", tradeName: "Loja", street: "Rua A", number: "10", district: "Centro", city: "Rio de Janeiro", cityIbge: "3304557", uf: "RJ", zip: "22010000" },
  profiles: { p: { id: "p", name: "Alimentação", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "", cst: "00", icms: 180_000, pisCst: "01", pis: 6500, cofinsCst: "01", cofins: 30_000, approx: 0 } },
};
const OK: Answer = { status: 200, data: { situacao: "autorizada", cstat: "100", motivo: "Autorizado", protocolo: "135", xml: "<nfeProc/>", qrcode: "q" }, trusted: true, notSent: false };

/** Loja com caixa aberto no StarChef (rc1), um StarChef de mentira e o comunicador de mentira. */
function rig(kit: FiscalKit, terminal: boolean) {
  const h = open(":memory:"), posts: { path: string; body: Record<string, unknown> }[] = [], calls: { path: string; body: Record<string, unknown> }[] = [];
  openCash(h, { openingCents: 0, operatorId: "u" });
  h.raw.prepare("UPDATE sync_outbox SET status='sent' WHERE event_type='cash.opened'").run();
  h.raw.prepare("UPDATE cash_sessions SET remote_id='rc1'").run();
  saveReference(h, { stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] });
  saveKit(h, kit);
  h.raw.prepare("INSERT INTO settings VALUES ('fiscal.terminal',?, 't')").run(JSON.stringify({ enabled: terminal, series: 50, cscId: "1" }));
  setNextNumber(h, "2", 50, 7);
  const api = { request: async (_m: string, path: string, body: Record<string, unknown>) => {
    posts.push({ path, body });
    if (path === "/orders/submit/") return { order: { sequence: 1, total: "10.00", payment_status: "paid" } };
    if (path.startsWith("/invoices/?")) return { results: [{ order: "v1", number: 321, status: "issued" }] };
    return {};
  } } as unknown as ApiClient;
  const svc = new FiscalService({ allowProduction: false, csc: async () => ({ id: "000001", token: "SEGREDO" }),
    transport: { health: async () => ({ ok: true, engine: "t", message: "" }), call: async (path, body) => {
      if (path.startsWith("/v1/nfe/recibo")) return { status: 404, data: {}, trusted: true, notSent: false }; // comunicador anterior
      calls.push({ path, body });
      return OK;
    } } });
  const c = { h, api, operatorId: "u", restaurantId: "R" };
  const sync = new CommercialSync({ current: () => c, onChange: () => {} });
  const sell = () => completeSale(h, addPayment(addItem(newSale("v1"), { productId: "p", code: "1", description: "Prato", unit: "UN", unitCents: 1000 }, "i"), "cash", 1000, "p"), "u", (s) => svc.onSale(h, s));
  return { h, svc, sync, sell, posts, calls, api };
}

test("nota da nuvem (\"Emitir pelo Comunicador local\" desligado neste PDV): UMA chamada por venda, sem marca; a F8 consulta as notas numa só", async () => {
  const r = rig(KIT, false);
  r.sell();
  await r.svc.process(r.h);
  await r.sync.run();
  assert.deepEqual(r.posts.map((p) => p.path), ["/orders/submit/"], "a nuvem emite sozinha");
  assert.equal("nota_no_terminal" in r.posts[0]!.body, false);
  assert.deepEqual(r.calls, []);
  await CommercialSync.cloudNotes(r.h, r.api);
  assert.match(r.posts[1]!.path, /^\/invoices\/\?/);
  const saved = JSON.parse((r.h.raw.prepare("SELECT cloud_fiscal c FROM sales").get() as { c: string }).c);
  assert.deepEqual([saved.state, saved.number], ["issued", "321"]);
  const info = await r.svc.info(r.h);
  assert.deepEqual([info.emission, info.cloud?.[0]?.number], ["cloud", "321"]);
});

test("\"Emitir pelo Comunicador local\" ligado no PDV (sem nada no cadastro do restaurante): o terminal emite com o CSC do StarChef e a venda vai com nota_no_terminal", async () => {
  const r = rig({ ...KIT, local: { enabled: false, contingencyOnly: false, url: "" } }, true);
  r.sell();
  await r.svc.process(r.h);
  assert.deepEqual(r.calls.map((x) => x.path), ["/v1/nfe/emitir"]);
  assert.deepEqual(r.calls[0]!.body.csc, { id: "000001", token: "SEGREDO" });
  assert.match(String(r.calls[0]!.body.ini), /CRT=3[^]*CST=00\nmodBC=3\nvBC=10\.00\npICMS=18\.0000\nvICMS=1\.80[^]*\[PIS001\]\nCST=01\nvPIS=0\.07/); // Lucro Presumido
  await r.sync.run();
  const submit = r.posts.find((p) => p.path === "/orders/submit/")!;
  assert.equal(submit.body.nota_no_terminal, true);
  assert.equal(r.posts.some((p) => p.path === "/invoices/emit/"), false, "a nuvem não emite outra");
  // StarChef anterior (não responde `nota`): a nota vai depois, pelo /invoices/register/ de sempre.
  assert.ok(submit.body.nota && typeof (submit.body.nota as { xml?: unknown }).xml === "string", "a nota pronta foi junto");
  assert.ok(r.posts.some((p) => p.path === "/invoices/register/"));
});

test("loja que emite ao confirmar a impressão, com este terminal emissor: a venda ainda sem nota já vai com nota_no_terminal (a nuvem nunca emite a dela)", async () => {
  const r = rig({ ...KIT, local: { enabled: false, contingencyOnly: false, url: "" } }, true);
  saveReference(r.h, { stations: [], scales: [], printers: [], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }], printing: { autoReceipt: true, askDanfe: true, nfce: "on_print" } });
  r.sell();
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents").get()!.n, 0, "sem resposta ainda: sem nota");
  await r.sync.run();
  const submit = r.posts.find((p) => p.path === "/orders/submit/")!;
  assert.equal(submit.body.nota_no_terminal, true);
  assert.equal("nota" in submit.body, false);
});

test("loja que emite sempre: venda feita com a emissão daqui desligada e ligada antes de subir vai SEM a marca (a nuvem emite a dela)", async () => {
  const r = rig({ ...KIT, local: { enabled: false, contingencyOnly: false, url: "" } }, false);
  r.sell();
  r.h.raw.prepare("UPDATE settings SET value=? WHERE key='fiscal.terminal'").run(JSON.stringify({ enabled: true, series: 50, cscId: "1" }));
  await r.sync.run();
  const submit = r.posts.find((p) => p.path === "/orders/submit/")!;
  assert.equal("nota_no_terminal" in submit.body, false, "sem documento daqui: a nuvem emite");
  const sale = loadSale(r.h, "v1")!;
  assert.throws(() => r.svc.issueNow(r.h, sale, "u", "button"), /a NFC-e dela é da nuvem/, "o botão do pedido não emite a segunda nota");
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM fiscal_documents").get()!.n, 0);
});

test("nota pronta vai junto da venda e o StarChef confirma: UMA chamada, sem o /invoices/register/", async () => {
  const r = rig({ ...KIT, local: { enabled: false, contingencyOnly: false, url: "" } }, true);
  const api = r.api as unknown as { request: (m: string, path: string, body: Record<string, unknown>) => Promise<unknown> };
  const base = api.request;
  api.request = async (m, path, body) => (path === "/orders/submit/" ? { ...(await base(m, path, body) as object), nota: { registrada: true } } : base(m, path, body));
  r.sell();
  await r.svc.process(r.h);
  await r.sync.run();
  await r.sync.run();
  assert.deepEqual(r.posts.map((p) => p.path), ["/orders/submit/"]);
  const left = r.h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE event_type='fiscal_document.updated' AND status<>'sent'").get() as { n: number };
  assert.equal(left.n, 0, "o envio da nota que estava na fila não sai");
});

test("provedor Manual (a nuvem não transmite): só o terminal emite, como antes; sem terminal ligado, ninguém", async () => {
  const on = rig({ ...KIT, provider: "manual" }, true);
  on.sell();
  await on.svc.process(on.h);
  assert.equal(on.calls.length, 1);
  const off = rig({ ...KIT, provider: "manual" }, false);
  off.sell();
  await off.sync.run();
  assert.deepEqual(off.posts.map((p) => p.path), ["/orders/submit/"]);
});

test("CSC do StarChef: rota nova; servidor antigo (404) não apaga o guardado", async () => {
  const api = (r: unknown) => ({ request: async () => { if (r instanceof Error) throw r; return r; } }) as unknown as ApiClient;
  assert.deepEqual(await fetchCsc(api({ csc_id: "000001", csc_token: " T " }), "cfg"), { id: "000001", token: "T" });
  assert.equal(await fetchCsc(api({ csc_id: "", csc_token: "" }), "cfg"), null);
  assert.equal(await fetchCsc(api(new ApiError(404, "x")), "cfg"), undefined);
  assert.equal(await fetchCsc(api({}), ""), undefined);
});
