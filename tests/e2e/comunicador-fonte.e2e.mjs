/**
 * O desktop com o Comunicador Fiscal DE VERDADE, rodando do código-fonte do app-fiscal-acbr (a versão que ainda não
 * virou executável): identidade, envelope assinado, troca em duas etapas, recibo da nota e retirada do A1. A SEFAZ é a
 * simulada do comunicador; o StarChef é de mentira (o envelope é fechado aqui, com a construção documentada).
 *
 *   STARCHEF_FISCAL_FONTE=D:/projetos/fiscal_acbr/server node --no-warnings tests/e2e/comunicador-fonte.e2e.mjs
 *
 * Requer o venv do comunicador (windows/.venv ou linux/.venv) e openssl.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open } from "../../src/main/database/index.ts";
import { ExternalCommunicator } from "../../src/main/fiscal/communicator.ts";
import { setNextNumber } from "../../src/main/fiscal/documents.ts";
import { saveKit } from "../../src/main/fiscal/kit.ts";
import { ManagedCommunicator } from "../../src/main/fiscal/managed.ts";
import { provisionCertificate } from "../../src/main/fiscal/provision.ts";
import { FiscalService } from "../../src/main/fiscal/service.ts";
import { canonical } from "../../src/main/lan/channel.ts";
import { openCash } from "../../src/main/services/cash.ts";
import { completeSale } from "../../src/main/services/sales.ts";
import { addItem, addPayment, newSale } from "../../src/shared/sale.ts";

const source = process.env.STARCHEF_FISCAL_FONTE;
const python = source && [join(source, "windows/.venv/Scripts/python.exe"), join(source, "linux/.venv/bin/python")].find((p) => existsSync(p));
if (!python) { console.log("pulado: STARCHEF_FISCAL_FONTE (pasta server do app-fiscal-acbr, com o venv) não informado"); process.exit(0); }

const dir = mkdtempSync(join(tmpdir(), "starchef-fonte-")), data = join(dir, "comunicador");
const CNPJ = "11222333000181", PASS = "senha-de-teste-1";
const step = async (name, fn) => { await fn(); console.log(`✔ ${name}`); };
const b64 = (b) => Buffer.from(b).toString("base64");
const raw = (k) => k.export({ format: "der", type: "spki" }).subarray(-32);

function testPfx(tag) {
  const env = { ...process.env, MSYS_NO_PATHCONV: "1" }, k = join(dir, `${tag}.key`), c = join(dir, `${tag}.crt`), p = join(dir, `${tag}.pfx`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c, "-days", "30", "-subj", `/C=BR/O=ICP-Brasil/CN=LOJA TESTE LTDA:${CNPJ}`], { env, stdio: "ignore" });
  execFileSync("openssl", ["pkcs12", "-export", "-inkey", k, "-in", c, "-out", p, "-passout", `pass:${PASS}`], { env, stdio: "ignore" });
  return readFileSync(p);
}

/** O papel do StarChef: a chave que assina, e o envelope fechado para a chave do comunicador. */
const starchef = generateKeyPairSync("ed25519");
function seal(dest, pfx, senha = PASS) {
  const to = Buffer.from(dest, "base64"), eph = generateKeyPairSync("x25519"), pub = raw(eph.publicKey), nonce = randomBytes(12);
  const peer = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), to]), format: "der", type: "spki" });
  const key = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: eph.privateKey, publicKey: peer }), Buffer.concat([pub, to]), "starchef-a1-envelope-v1", 32));
  const meta = { cnpj: CNPJ, config: "cfg-1", terminal: "pdv-1", expira_em: Math.floor(Date.now() / 1000) + 600, id: randomUUID() };
  const c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(canonical(meta)));
  const dados = Buffer.concat([c.update(JSON.stringify({ pfx_base64: b64(pfx), senha })), c.final(), c.getAuthTag()]);
  const e = { v: 1, algoritmo: "x25519-hkdf-sha256-aes256gcm-v1", meta, efemera: b64(pub), nonce: b64(nonce), dados: b64(dados), chave_id: "teste" };
  return { ...e, assinatura: b64(sign(null, Buffer.from(`starchef-a1-envelope-assinatura-v1\n${canonical(e)}`), starchef.privateKey)) };
}

const KIT = { restaurantId: "r", environment: "2", crt: "1", cscId: "000001", offlineContingency: false, ibsCbs: false, backendSeries: [], provider: "acbrlib", portalUrl: "", defaultProfile: "pf", fetchedAt: "", configId: "cfg-1",
  issuer: { cnpj: CNPJ, ie: "12345678", legalName: "LOJA TESTE LTDA", tradeName: "Loja", street: "R", number: "1", district: "C", city: "Rio", cityIbge: "3304557", uf: "RJ", zip: "22010000" },
  profiles: { pf: { id: "pf", name: "Comida", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 0, ibsCbs: null } } };

