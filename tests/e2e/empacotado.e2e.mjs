/** App EMPACOTADO (dist/win-unpacked): módulos nativos, emissor embutido, travas e proteção de testes. `npm run dist` antes. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, root } from "./harness.mjs";

const exe = join(root, "dist/win-unpacked/StarChef Desktop.exe");
assert.ok(existsSync(exe), "rode npm run dist");
const profile = mkdtempSync(join(tmpdir(), "starchef-pack-"));
let app;
try {
  // Variáveis de teste presentes de propósito: o app instalado tem de ignorá-las.
  app = await launch(profile, { STARCHEF_E2E_SCALE_PORT: "1", STARCHEF_E2E_PFX: "C:\\x" }, exe);
  assert.equal(await app.js("!!document.querySelector('[data-login=form]')"), true);
  console.log("✔ abre na tela de entrada (SQLite, serial e koffi carregados do pacote)");
  assert.equal((await app.js("window.starchef.config.get()")).apiUrl, "https://api.starchef.com.br/api/v1");
  for (let i = 0; i < 120 && !existsSync(join(profile, "fiscal", "comunicador.pid")); i++) await new Promise((r) => setTimeout(r, 250));
  assert.ok(existsSync(join(profile, "fiscal", "comunicador.pid")), "emissor não subiu");
  for (let i = 0; i < 80 && !existsSync(join(profile, "fiscal", "log", "servico.log")); i++) await new Promise((r) => setTimeout(r, 250));
  await new Promise((r) => setTimeout(r, 1500));
  const { readFileSync } = await import("node:fs");
  const log = readFileSync(join(profile, "fiscal", "log", "servico.log"), "latin1");
  assert.match(log, /motor acbrlib/, log);
  assert.ok(!/motor simulador/.test(log), "o app instalado nunca simula a SEFAZ");
  console.log("✔ emissor embutido sobe com a ACBrLib real e ignora o modo simulado");
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  if (app) await app.kill();
  rmSync(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
