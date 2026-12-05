/**
 * Como trocar a versão em cada jeito de instalar. Sem Electron: testável.
 *   win-setup  instalador NSIS em silêncio, depois que o app fecha, na MESMA pasta (/D) e no mesmo modo; ele reabre o app
 *              (--force-run) e o roteiro confere que abriu, tentando de novo se não
 *   win-zip    zip portátil no Windows: extrai na pasta de atualizações do app e, depois que ele fecha, copia por cima da
 *              MESMA pasta (robocopy /MIR: substitui tudo e apaga o que saiu da versão). Atalhos e o caminho não mudam.
 *   linux-zip  o mesmo no Linux
 *   linux-deb  .deb: pede a senha do administrador (pkexec) para instalar e reabre
 * No Windows a troca é VISÍVEL (janela "Atualizando…" com a etapa) e TRAVADA: enquanto o roteiro trabalha, abrir o PDV
 * só avisa que a atualização está em andamento (boot.ts), em vez de brigar com o instalador pelos arquivos.
 */
import { readFileSync, statSync } from "node:fs";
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

export type Plan = { command: string; args: string[]; script?: { file: string; text: string }; extra?: { file: string; text: string }[] };

/** Na pasta de atualizações enquanto o roteiro troca a versão: o número do processo dele. O app não abre com ela viva. */
export const LOCK = "instalando.trava";
/**
 * O roteiro de troca está trabalhando (trava recente com o processo dele vivo): abrir agora prenderia os arquivos que o
 * instalador está trocando e a atualização falharia. Quem abre o PDV ao terminar é o próprio roteiro.
 */
export function updateRunning(file: string, now = Date.now(), alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } }): boolean {
  try {
    if (now - statSync(file).mtimeMs > 20 * 60_000) return false; // trava esquecida (desligaram no meio): não segura o caixa
    const pid = Number(readFileSync(file, "utf8").replace(/^﻿/, "").trim());
    return Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid);
  } catch {
    return false;
  }
}

/** A etapa da troca, que a janela "Atualizando…" mostra; apagar fecha a janela. */
export const STATUS = "instalando.etapa";

