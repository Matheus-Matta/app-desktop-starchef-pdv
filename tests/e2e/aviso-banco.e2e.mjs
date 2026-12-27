// Aviso de "atualizando/conferindo o banco" (src/main/splash.ts): a abertura da loja segura o processo principal (15 a 20 s
// num PC de loja depois de atualizar o app, com um ano de vendas) e, sem ele, nada aparecia na tela.
//   1. login numa loja com o banco da versão anterior: o aviso aparece durante a migração e sai; o banco fica na versão nova
//   2. o app caiu com a loja aberta: no início seguinte, o aviso da conferência vem antes da janela do PDV e sai quando ela aparece
//   3. fechado direito e conferido hoje: sem aviso
// Precisa do build (npm run test:e2e:aviso).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MIGRATIONS } from "../../src/main/database/migrations.ts";
import { open, schemaVersion } from "../../src/main/database/index.ts";
import { launch, root, sleep } from "./harness.mjs";

const electron = createRequire(import.meta.url)("electron");
const Database = createRequire(join(root, "package.json"))("better-sqlite3");
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
const ACC = "aaaaaaaa-0000-4000-8000-000000000009", STORE = "bbbbbbbb-0000-4000-8000-000000000009";
const LAST = MIGRATIONS.at(-1).version;

// StarChef de mentira: só o login e listas vazias
const server = createHttp((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const path = new URL(req.url, "http://x").pathname.replace("/api/v1", "");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (path === "/auth/login/") return res.end(JSON.stringify({ access: "acc", refresh: "ref", user: { id: "u1", username: "ana", email: "ana@x.com", name: "Ana Caixa", account_id: ACC, account_name: "Conta", restaurant_id: STORE, restaurant_name: "Cantina Teste", profile_type: "manager" } }));
    if (path === `/restaurants/${STORE}/`) return res.end(JSON.stringify({ trade_name: "Cantina Teste", pdv_layout: "market" }));
    res.end(JSON.stringify({ count: 0, next: null, results: [] }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const api = `http://127.0.0.1:${server.address().port}/api/v1`;

/** Anota, a cada 40 ms, as janelas abertas ("aviso" ou "pdv") enquanto `until()` não diz para parar. */
async function pages(port, until) {
  const seen = [];
  for (let i = 0; i < 1500 && !(await until(seen)); i++) {
    await sleep(40);
    let list;
    try { list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === "page"); } catch { continue; }
    // janela recém-criada fica em about:blank até carregar: ainda não é nem o aviso nem o PDV
    const now = list.filter((p) => p.url && p.url !== "about:blank").map((p) => (p.url.startsWith("data:") ? "aviso" : "pdv")).sort().join("+");
    if (now && seen.at(-1) !== now) seen.push(now);
  }
  return seen;
}

/** Abre o app (com a sessão salva no perfil) e anota as janelas até a do PDV ficar sozinha. */
async function start(profile) {
  const port = await freePort();
  const env = { ...process.env, STARCHEF_E2E_FISCAL_URL: "http://127.0.0.1:9" };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [root, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { cwd: root, env, stdio: "ignore" });
  try {
    const seen = await pages(port, (s) => s.at(-1) === "pdv");
    await sleep(500);
    return seen;
  } finally { child.kill(); await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r))); }
}

const step = async (name, fn) => { await fn(); console.log(`✔ ${name}`); };
const base = mkdtempSync(join(tmpdir(), "starchef-aviso-")), profile = join(base, "perfil"), dir = join(profile, "stores", ACC, STORE), db = join(dir, "starchef.sqlite");
let app;
try {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(profile, "config.json"), JSON.stringify({ apiUrl: api }));
  open(db, MIGRATIONS.filter((m) => m.version < LAST)).raw.close(); // a loja como a versão anterior do app deixou

  await step("login numa loja com o banco da versão anterior: o aviso aparece durante a migração e sai; o banco fica na versão nova", async () => {
    app = await launch(profile);
    let stop = false;
    const watching = pages(app.port, () => stop);
    await app.js("document.querySelector('[aria-label=Usuário]').select()");
    await app.type("ana");
    await app.js("document.querySelector('[aria-label=Senha]').select()");
    await app.type("segredo123");
    await app.key("Enter");
    await app.until("!!document.querySelector('[role=status]') && !document.querySelector('[role=status]').textContent.includes('Carregando')", "entrar no PDV");
    await sleep(400);
    stop = true;
    const seen = await watching;
    assert.ok(seen.includes("aviso+pdv"), seen.join(" → "));
    assert.equal(seen.at(-1), "pdv", seen.join(" → "));
    const r = new Database(db, { readonly: true });
    try { assert.equal(schemaVersion(r), LAST); } finally { r.close(); }
    // O Chromium grava a chave do cofre (Local State) alguns segundos depois de criá-la: matar antes perde a sessão salva
    const t0 = Date.now();
    while (!existsSync(join(profile, "Local State")) && Date.now() - t0 < 30_000) await sleep(250);
    await app.kill(); // como uma queda: a marca de "aberto" fica
    app = null;
  });

  await step("o app caiu com a loja aberta: o aviso da conferência vem antes da janela do PDV e sai quando ela aparece", async () => {
    const seen = await start(profile);
    assert.equal(seen[0], "aviso", seen.join(" → "));
    assert.equal(seen.at(-1), "pdv", seen.join(" → "));
  });

  await step("fechado direito e conferido hoje: sem aviso", async () => {
    rmSync(`${db}.aberto`, { force: true }); // o que o fechamento normal faz
    assert.deepEqual(await start(profile), ["pdv"]);
  });
  console.log("\naviso do banco: 3 passos ok");
} finally {
  await app?.kill();
  server.close();
  // processos filhos do Electron ainda soltando a pasta logo depois do fim: tenta de novo, e sobra no %TEMP% em último caso
  try { rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch { /* fica no %TEMP% */ }
}
