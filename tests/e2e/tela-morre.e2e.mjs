/** A tela morre no meio da venda: ela volta sozinha e a venda está lá. Backend de teste em 18080. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, sleep } from "./harness.mjs";

const profile = mkdtempSync(join(tmpdir(), "starchef-morre-"));
writeFileSync(join(profile, "config.json"), JSON.stringify({ apiUrl: "http://127.0.0.1:18080/api/v1" }));
const app = await launch(profile);
try {
  await app.js("document.querySelector('[aria-label=Usuário]').select()");
  await app.type("caixa.maria");
  await app.js("document.querySelector('[aria-label=Senha]').focus()");
  await app.type("admin12345");
  await app.key("Enter");
  await app.until("document.body.textContent.includes('produtos ·')", "entrar");
  await app.scan("BP-REFRI");
  await app.until("document.querySelector('[aria-live=polite]').textContent.includes('7,00')", "item");
  await sleep(500);
  app.crash();
  await sleep(6000);
  const d = await app.diagnose();
  assert.deepEqual([d.processo, d.telaRecarregou], ["vivo", true], JSON.stringify(d));
  assert.match(d.log.join(), /processo da tela terminou/);
  const total = await app.fresh("document.querySelector('[aria-live=polite]')?.textContent ?? document.body.textContent.slice(0, 80)");
  assert.match(total, /7,00/, total);
  console.log("✔ a tela morreu, voltou sozinha e a venda foi recuperada");
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  await app.kill();
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 }); } catch { /* limpeza */ }
}
