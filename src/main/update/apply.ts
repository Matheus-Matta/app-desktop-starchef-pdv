/**
 * Como trocar a versão em cada jeito de instalar. Sem Electron: testável.
 *   win-setup  instalador NSIS em silêncio; ele mesmo reabre o app (--force-run)
 *   win-zip    zip portátil no Windows: extrai ao lado, e um script troca as pastas depois que o app fecha e reabre
 *   linux-zip  o mesmo no Linux
 *   linux-deb  .deb: pede a senha do administrador (pkexec) para instalar e reabre
 */
import { posix, win32 } from "node:path";

import type { UpdateKind } from "../../shared/ipc.ts";

export const UNINSTALLER = "Uninstall StarChef Desktop.exe";

export function detectKind(platform: NodeJS.Platform, execPath: string, exists: (p: string) => boolean): UpdateKind | null {
  if (platform === "win32") return exists(win32.join(win32.dirname(execPath), UNINSTALLER)) ? "win-setup" : "win-zip";
  if (platform === "linux") return execPath.startsWith("/opt/") ? "linux-deb" : "linux-zip";
  return null;
}

const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export type Plan = { command: string; args: string[]; script?: { file: string; text: string } };

/**
 * O que rodar, já desligado do app, para concluir a troca. `newDir`: pasta já extraída (zip); `file`: o pacote baixado.
 * Se a troca de pasta falhar, a versão antiga volta para o lugar e abre: o caixa nunca fica sem app.
 */
export function plan(kind: UpdateKind, o: { pid: number; execPath: string; file: string; newDir?: string; scriptDir: string }): Plan {
  // caminhos do sistema de destino, não de quem roda (os testes rodam os dois tipos em qualquer sistema)
  const path = kind.startsWith("win-") ? win32 : posix;
  const app = path.dirname(o.execPath);
  if (kind === "win-setup") return { command: o.file, args: ["/S", "--force-run"] };
  if (kind === "win-zip") {
    const text = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$app = ${ps(app)}; $new = ${ps(o.newDir ?? "")}; $old = ${ps(`${app}.old`)}; $exe = ${ps(o.execPath)}`,
      `Wait-Process -Id ${o.pid} -Timeout 120`,
      "Start-Sleep -Milliseconds 800",
      "Remove-Item -LiteralPath $old -Recurse -Force",
      "$moved = $false",
      // processos filhos do Electron podem segurar arquivos por alguns segundos depois do principal
      "for ($i = 0; $i -lt 30 -and -not $moved; $i++) { try { Move-Item -LiteralPath $app -Destination $old -ErrorAction Stop; $moved = $true } catch { Start-Sleep -Seconds 1 } }",
      "if ($moved) { try { Move-Item -LiteralPath $new -Destination $app -ErrorAction Stop } catch { Move-Item -LiteralPath $old -Destination $app; $moved = $false } }",
      "Start-Process -FilePath $exe",
      "if ($moved) { Start-Sleep -Seconds 8; Remove-Item -LiteralPath $old -Recurse -Force }",
      "",
    ].join("\r\n");
    const file = path.join(o.scriptDir, "trocar-versao.ps1");
    return { command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", file], script: { file, text } };
  }
  const wait = `while kill -0 ${o.pid} 2>/dev/null; do sleep 0.5; done`;
  const lines = kind === "linux-zip"
    ? ["#!/bin/sh", `app=${sh(app)}; new=${sh(o.newDir ?? "")}; old=${sh(`${app}.old`)}; exe=${sh(o.execPath)}`, wait, "sleep 1", 'rm -rf "$old"',
      'if mv "$app" "$old"; then', '  if ! mv "$new" "$app"; then mv "$old" "$app"; fi', "fi", 'nohup "$exe" >/dev/null 2>&1 &', 'sleep 8; [ -d "$app" ] && rm -rf "$old"', ""]
    : ["#!/bin/sh", wait, `pkexec dpkg -i ${sh(o.file)} || true`, `nohup ${sh(o.execPath)} >/dev/null 2>&1 &`, ""];
  const file = path.join(o.scriptDir, "trocar-versao.sh");
  return { command: "/bin/sh", args: [file], script: { file, text: lines.join("\n") } };
}