mkdirSync(data, { recursive: true });
// o comunicador de teste confia na chave do "StarChef" daqui (a de produção vem embutida nele)
writeFileSync(join(data, ".env"), `ACBR_STARCHEF_CHAVES=${b64(raw(starchef.publicKey))}\n`);
process.env.PYTHONPATH = source;
const m = new ManagedCommunicator({ exe: join(source, "windows/servico.py"), command: python, args: [join(source, "windows/servico.py")], dataDir: data, simulator: true,
  // O python do venv no Windows é um lançador que abre outro processo: fechar o lançador (a reabertura depois de 30 s sem
  // resposta, com o PC ocupado no meio da bateria) deixava o interpretador vivo com a porta e a pasta. O comunicador
  // empacotado é um processo só (testes gerenciado e empacotado); aqui só há mais prazo.
  readyTimeoutMs: 90_000 });
const wire = new ExternalCommunicator(() => m.connection());
const seen = [];
let lose = false;
const transport = { health: (c) => wire.health(c), call: async (path, body) => {
  seen.push(path);
  const a = await wire.call(path, body);
  // a resposta se perde DEPOIS de o comunicador emitir
  return lose && path === "/v1/nfe/emitir" ? { status: 0, data: {}, trusted: false, notSent: false } : a;
} };
try {
  await m.start();
  assert.equal(m.state.state, "running", m.log.join("\n"));
  const h = open(":memory:");
  saveKit(h, KIT);
  let pfx = testPfx("um"), senha = PASS;
  const api = { request: async (_m, path) => {
    const q = new URL(`http://x${path}`).searchParams, sha = createHash("sha256").update(pfx).digest("hex"), base = { configurado: true, sha256: sha, vence_em: "2027-01-01T00:00:00Z" };
    if (q.get("tenho") === sha) return { ...base, mudou: false };
    assert.ok(q.get("chave"), "o desktop manda a chave do comunicador");
    return { ...base, mudou: true, envelope: seal(q.get("chave"), pfx, senha) };
  } };
  let clock = Date.now();
  const svc = new FiscalService({ transport, allowProduction: false, now: () => new Date(clock), csc: async () => ({ id: "000001", token: "CSC-TESTE" }) });
  const provision = (force = false) => provisionCertificate({ h, api, transport, manager: true, operatorId: "u", force, pause: () => svc.drain(5_000), resume: () => svc.resume() });
  const stored = async () => (await wire.call("/v1/config/ler", {})).data.emitentes;

  await step("A1 por envelope assinado, em duas etapas, no comunicador de verdade", async () => {
    const s = await provision();
    assert.equal(s.status, "ok", s.message);
    assert.ok(seen.includes("/v1/config/preparar") && seen.includes("/v1/config/ativar") && !seen.includes("/v1/config/emitente"), seen.join(" "));
    assert.equal((await stored())[0].certificado.presente, true);
    assert.equal((await provision()).status, "ok");
  });

  await step("A1 novo com a senha errada: recusado, e o que está em uso continua valendo", async () => {
    const good = pfx;
    pfx = testPfx("dois"); senha = "errada";
    const s = await provision();
    assert.equal(s.status, "refused", JSON.stringify(s));
    assert.equal((await stored())[0].certificado.presente, true);
    assert.ok(!(await stored())[0].certificado.erro);
    pfx = good; senha = PASS;
    assert.equal((await provision()).status, "ok", "volta ao normal na próxima conferência");
  });

  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.terminal',?,'t')").run(JSON.stringify({ enabled: true, series: 50, cscId: "000001" }));
  setNextNumber(h, "2", 50, 1);
  openCash(h, { openingCents: 0 });
  const sell = (id) => completeSale(h, addPayment(addItem(newSale(id), { productId: "p", code: "1", description: "Prato", unit: "UN", unitCents: 1000 }, `${id}-i`), "cash", 1000, `${id}-p`), null, (s) => svc.onSale(h, s));
  const doc = (id) => h.raw.prepare("SELECT status, xml, protocol FROM fiscal_documents WHERE sale_id=?").get(id);
  const receipts = () => { try { return readdirSync(join(data, "recibos")).filter((f) => f.endsWith(".bin")).length; } catch { return 0; } };

  await step("nota comum: autorizada com XML, e o recibo sai do comunicador depois de gravada", async () => {
    sell("v1");
    await svc.process(h);
    assert.equal(doc("v1").status, "authorized", JSON.stringify(h.raw.prepare("SELECT status,message FROM fiscal_documents").all()));
    assert.ok(doc("v1").xml);
    for (let i = 0; i < 30 && receipts(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(receipts(), 0);
  });

  await step("resposta perdida depois de emitir: fecha pelo recibo, com o XML, sem consultar a SEFAZ", async () => {
    lose = true;
    sell("v2");
    await svc.process(h);
    lose = false;
    assert.equal(doc("v2").status, "uncertain");
    assert.equal(receipts(), 1, "o comunicador guardou");
    seen.length = 0;
    clock += 10 * 60_000;
    await svc.process(h);
    assert.equal(doc("v2").status, "authorized");
    assert.ok(doc("v2").xml && doc("v2").protocol);
    assert.ok(!seen.includes("/v1/nfe/consultar"), seen.join(" "));
  });

  await step("terminal revogado: o A1 sai do comunicador de verdade", async () => {
    assert.equal(await svc.deactivate(h, "u"), true);
    assert.deepEqual(await stored(), []);
  });
  console.log("\ncomunicador do fonte: 5 passos ok");
} catch (e) {
  console.error("✖", e, m.log.slice(-15).join("\n"));
  process.exitCode = 1;
} finally {
  await m.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
