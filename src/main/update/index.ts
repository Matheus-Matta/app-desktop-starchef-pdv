/**
 * Liga a atualização ao app (ver docs/05-atualizacao.md).
 * Ao abrir: busca sozinho; havendo versão nova, a tela de atualização cobre o sistema com a porcentagem, e o operador
 * pode pular. Baixou: instala e reabre. F8 › Atualização tem o botão "Buscar atualização".
 * Windows com instalador: electron-updater (nsis.ts). Portátil e Linux: o latest.json e o roteiro de troca (apply.ts).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { app, type BrowserWindow } from "electron";
import { CancellationToken, NsisUpdater } from "electron-updater";

import type { SessionService } from "../backend/session.ts";
import { type Register, resultAsync } from "../ipc.ts";
import { DomainError } from "../services/common.ts";
import { detectKind, LOCK, plan, STATUS } from "./apply.ts";
import { UpdateGuard } from "./guard.ts";
import { NsisUpdate, type Updater } from "./nsis.ts";
import { UpdateService } from "./service.ts";
import { extract } from "./unzip.ts";

/** Arquivos da última release do repositório do desktop (gerados pelo workflow Build). */
const RELEASE = "https://github.com/Matheus-Matta/app-desktop-starchef-pdv/releases/latest/download";
/** Manifesto do portátil e do Linux. O instalador do Windows lê o latest.yml (o mesmo endereço está em electron-builder.yml). */
const FEED = `${RELEASE}/latest.json`;
/**
 * Chave pública Ed25519 (SPKI em base64) do latest.json: manifesto sem a assinatura dela é recusado (portátil e Linux).
 * A privada é o segredo UPDATE_PRIVATE_KEY do workflow; trocar esta chave impede os terminais já instalados de atualizar.
 * scripts/manifesto.mjs lê esta linha e não gera manifesto sem assinatura que ela confira.
 */
const PUBLIC_KEY = "MCowBQYDK2VwAyEAoMOAUJZYRAuxfRZRgghhxBkBpMCW12YPTGo5RXiXIyU=";

const why = (e: string) => (e ? `: ${e}` : "");

/** Dá para gravar na pasta? (o app instalado "para todos" fica em Arquivos de Programas, só do administrador) */
function writable(folder: string): boolean {
  const probe = join(folder, `.starchef-gravavel-${process.pid}`);
  try { writeFileSync(probe, ""); rmSync(probe, { force: true }); return true; } catch { return false; }
}

