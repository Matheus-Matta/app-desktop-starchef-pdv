/**
 * Roda o electron-vite sem `ELECTRON_RUN_AS_NODE` herdado (o VS Code e outros apps Electron o
 * passam para os processos filhos; com ele o Electron sobe como Node puro e `app` fica undefined).
 *
 * Chama o próprio arquivo do electron-vite com este Node, sem shell: os argumentos vão como estão
 * (o `shell: true` só os concatenava, e o Node 24 avisa disso com o DEP0190).
 *
 * No `dev` (Windows) vigia a memória de tudo o que ele abriu (Vite, Electron e as telas, Comunicador):
 * passou do limite, ou o Windows ficou sem memória livre, fecha tudo e grava em `dev-memoria.log` qual
 * processo cresceu. Sem isso um vazamento enchia a memória até travar o PC inteiro.
 *   STARCHEF_DEV_LIMITE_MB  soma da memória privada dos processos do dev (padrão 4000)
 *   STARCHEF_DEV_LIVRE_MB   memória livre mínima do Windows (padrão 1500)
 *   STARCHEF_DEV_VIGIA=0    desliga a vigia
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

delete process.env.ELECTRON_RUN_AS_NODE;
const require = createRequire(import.meta.url);
const pkg = require.resolve("electron-vite/package.json");
const bin = join(dirname(pkg), require(pkg).bin["electron-vite"]);
const args = process.argv.slice(2);
const child = spawn(process.execPath, [bin, ...args], { stdio: "inherit", env: process.env });
let watcher = null;
child.on("exit", (code, signal) => { watcher?.kill(); process.exit(code ?? (signal ? 1 : 0)); });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { watcher?.kill(); child.kill(s); });

if (args[0] === "dev" && process.platform === "win32" && process.env.STARCHEF_DEV_VIGIA !== "0") watch(child.pid);

function watch(root) {
  const limit = Number(process.env.STARCHEF_DEV_LIMITE_MB) || 4000;
  const minFree = Number(process.env.STARCHEF_DEV_LIVRE_MB) || 1500;
  const report = join(dirname(dirname(pkg)), "..", "dev-memoria.log");
  // Um PowerShell só, de pé, que a cada 3 s manda uma linha JSON com a memória livre e os processos (um por chamada
  // custava ~150 MB e meio segundo de processador a cada vez).
  const loop = `$ErrorActionPreference='SilentlyContinue'; while ($true) {
    $os = Get-CimInstance Win32_OperatingSystem
    $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, PrivatePageCount, CommandLine
    [pscustomobject]@{ free = [int64]$os.FreePhysicalMemory; procs = @($all | ForEach-Object { @{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; mem = [int64]$_.PrivatePageCount; type = $(if ($_.CommandLine -match '--type=(\\S+)') { $matches[1] } elseif ($_.CommandLine -match 'utility-sub-type=(\\S+)') { $matches[1] } else { '' }) } }) } | ConvertTo-Json -Compress -Depth 4
    Start-Sleep -Seconds 3 }`;
  watcher = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", loop], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let lastLog = 0, stopped = false;
  createInterface({ input: watcher.stdout }).on("line", (line) => {
    if (stopped) return;
    let d;
    try { d = JSON.parse(line); } catch { return; }
    // Só a árvore do dev: o electron-vite e o que ele (e o Electron) abriu.
    const kids = new Map();
    for (const p of d.procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p);
    const mine = [], todo = [root];
    while (todo.length) { const pid = todo.pop(); for (const p of kids.get(pid) ?? []) { mine.push(p); todo.push(p.pid); } }
    const self = d.procs.find((p) => p.pid === root);
    if (self) mine.push({ ...self, type: "vite" });
    const mb = (b) => Math.round(b / 1048576);
    const label = (p) => (p.type || (p.name === "electron.exe" ? "principal" : p.name.replace(/\.exe$/i, "")));
    const total = mb(mine.reduce((a, p) => a + p.mem, 0)), free = Math.round(d.free / 1024);
    const parts = mine.filter((p) => p.mem > 30 * 1048576).sort((a, b) => b.mem - a.mem).map((p) => `${label(p)} ${mb(p.mem)}`).join(", ");
    const now = Date.now();
    if (now - lastLog > 60_000) { lastLog = now; console.log(`\x1b[90m[memória] dev ${total} MB (${parts}) · livre no Windows ${free} MB\x1b[0m`); }
    if (total < limit && free > minFree) return;
    stopped = true;
    const why = total >= limit ? `o dev passou de ${limit} MB (${total} MB)` : `o Windows ficou com só ${free} MB livres`;
    const text = `${new Date().toISOString()} PAROU: ${why}\n  ${mine.sort((a, b) => b.mem - a.mem).map((p) => `${label(p)} (${p.name} ${p.pid}): ${mb(p.mem)} MB`).join("\n  ")}\n`;
    try { appendFileSync(report, text); } catch { /* sem o arquivo, fica o terminal */ }
    console.error(`\n\x1b[31m[memória] ${why}: fechei o dev para não travar o PC.\x1b[0m\n${text}Relatório em ${report}\n`);
    spawn("taskkill", ["/PID", String(root), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("exit", () => process.exit(1));
  });
}