/** A janela da troca: sempre na frente, com barra correndo e a etapa; fecha quando o roteiro apaga a etapa (ou em 20 min). */
function splash(version: string, status: string): string {
  return "\uFEFF" + [
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "[System.Windows.Forms.Application]::EnableVisualStyles()", // sem isto a barra "correndo" fica vazia
    `$etapa = ${ps(status)}; $limite = (Get-Date).AddMinutes(20)`,
    "$f = New-Object System.Windows.Forms.Form",
    "$f.Text = 'StarChef Desktop'; $f.FormBorderStyle = 'FixedDialog'; $f.ControlBox = $false; $f.StartPosition = 'CenterScreen'; $f.TopMost = $true; $f.ClientSize = New-Object System.Drawing.Size(460, 150); $f.BackColor = [System.Drawing.Color]::White",
    "$t = New-Object System.Windows.Forms.Label; $t.Font = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold); $t.ForeColor = [System.Drawing.Color]::FromArgb(234, 88, 12); $t.AutoSize = $true; $t.Location = New-Object System.Drawing.Point(20, 16)",
    `$t.Text = ${ps(`Atualizando o StarChef Desktop para a versão ${version}`)}`,
    "$s = New-Object System.Windows.Forms.Label; $s.Font = New-Object System.Drawing.Font('Segoe UI', 10); $s.Size = New-Object System.Drawing.Size(420, 22); $s.Location = New-Object System.Drawing.Point(20, 50); $s.Text = 'Preparando…'",
    "$b = New-Object System.Windows.Forms.ProgressBar; $b.Style = 'Marquee'; $b.MarqueeAnimationSpeed = 30; $b.Size = New-Object System.Drawing.Size(420, 18); $b.Location = New-Object System.Drawing.Point(20, 78)",
    "$n = New-Object System.Windows.Forms.Label; $n.Font = New-Object System.Drawing.Font('Segoe UI', 9); $n.ForeColor = [System.Drawing.Color]::DimGray; $n.Size = New-Object System.Drawing.Size(420, 36); $n.Location = New-Object System.Drawing.Point(20, 106)",
    "$n.Text = 'Não abra o PDV nem desligue o computador: ele abre sozinho quando terminar.'",
    "$f.Controls.AddRange(@($t, $s, $b, $n))",
    "$r = New-Object System.Windows.Forms.Timer; $r.Interval = 400",
    "$r.Add_Tick({ if (-not (Test-Path -LiteralPath $etapa) -or (Get-Date) -gt $limite) { $r.Stop(); $f.Close(); return }; $m = [string](Get-Content -LiteralPath $etapa -Raw -Encoding UTF8); if ($m.Trim()) { $s.Text = $m.Trim() } })",
    "$r.Start()",
    "[void]$f.ShowDialog()",
    "",
  ].join("\r\n");
}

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
      `$trava = ${ps(path.join(o.scriptDir, LOCK))}; $etapa = ${ps(path.join(o.scriptDir, STATUS))}`,
      "function Log($m) { Add-Content -LiteralPath $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m) -Encoding UTF8 }",
      "function Etapa($m) { Set-Content -LiteralPath $etapa -Value $m -Encoding UTF8 }",
      // Primeiro a trava: o app que alguém abrir agora avisa e fecha, em vez de prender os arquivos da troca.
      "Set-Content -LiteralPath $trava -Value $PID -Encoding ASCII",
      `Set-Location -LiteralPath ${ps(o.scriptDir)}`,
      `Log "troca para $versao (${kind}) em $app"`,
      "Etapa 'Fechando o PDV…'",
      // Um texto só, com aspas: o PowerShell 5.1 não põe aspas nos itens de -ArgumentList, e a pasta tem espaço.
      `$janela = ${ps(path.join(o.scriptDir, "atualizando.ps1"))}`,
      "Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $janela + '\"') -WindowStyle Hidden -WorkingDirectory $env:TEMP",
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
      // Reabrir é obrigatório: o caixa não pode ficar sem app. Quem abre é o roteiro (como o usuário logado, mesmo com o
      // instalador elevado), já sem a trava; confere se subiu e tenta de novo (a última pelo Explorer, como dois cliques).
      "Etapa 'Abrindo o PDV…'",
      "Remove-Item -LiteralPath $trava -Force",
      "function Aberto($s) { for ($j = 0; $j -lt $s; $j++) { if (& $deApp) { return $true }; Start-Sleep -Seconds 1 }; return $false }",
      "Start-Process -FilePath $exe -WorkingDirectory $app",
      "if (-not (Aberto 15)) { Log 'o app não abriu; tentando pelo Explorer'; Start-Process -FilePath 'explorer.exe' -ArgumentList ('\"' + $exe + '\"') }",
      "if (Aberto 15) { Log 'app reaberto' } else { Log 'ERRO: o app não reabriu sozinho; abra pelo atalho' }",
      "Remove-Item -LiteralPath $etapa -Force",
    ];
    const body = kind === "win-setup"
      ? [
        // Na MESMA pasta do app aberto (/D, sempre o último e sem aspas) e no mesmo modo: sem isso o instalador em
        // silêncio podia ir para a pasta padrão, e o atalho continuava abrindo a versão antiga.
        // Sem --force-run: quem abre o app é o roteiro, depois de tirar a trava (aberto pelo instalador, ele veria a
        // trava ainda viva e fecharia).
        `$setup = ${ps(o.file)}`,
        `$argumentos = @('/S', '--updated', '${o.admin ? "/allusers" : "/currentuser"}', "/D=$app")`,
        "Etapa \"Instalando a versão $versao… (pode levar alguns minutos)\"",
        // Sem -Wait: no Windows PowerShell ele espera também os processos que o instalador abre, e o roteiro parava ali.
        // Espera só o instalador, com limite.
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
        "Etapa \"Instalando a versão $versao…\"",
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
    return { command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", file], script: { file, text },
      extra: [{ file: path.join(o.scriptDir, "atualizando.ps1"), text: splash(o.version, path.join(o.scriptDir, STATUS)) }] };
  }
  const wait = `while kill -0 ${o.pid} 2>/dev/null; do sleep 0.5; done`;
  const lines = kind === "linux-zip"
    ? ["#!/bin/sh", `app=${sh(app)}; new=${sh(o.newDir ?? "")}; old=${sh(`${app}.old`)}; exe=${sh(o.execPath)}`, wait, "sleep 1", 'rm -rf "$old"',
      'if mv "$app" "$old"; then', '  if ! mv "$new" "$app"; then mv "$old" "$app"; fi', "fi", 'nohup "$exe" >/dev/null 2>&1 &', 'sleep 8; [ -d "$app" ] && rm -rf "$old"', ""]
    : ["#!/bin/sh", wait, `pkexec dpkg -i ${sh(o.file)} || true`, `nohup ${sh(o.execPath)} >/dev/null 2>&1 &`, ""];
  const file = path.join(o.scriptDir, "trocar-versao.sh");
  return { command: "/bin/sh", args: [file], script: { file, text: lines.join("\n") } };
}