export function startUpdate(handle: Register, session: SessionService, window: () => BrowserWindow | null) {
  const dir = join(app.getPath("userData"), "updates"), guard = new UpdateGuard(dir);
  const kind = app.isPackaged ? detectKind(process.platform, process.execPath, existsSync) : null;
  // Sobras da troca antiga do portátil (renomeava pastas): "<pasta>.new" e "<pasta>.old" ao lado do app.
  if (kind === "win-zip") for (const s of [".new", ".old"]) rmSync(`${dirname(process.execPath)}${s}`, { recursive: true, force: true });
  const onChange = () => { const w = window(); if (w && !w.isDestroyed()) w.webContents.send("update:change"); };
  const nsis = kind === "win-setup"
    ? new NsisUpdate({ updater: new NsisUpdater({ provider: "generic", url: RELEASE }) as unknown as Updater, token: () => new CancellationToken(), version: app.getVersion(), dir, blocked: () => guard.blocked(), onChange })
    : null;
  // Sobras do roteiro antigo do instalador (a troca agora é do próprio instalador).
  if (nsis) for (const f of ["trocar-versao.ps1", "atualizando.ps1", LOCK, STATUS]) rmSync(join(dir, f), { force: true });
  const service = nsis ?? new UpdateService({ blocked: () => guard.blocked(), feed: FEED, publicKey: PUBLIC_KEY, version: app.getVersion(), dir, kind, onChange });
  const manifest = nsis ? null : (service as UpdateService);
  const busy = (): string | null => {
    if (!session.info()) return null;
    const h = session.handle(), has = (sql: string) => h.raw.prepare(sql).get() !== undefined;
    if (has("SELECT 1 FROM sale_drafts WHERE kind='current'")) return "Termine ou suspenda a venda em andamento.";
    if (has("SELECT 1 FROM fiscal_documents WHERE status='sending' OR cancel_state='uncertain'")) return "Uma nota fiscal está sendo enviada. Aguarde.";
    if (has("SELECT 1 FROM tef_transactions WHERE status IN ('started','approved','undoing')")) return "Há uma cobrança TEF em andamento.";
    if (has("SELECT 1 FROM kitchen_jobs WHERE status='printing'")) return "Um cupom está sendo impresso. Aguarde.";
    return null;
  };

  /** Instalador do Windows: guarda o caminho de volta e entrega a troca ao instalador, que fecha e reabre o app. */
  const installSetup = async (u: NsisUpdate) => {
    try {
      guard.begin(app.getVersion(), await u.prepare(), await u.current());
    } catch (e) {
      const message = e instanceof Error ? e.message : "Falha na atualização.";
      u.failed(message);
      throw new DomainError(message);
    }
    u.installing();
    setTimeout(() => u.install(), 1500); // a tela mostra "Instalando…" antes de fechar
  };

  /** Troca a versão: prepara o que precisa, entrega a um processo à parte e fecha o app. */
  const install = async () => {
    const why = busy();
    if (why) throw new DomainError(why);
    if (nsis) return installSetup(nsis);
    const service = manifest!;
    const ready = await service.installer().catch((e: unknown) => { throw new DomainError(e instanceof Error ? e.message : "Falha na atualização."); });
    service.installing();
    try {
      let newDir: string | undefined;
      if (ready.kind === "win-zip" || ready.kind === "linux-zip") {
        // Portátil do Windows: a versão nova é extraída aqui dentro e copiada por cima da pasta do app (nada ao lado dela).
        newDir = ready.kind === "win-zip" ? join(dir, "nova-versao") : `${dirname(process.execPath)}.new`;
        // sem isso o Electron trataria o app.asar do pacote como pasta
        process.noAsar = true;
        try {
          rmSync(newDir, { recursive: true, force: true });
          extract(readFileSync(ready.file), newDir);
        } catch (e) {
          rmSync(newDir, { recursive: true, force: true });
          throw new DomainError(/EACCES|EPERM/.test(String(e)) ? `Sem permissão para atualizar a pasta ${dirname(process.execPath)}. Use o instalador ou mova o app para uma pasta sua.` : e instanceof Error ? e.message : "Falha ao preparar a atualização.");
        } finally {
          process.noAsar = false;
        }
        if (!existsSync(join(newDir, basename(process.execPath)))) throw new DomainError("O pacote da atualização não tem o executável do app.");
      }
      // Portátil sem permissão na própria pasta: a cópia falharia com o app já fechado. Recusa aqui, com ele aberto.
      if (ready.kind !== "linux-deb" && !writable(dirname(process.execPath))) throw new DomainError(`Sem permissão para atualizar a pasta ${dirname(process.execPath)}. Use o instalador ou mova o app para uma pasta sua.`);
      const p = plan(ready.kind, { pid: process.pid, execPath: process.execPath, file: ready.file, newDir, scriptDir: dir, version: ready.version });
      mkdirSync(dir, { recursive: true });
      for (const f of [...(p.extra ?? []), ...(p.script ? [p.script] : [])]) {
        writeFileSync(f.file, f.text, { mode: 0o700 });
        if (readFileSync(f.file, "utf8") !== f.text) throw new DomainError("Não deu para preparar a troca de versão.");
      }
      guard.begin(app.getVersion(), ready.version, null);
      // Caminho completo: com o PATH do Windows estragado, "powershell.exe" não era achado e o app fechava sem troca.
      const command = p.command === "powershell.exe" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : p.command;
      // Fora da pasta do app: a pasta atual de um processo não pode ser trocada no Windows.
      const child = spawn(command, p.args, { detached: true, stdio: "ignore", windowsHide: true, cwd: dir });
      // Só fecha com o roteiro de pé: se ele nem abriu (antivírus, política), o app fica aberto e diz o motivo.
      await new Promise<void>((ok, fail) => { child.once("spawn", ok); child.once("error", fail); }).catch((e: unknown) => {
        guard.confirm();
        throw new DomainError(`O Windows não deixou começar a troca de versão (${e instanceof Error ? e.message : "erro"}). Verifique o antivírus.`);
      });
      child.unref();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Falha na atualização.";
      service.failed(message);
      throw e instanceof DomainError ? e : new DomainError(message);
    }
    setTimeout(() => app.quit(), 600); // a tela mostra "Instalando…" antes de fechar
  };

  handle("update:state", () => service.state);
  handle("update:install", () => resultAsync(async () => { await install(); return null; }));
  handle("update:skip", () => resultAsync(async () => { service.skip(); return null; }));
  /** Botão: busca, baixa com porcentagem e instala ao terminar (se nada estiver em andamento). */
  handle("update:check", () => resultAsync(async () => {
    if (service.state.status === "off") throw new DomainError(kind ? "Atualização desligada." : "A atualização só funciona no app instalado (não no modo de desenvolvimento).");
    await service.check();
    const s = service.state;
    if (s.status === "error") throw new DomainError(s.message);
    if (s.status === "ready") await install();
    return null;
  }));

  // Ao abrir: busca já, com a tela de atualização; baixou sem nada em andamento, instala.
  void service.check({ blocking: true }).then(async () => {
    if (service.state.status !== "ready" || !service.state.blocking) return;
    // A troca para esta versão já falhou aqui: instalar de novo ao abrir era o "abre e fecha". Fica no botão.
    if (guard.swapFailed() === service.state.version) return service.failed(`A troca para a versão ${service.state.version} não terminou${why(guard.lastError())}. Feche outras janelas do PDV e clique em Atualizar.`);
    await install().catch((e: unknown) => service.failed(e instanceof Error ? e.message : "Falha na atualização."));
  });
  // Depois, a cada 6 h, só baixa: instala quem clicar.
  setInterval(() => { if (service.state.status !== "downloading" && service.state.status !== "installing") void service.check(); }, 6 * 3_600_000).unref();
  return guard;
}
