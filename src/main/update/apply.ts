/**
 * Como trocar a versão em cada jeito de instalar. Sem Electron: testável.
 *   win-setup  instalador NSIS em silêncio, depois que o app fecha, na MESMA pasta (/D) e no mesmo modo; ele reabre o app
 *              (--force-run) e o roteiro confere que abriu, tentando de novo se não
 *   win-zip    zip portátil no Windows: extrai na pasta de atualizações do app e, depois que ele fecha, copia por cima da
 *              MESMA pasta (robocopy /MIR: substitui tudo e apaga o que saiu da versão). Atalhos e o caminho não mudam.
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
/** Registro de cada troca, na pasta de atualizações: o app lê a última linha "ERRO" para dizer por que não atualizou. */
export const LOG = "atualizacao.log";

/**
 * `version`: a versão que deve ficar instalada (conferida no .exe ao final). `admin`: a pasta do app não é gravável por
 * este usuário (instalado "para todos" em Arquivos de Programas): o instalador roda elevado, com o aviso do Windows.
 */
export function plan(kind: UpdateKind, o: { pid: number; execPath: string; file: string; newDir?: string; scriptDir: string; version: string; admin?: boolean }): Plan {
  // caminhos do sistema de destino, não de quem roda (os testes rodam os dois tipos em qualquer sistema)
  const path = kind.startsWith("win-") ? win32 : posix;
  const app = path.dirname(o.execPath);
  if (kind === "win-setup" || kind === "win-zip") {
    const quiet = "/NFL /NDL /NJH /NJS /NP";
    const head = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$app = ${ps(app)}; $exe = ${ps(o.execPath)}; $versao = ${ps(o.version)}; $log = ${ps(path.join(o.scriptDir, LOG))}`,
      "function Log($m) { Add-Content -LiteralPath $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m) -Encoding UTF8 }",
      `Set-Location -LiteralPath ${ps(o.scriptDir)}`,
      `Log "troca para $versao (${kind}) em $app"`,
      `Wait-Process -Id ${o.pid} -Timeout 120`,
      // Não só o principal: GPU, crashpad e outros filhos do Electron rodam da mesma pasta e prendem arquivos. Sem
      // isto a cópia falhava, a versão antiga reabria e instalava de novo ao abrir — o "abre e fecha".
      "$pasta = (Resolve-Path -LiteralPath $app).Path.TrimEnd('\\') + '\\'",
      "$deApp = { Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($pasta, [StringComparison]::OrdinalIgnoreCase) } }",
      "for ($i = 0; $i -lt 30 -and (& $deApp); $i++) { Start-Sleep -Seconds 1 }",
      "& $deApp | Stop-Process -Force",
      "Start-Sleep -Milliseconds 800",
    ];
    const tail = [
      "$tem = [string](Get-Item -LiteralPath $exe).VersionInfo.ProductVersion",
      "if ($tem -eq $versao -or $tem -eq \"$versao.0\") { Log \"ok: $versao instalada\" } else { Log \"ERRO: depois da troca o app ainda está na versão $tem\" }",
      // Reabrir é obrigatório: o caixa não pode ficar sem app. Abre, confere se subiu e tenta de novo (a última pelo
      // Explorer, como o usuário daria dois cliques). Duas aberturas não fazem mal: a segunda só traz a primeira à frente.
      "function Aberto($s) { for ($j = 0; $j -lt $s; $j++) { if (& $deApp) { return $true }; Start-Sleep -Seconds 1 }; return $false }",
      "if (-not (Aberto 8)) {",
      "  Start-Process -FilePath $exe -WorkingDirectory $app",
      "  if (-not (Aberto 15)) { Log 'o app não abriu; tentando pelo Explorer'; Start-Process -FilePath 'explorer.exe' -ArgumentList ('\"' + $exe + '\"') }",
      "  if (Aberto 15) { Log 'app reaberto' } else { Log 'ERRO: o app não reabriu sozinho; abra pelo atalho' }",
      "} else { Log 'app reaberto' }",
    ];
    const body = kind === "win-setup"
      ? [
        // Na MESMA pasta do app aberto (/D, sempre o último e sem aspas) e no mesmo modo: sem isso o instalador em
        // silêncio podia ir para a pasta padrão, e o atalho continuava abrindo a versão antiga.
        // --force-run: o próprio instalador abre o app ao terminar, como o usuário logado (mesmo quando roda elevado).
        `$setup = ${ps(o.file)}`,
        `$argumentos = @('/S', '--updated', '--force-run', '${o.admin ? "/allusers" : "/currentuser"}', "/D=$app")`,
        // Sem -Wait: no Windows PowerShell ele espera também os processos que o instalador abre (o próprio app, com
        // --force-run) e o roteiro parava ali, sem nunca reabrir. Espera só o instalador, com limite.
        `$p = Start-Process -FilePath $setup -ArgumentList $argumentos -PassThru${o.admin ? " -Verb RunAs" : ""}`,
        "if ($p) {",
        "  if ($p.WaitForExit(600000)) { Log \"instalador terminou com código $($p.ExitCode)\" } else { Log 'ERRO: o instalador não terminou em 10 minutos' }",
        "} else { Log 'ERRO: o instalador não abriu (permissão de administrador negada?)' }",
        ...tail,
        "",
      ]
      : [
        // Copiar por cima, e não renomear pastas: o Windows não renomeia a pasta que algum processo usa como pasta
        // atual (o app aberto com dois cliques, o Explorer nela).
        `$new = ${ps(o.newDir ?? "")}; $bak = ${ps(path.join(o.scriptDir, "versao-anterior"))}`,
        // cópia da versão atual: se a nova não entrar inteira, ela volta e o caixa nunca fica sem app
        `robocopy $app $bak /MIR /R:2 /W:1 ${quiet} | Out-Null`,
        "$ok = $false",
        "if ($LASTEXITCODE -lt 8) {",
        // processos filhos do Electron podem segurar arquivos por alguns segundos depois do principal
        `  for ($i = 0; $i -lt 3 -and -not $ok; $i++) { robocopy $new $app /MIR /R:10 /W:1 ${quiet} | Out-Null; $ok = $LASTEXITCODE -lt 8; if (-not $ok) { Log "cópia falhou (robocopy $LASTEXITCODE)"; Start-Sleep -Seconds 2 } }`,
        `  if (-not $ok) { robocopy $bak $app /MIR /R:10 /W:1 ${quiet} | Out-Null; Log 'ERRO: arquivos do app em uso; a versão anterior voltou' }`,
        "} else { Log \"ERRO: não deu para guardar a versão atual (robocopy $LASTEXITCODE)\" }",
        ...tail,
        "Start-Sleep -Seconds 8",
        "Remove-Item -LiteralPath $new -Recurse -Force",
        "Remove-Item -LiteralPath $bak -Recurse -Force",
        "",
      ];
    // Com BOM: sem ele o Windows PowerShell lê o roteiro no código de página antigo e um acento no caminho ("Área de
    // Trabalho", usuário "João") vira outro texto — a troca não achava as pastas e o app ficava na versão antiga.
    const text = "﻿" + [...head, ...body].join("\r\n");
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
