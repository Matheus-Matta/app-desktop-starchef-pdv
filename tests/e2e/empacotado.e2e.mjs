/** App EMPACOTADO (dist/win-unpacked): módulos nativos, Comunicador Fiscal que vem junto, travas e proteção de testes. `npm run dist` antes. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, root } from "./harness.mjs";

const exe = join(root, "dist/win-unpacked/StarChef Desktop.exe");
assert.ok(existsSync(exe), "rode npm run dist");
assert.ok(existsSync(join(root, "dist/win-unpacked/resources/comunicador/AcbrFiscal.exe")), "o Comunicador Fiscal não foi para o pacote");
const profile = mkdtempSync(join(tmpdir(), "starchef-pack-"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let app;
const pids = [];
try {
  // Variáveis de teste presentes de propósito: o app instalado tem de ignorá-las.
  app = await launch(profile, { STARCHEF_E2E_SCALE_PORT: "1", STARCHEF_FISCAL_SIMULADOR: "1", STARCHEF_FISCAL_EXE: "C:\\x.exe" }, exe);
  assert.equal(await app.js("!!document.querySelector('[data-login=form]')"), true);
  console.log("✔ abre na tela de entrada (SQLite, serial e koffi carregados do pacote)");
  assert.equal((await app.js("window.starchef.config.get()")).apiUrl, "https://api.starchef.com.br/api/v1");

  // O PDV abre o comunicador que veio no pacote, com token e porta só dele, preso ao 127.0.0.1.
  const dir = join(profile, "comunicador");
  for (let i = 0; i < 120 && !existsSync(join(dir, "comunicador.pid")); i++) await wait(250);
  assert.ok(existsSync(join(dir, "comunicador.pid")), "o comunicador não subiu");
  pids.push(Number(readFileSync(join(dir, "comunicador.pid"), "utf8")));
  const env = Object.fromEntries(
    readFileSync(join(dir, ".env"), "utf8")
      .split(/\r?\n/)
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  assert.equal(env.ACBR_HOST, "127.0.0.1");
  assert.equal(env.ACBR_SIMULADOR, "0", "o app instalado nunca simula a SEFAZ");
  assert.ok(env.ACBRLIB_TOKEN?.length >= 32, "token do comunicador");
  let health = null;
  for (let i = 0; i < 120 && !health; i++) {
    health = await fetch(`http://127.0.0.1:${env.ACBR_PORT}/health`, { headers: { Authorization: `Bearer ${env.ACBRLIB_TOKEN}` } })
      .then((r) => r.json())
      .catch(() => null);
    if (!health) await wait(250);
  }
  assert.ok(health, "o /health do comunicador não respondeu");
  assert.equal(health.modo, "local", JSON.stringify(health));
  assert.equal(health.lib, true, JSON.stringify(health));
  assert.notEqual(health.motor, "simulador", JSON.stringify(health));
  console.log(`✔ Comunicador Fiscal do pacote sobe sozinho na porta ${env.ACBR_PORT} com a ACBrLib real (${health.motor})`);
  const versao = readFileSync(join(root, "dist/win-unpacked/resources/comunicador/versao.txt"), "utf8").trim();
  console.log(`  versão do comunicador no pacote: ${versao}`);

  // O teste derruba o PDV à força (sem will-quit) e o comunicador fica órfão: o PDV reaberto o encerra e abre outro.
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const orphan = Number(readFileSync(join(dir, "comunicador.pid"), "utf8"));
  await app.kill();
  app = null;
  app = await launch(profile, {}, exe);
  let now = orphan;
  for (let i = 0; i < 120 && (now === orphan || !now); i++) {
    await wait(250);
    try {
      now = Number(readFileSync(join(dir, "comunicador.pid"), "utf8"));
    } catch {
      now = 0;
    }
  }
  assert.notEqual(now, orphan, "o PDV reaberto não trocou o comunicador");
  assert.equal(alive(orphan), false, "o comunicador órfão continuou aberto");
  console.log("✔ PDV reaberto encerra o comunicador que ficou órfão e abre outro");
  pids.push(now);
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  if (app) await app.kill();
  // o comunicador deste teste não fica aberto depois dele
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      /* já fechou */
    }
  }
  rmSync(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
