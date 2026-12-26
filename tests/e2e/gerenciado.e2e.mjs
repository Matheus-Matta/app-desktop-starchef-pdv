/**
 * Comunicador Fiscal GERENCIADO de verdade: o AcbrFiscal que vai no instalador (resources/comunicador/<win|linux>, posto por
 * scripts/comunicador.mjs, ou STARCHEF_FISCAL_EXE) aberto pelo ManagedCommunicator, e o A1 "do StarChef" (gerado na hora, com
 * openssl) gravado nele pelo provisionCertificate. Nada vai à SEFAZ nem ao StarChef (a API é de mentira). Requer openssl.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open } from "../../src/main/database/index.ts";
import { ExternalCommunicator } from "../../src/main/fiscal/communicator.ts";
import { saveKit } from "../../src/main/fiscal/kit.ts";
import { ManagedCommunicator, managedExe } from "../../src/main/fiscal/managed.ts";
import { provisionCertificate } from "../../src/main/fiscal/provision.ts";
import { root } from "./harness.mjs";

const exe = managedExe({ packaged: false, resourcesPath: "", appPath: root, override: process.env.STARCHEF_FISCAL_EXE });
if (!existsSync(exe)) {
  console.log(`pulado: ${exe} não existe (node scripts/comunicador.mjs)`);
  process.exit(0);
}
const dir = mkdtempSync(join(tmpdir(), "starchef-gerenciado-"));
const CNPJ = "11222333000181", PASS = "senha-de-teste-1";

function testPfx() {
  const env = { ...process.env, MSYS_NO_PATHCONV: "1" };
  const k = join(dir, "k.pem"), c = join(dir, "c.pem"), p = join(dir, "a1.pfx");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c, "-days", "30", "-subj", `/C=BR/O=ICP-Brasil/CN=LOJA TESTE LTDA:${CNPJ}`], { env, stdio: "ignore" });
  execFileSync("openssl", ["pkcs12", "-export", "-inkey", k, "-in", c, "-out", p, "-passout", `pass:${PASS}`], { env, stdio: "ignore" });
  return readFileSync(p);
}

const KIT = { restaurantId: "r", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, backendSeries: [], provider: "acbrlib", portalUrl: "", defaultProfile: null, fetchedAt: "", configId: "cfg-1",
  issuer: { cnpj: CNPJ, ie: "1", legalName: "LOJA TESTE LTDA", tradeName: "Loja", street: "R", number: "1", district: "C", city: "Rio", cityIbge: "3304557", uf: "RJ", zip: "22010000" }, profiles: {} };

let m;
const step = async (name, fn) => { await fn(); console.log(`✔ ${name}`); };
try {
  const data = join(dir, "comunicador");
  m = new ManagedCommunicator({ exe, dataDir: data });
  const transport = new ExternalCommunicator(() => m.connection());

  await step("o PDV abre o comunicador sozinho: porta própria, token gerado, só no 127.0.0.1, ACBrLib real", async () => {
    await m.start();
    assert.equal(m.state.state, "running", `${m.state.message}\n${m.log.join("\n")}`);
    const h = await transport.health();
    assert.ok(h.ok, JSON.stringify(h));
    assert.equal(h.engine, "acbrlib");
    const env = readFileSync(join(data, ".env"), "utf8");
    assert.match(env, /^ACBR_HOST=127\.0\.0\.1$/m);
    assert.match(env, /^ACBR_SIMULADOR=0$/m);
    const wrong = await new ExternalCommunicator(() => ({ ...m.connection(), token: "outro-token-qualquer-1234567890" })).health();
    assert.equal(wrong.ok, false, "token errado não entra");
  });

  const pfx = testPfx();
  const sha = createHash("sha256").update(pfx).digest("hex");
  const asked = [];
  const api = { request: async (_method, path) => {
    asked.push(path);
    return path.includes(`tenho=${sha}`) ? { configurado: true, mudou: false, sha256: sha, vence_em: "2027-01-01T00:00:00Z" }
      : { configurado: true, mudou: true, sha256: sha, vence_em: "2027-01-01T00:00:00Z", pfx_base64: pfx.toString("base64"), senha: PASS };
  } };
  const h = open(":memory:");
  saveKit(h, KIT);
  const provision = (manager, force = false) => provisionCertificate({ h, api, transport, manager, operatorId: "u1", force });

  await step("caixa sem gerente: não pede o A1 ao StarChef", async () => {
    const s = await provision(false);
    assert.equal(s.status, "needs_manager");
    assert.equal(asked.length, 0);
  });

  await step("gerente: o A1 do StarChef vai ao comunicador, que o abre com a senha e confere o CNPJ", async () => {
    const s = await provision(true);
    assert.equal(s.status, "ok", s.message);
    const r = await transport.call("/v1/config/ler", {});
    const e = r.data.emitentes.find((x) => String(x.cnpj).replace(/\D/g, "") === CNPJ);
    assert.equal(e?.certificado?.presente, true, JSON.stringify(r.data));
    assert.ok(!e.certificado.erro, e.certificado.erro);
    assert.ok(!e.certificado.vencido);
    const saved = JSON.stringify(h.raw.prepare("SELECT value FROM settings").all()) + JSON.stringify(h.raw.prepare("SELECT * FROM audit_logs").all());
    assert.ok(!saved.includes(PASS) && !saved.includes(pfx.toString("base64").slice(0, 40)), "nem o arquivo nem a senha ficam no banco do PDV");
  });

  await step("comunicador reiniciado (Reparar): mesmo token, A1 continua lá e o StarChef responde 'não mudou'", async () => {
    const before = m.connection();
    await m.restart();
    assert.equal(m.state.state, "running");
    assert.equal(m.connection().token, before.token);
    asked.length = 0;
    const s = await provision(true);
    assert.equal(s.status, "ok");
    assert.ok(asked[0].includes(`tenho=${sha}`), asked[0]);
  });

  await step("ao fechar, o comunicador fecha junto e não fica PID para trás", async () => {
    await m.stop();
    assert.equal(m.state.state, "off");
    assert.equal(existsSync(join(data, "comunicador.pid")), false);
    assert.equal((await transport.health()).ok, false);
    m = null;
  });
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  if (m) await m.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
