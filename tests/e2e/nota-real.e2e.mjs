/**
 * Ponta a ponta da nota pronta: venda → ACBrLib REAL assina em contingência (nada vai à SEFAZ) → fila → rota nova do
 * backend v3 (branch feature/nota-emitida-no-desktop, porta 18081) → nota guardada no StarChef.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadReference } from "../../src/main/backend/reference.ts";
import { findProduct } from "../../src/main/backend/catalog.ts";
import { EMPTY_VAULT, SessionService } from "../../src/main/backend/session.ts";
import { open } from "../../src/main/database/index.ts";
import { openCommunicator } from "./comunicador.ts";
import { FiscalService } from "../../src/main/fiscal/service.ts";
import { openCash } from "../../src/main/services/cash.ts";
import { cancelSale } from "../../src/main/services/cancel.ts";
import { completeSale } from "../../src/main/services/sales.ts";
import { CommercialSync } from "../../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale } from "../../src/shared/sale.ts";

const API = process.env.STARCHEF_API ?? "http://127.0.0.1:18081/api/v1", PASS = "senha-de-teste-1";
const dir = mkdtempSync(join(tmpdir(), "starchef-nota-"));
const ossl = (...a) => execFileSync("openssl", a, { env: { ...process.env, MSYS_NO_PATHCONV: "1" }, stdio: "ignore" });
ossl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k"), "-out", join(dir, "c"), "-days", "30", "-subj", "/C=BR/O=ICP-Brasil/CN=BURGER PALACE:11222333000181");
ossl("pkcs12", "-export", "-inkey", join(dir, "k"), "-in", join(dir, "c"), "-out", join(dir, "a.pfx"), "-passout", `pass:${PASS}`);
const STORE_PASS = "4321";
let storeId = null; // a loja de teste volta sem senha do restaurante no fim (a API não apaga: direto no banco do contêiner)
let real, release = null; // libera no fim o caixa que este teste abriu no StarChef, mesmo se falhar no meio
// NUNCA fala com a SEFAZ: emissão normal e transmissão são respondidas aqui como "SEFAZ fora".
const transport = { health: () => real.health(), call: (path, body) => {
  if ((path === "/v1/nfe/emitir" && body.tp_emis !== "9") || path === "/v1/nfe/transmitir" || path === "/v1/nfe/consultar") {
    return Promise.resolve({ status: 503, data: { erro: "sem_comunicacao", motivo: "sefaz_sem_comunicacao" }, trusted: true, notSent: false });
  }
  return real.call(path, body);
} };
try {
  real = await openCommunicator(join(dir, "dados"), { simulator: false });
  let h, csc = null; // o CSC vem do StarChef no login (rota desktop-csc), como no app: guardado aqui só em memória
  const s = new SessionService({ apiUrl: () => API, installationId: randomUUID(), onChange: () => {}, vault: { load: async () => EMPTY_VAULT, save: async () => {} }, openStore: () => (h = open(":memory:")), onCsc: async (_store, c) => { csc = c; } });
  await s.login("admin", "admin12345");
  await s.refreshCatalog();
  const { api, operatorId } = s.context(), f = new FiscalService({ transport, allowProduction: false, csc: async () => csc });
  const series = 100 + Math.floor(Math.random() * 700);
  await f.configure(h, { password: PASS, cscToken: "CSC-DE-TESTE-0123456789", cscId: "1", series, nextNumber: 1, enabled: true }, readFileSync(join(dir, "a.pfx")), operatorId);
  openCash(h, { openingCents: 10000, stationId: loadReference(h).stations[0].id, operatorId });
  const sync = new CommercialSync({ current: () => s.context(), onChange: () => {} });
  await sync.run();
  const cash = h.raw.prepare("SELECT remote_id r, remote_note n FROM cash_sessions").get();
  assert.ok(cash.r, JSON.stringify(sync.list(h).filter((x) => x.status !== "sent")));
  release = () => api.request("POST", `/cash-register/${cash.r}/force-release/`, { reason: "fim do teste da nota" });
  // troco diferente do último fechamento (o backend de teste guarda outras rodadas): o gerente (admin) aprova e a fila libera a venda
  if (cash.n) {
    await api.request("POST", `/cash-register/${cash.r}/approve/`, { reason: "teste" });
    h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run();
    await sync.run();
  }
  const p = findProduct(h, "BP-KILO"), id = randomUUID();
  let sale = addItem(newSale(id), { productId: p.id, code: p.code, description: p.description, unit: p.unit, unitCents: p.unitCents, qtyMilli: 450 }, randomUUID());
  sale = { ...addPayment(sale, "cash", 5000, randomUUID()), document: "52998224725" };
  completeSale(h, sale, operatorId, (x) => f.onSale(h, x));
  await f.process(h);
  const doc = h.raw.prepare("SELECT * FROM fiscal_documents").get();
  assert.equal(doc.status, "contingency", doc.message);
  console.log("✔ ACBrLib real assinou a venda em contingência");
  await sync.run();
  h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run();
  await sync.run();
  const bad = sync.list(h).filter((x) => x.status !== "sent");
  assert.deepEqual(bad, [], JSON.stringify(bad));
  const order = await api.request("GET", `/orders/${id}/`);
  const note = await api.request("GET", `/invoices/${order.fiscal.id}/`);
  // a série dada pelo StarChef a este PDV (3.2.6+) vale sobre a digitada
  assert.deepEqual([note.provider, note.access_key, note.status, note.series, note.emission_type, note.total_amount, note.recipient_cpf, note.items.length],
    ["desktop", doc.access_key, "pending", doc.series, "9", "31.46", "52998224725", 1]);
  assert.equal(order.fiscal.fiscal_state ?? "contingency_pending", "contingency_pending");
  console.log("✔ StarChef guardou a nota pronta: chave, série, CPF, total e item vieram do XML assinado");
  h.raw.prepare("UPDATE sync_outbox SET status='pending' WHERE event_type='fiscal_document.updated'").run();
  await sync.run();
  assert.equal((await api.request("GET", `/invoices/?order=${id}`)).count, 1);
  console.log("✔ reenvio não duplica");
  for (const action of ["resend", "recreate", "cancel"]) await assert.rejects(api.request("POST", `/invoices/${note.id}/${action}/`, { reason: "teste de bloqueio" }), /Desktop/);
  console.log("✔ o servidor recusa reenviar, recriar ou cancelar a nota do desktop");
  await assert.rejects(api.request("POST", "/invoices/register/", { order: id, xml: doc.xml.replace("<vNF>31.46", "<vNF>1.00").replace(doc.access_key, doc.access_key) + "<lixo>" }), /./);
  // A SEFAZ autorizaria a contingência: protocolo fabricado aqui, só para o StarChef de teste.
  const prot = `<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><chNFe>${doc.access_key}</chNFe><dhRecbto>2026-11-24T20:00:05-03:00</dhRecbto><nProt>135260000000042</nProt><cStat>100</cStat></infProt></protNFe>`;
  const nfe = doc.xml.match(/<NFe[\s\S]*<\/NFe>/)[0];
  const full = `<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">${nfe}${prot}</nfeProc>`;
  h.raw.prepare("UPDATE fiscal_documents SET status='authorized', protocol='135260000000042', xml=? WHERE id=?").run(full, doc.id);
  h.raw.prepare("UPDATE sync_outbox SET status='pending', next_attempt_at=NULL WHERE event_type='fiscal_document.updated'").run();
  await sync.run();
  assert.equal((await api.request("GET", `/invoices/${note.id}/`)).status, "issued");
  const f2 = new FiscalService({ allowProduction: false, transport: { health: () => real.health(), call: async (path) => {
    assert.equal(path, "/v1/nfe/cancelar");
    return { status: 200, data: { situacao: "cancelada", cstat: "135", protocolo: "135260000000099" }, trusted: true, notSent: false };
  } } });
  // a senha do restaurante é conferida antes, na tela (ver real.e2e: "errada não toca a SEFAZ"); o StarChef confere de novo
  storeId = s.info().restaurantId;
  await api.request("PATCH", `/restaurants/${storeId}/`, { cash_action_password: STORE_PASS });
  const cancel = () => cancelSale(s.context(), { saleId: id, reason: "cliente desistiu da compra", cashPassword: STORE_PASS }, (x, d, r) => f2.cancel(x, d, r));
  await cancel();
  const after = await api.request("GET", `/orders/${id}/`), noteAfter = await api.request("GET", `/invoices/${note.id}/`);
  assert.deepEqual([after.status, after.payment_status, noteAfter.status], ["cancelled", "refunded", "cancelled"]);
  assert.equal(h.raw.prepare("SELECT status s FROM sales").get().s, "cancelled");
  console.log("✔ cancelamento: nota, pedido e estorno no StarChef; venda local cancelada");
  h.raw.prepare("UPDATE sales SET status='completed'").run(); // queda antes de gravar aqui
  await cancel();
  assert.equal(h.raw.prepare("SELECT status s FROM sales").get().s, "cancelled");
  console.log("✔ repetir depois de uma queda termina sem erro");
  const c = await api.request("POST", `/cash-register/${cash.r}/close/`, { actual_amount: "100.00" });
  if (c.status !== "closed") await api.request("POST", `/cash-register/${cash.r}/approve/`, { reason: "fim" });
  release = null;
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  await release?.().catch(() => undefined);
  if (storeId) try {
    execFileSync("docker", ["exec", process.env.STARCHEF_TEST_CONTAINER ?? "starchef-desktop-teste-backend-1", "python", "manage.py", "shell", "-c", `from apps.restaurants.models import Restaurant; Restaurant.all_objects.filter(pk="${storeId}").update(cash_action_password="")`], { stdio: "ignore" });
  } catch { console.error("não apagou a senha do restaurante de teste"); }
  real?.stop();
  await new Promise((r) => setTimeout(r, 1500));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  process.exit();
}
