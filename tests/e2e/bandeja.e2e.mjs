/**
 * Bandeja (doc 10, seção 7), no Electron de verdade: fechar a janela esconde e o processo continua; abrir o app de novo
 * traz a janela; com a bandeja desligada em F8 › Atualização, fechar a janela fecha o app. Rode depois do build
 * (`npm run test:e2e` faz o build). Em desenvolvimento a bandeja só liga com STARCHEF_BANDEJA=1.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, root, sleep } from "./harness.mjs";

const profile = mkdtempSync(join(tmpdir(), "starchef-bandeja-"));
const step = async (name, fn) => { await fn(); console.log(`✔ ${name}`); };
const app = await launch(profile, { STARCHEF_BANDEJA: "1" });
// por conexão nova: fechar a janela derruba a conexão de depuração aberta (a página continua, escondida)
const visible = () => app.fresh("document.visibilityState").catch(() => "sem página");
/**
 * O "x" da janela: o Windows manda WM_CLOSE à janela principal do processo (o `window.close()` da página não serve — o
 * Electron destrói a página sem passar pelo fechamento da janela, que é onde a bandeja entra).
 */
const closeButton = () => execFileSync("powershell.exe", ["-NoProfile", "-Command", `Add-Type -Name W -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);'; $h = (Get-Process -Id ${app.pid}).MainWindowHandle; if ($h -eq 0) { exit 3 }; [void][U.W]::PostMessage($h, 0x0010, [System.IntPtr]::Zero, [System.IntPtr]::Zero)`], { stdio: "ignore" });
if (process.platform !== "win32") { console.log("pulado: o \"x\" da janela é simulado pelo Windows (WM_CLOSE)"); await app.kill(); process.exit(0); }
/** Pelo Windows: a janela do app está visível, e é ela a da frente (a página fica "hidden" também quando está coberta)? */
const native = () => { try { return execFileSync("powershell.exe", ["-NoProfile", "-Command", `Add-Type -Name F -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);'; $f = [U.F]::GetForegroundWindow(); $p = 0; [void][U.F]::GetWindowThreadProcessId($f, [ref]$p); $m = (Get-Process -Id ${app.pid}).MainWindowHandle; "janela=$m frente=$f processoDaFrente=$p app=${app.pid}"`], { encoding: "utf8" }).trim(); } catch (e) { return String(e); } };
const waitFor = async (want, what) => { for (let i = 0; i < 200; i++) { if ((await visible()) === want) return; await sleep(100); } throw new Error(`Tempo esgotado: ${what} (página ${await visible()}; ${native()})`); };

try {
  await step("abre visível, com a bandeja ligada por padrão", async () => {
    await waitFor("visible", "janela aparecer");
    assert.equal((await app.js("window.starchef.config.get()")).background, true);
  });

  await step("fechar a janela esconde: o processo continua (a fila segue andando)", async () => {
    closeButton();
    await waitFor("hidden", "janela esconder");
    await sleep(500);
    assert.equal((await app.diagnose()).processo, "vivo");
  });

  await step("abrir o app de novo (atalho) traz a mesma janela de volta, sem segundo PDV", async () => {
    const env = { ...process.env, STARCHEF_BANDEJA: "1" };
    delete env.ELECTRON_RUN_AS_NODE;
    const second = spawn(createRequire(import.meta.url)("electron"), [root, `--user-data-dir=${profile}`], { cwd: root, env, stdio: "ignore" });
    const code = await new Promise((r) => second.once("exit", r));
    assert.equal(code, 0, "a segunda instância só avisa a primeira e sai");
    await waitFor("visible", "janela voltar");
  });

  await step("bandeja desligada: fechar a janela fecha o app", async () => {
    assert.equal(await app.fresh("window.starchef.config.set({ background: false }).then((c) => c.background)"), false);
    closeButton();
    for (let i = 0; i < 100 && (await app.diagnose()).processo === "vivo"; i++) await sleep(100);
    assert.notEqual((await app.diagnose()).processo, "vivo");
  });
  console.log("\nbandeja: 4 passos ok");
} finally {
  if ((await app.diagnose()).processo === "vivo") await app.kill();
  rmSync(profile, { recursive: true, force: true });
}
