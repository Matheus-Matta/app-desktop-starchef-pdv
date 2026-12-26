/**
 * Atualização do app instalado no Windows (instalador NSIS), pelo electron-updater, o atualizador do electron-builder.
 * Ele lê o latest.yml da última release, baixa o instalador conferindo o SHA-512 e o roda em silêncio. O próprio
 * instalador espera o app fechar, instala na mesma pasta (a do registro) e abre o app de novo (--force-run).
 * Nenhum roteiro nosso no meio: o PowerShell escondido era o que antivírus e políticas do Windows barravam, e o app
 * fechava sem ninguém para reabrir.
 * Instala só ao abrir (tela de atualização) ou pelo botão, nunca ao fechar: no desligamento do Windows o instalador
 * pode ser morto no meio e o caixa amanhece sem app. Sem Electron aqui: testável.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { copyFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { UpdateState } from "../../shared/ipc.ts";
import { LOG } from "./apply.ts";
import { hashOf, newer } from "./service.ts";

export type Token = { cancel(): void; readonly cancelled: boolean };
/** O pedaço do NsisUpdater que usamos (os testes passam um de mentira). */
export type Updater = {
  autoDownload: boolean; autoInstallOnAppQuit: boolean; disableDifferentialDownload: boolean; allowDowngrade: boolean;
  logger: { info(m?: unknown): void; warn(m?: unknown): void; error(m?: unknown): void } | null;
  checkForUpdates(): Promise<{ updateInfo: { version: string }; isUpdateAvailable?: boolean } | null>;
  downloadUpdate(token?: never): Promise<string[]>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: "download-progress", listener: (p: { percent: number }) => void): unknown;
  on(event: "error", listener: (e: unknown) => void): unknown;
};
type Deps = { updater: Updater; token: () => Token; version: string; dir: string; blocked: () => string; onChange?: () => void; timeout?: number };

/** O instalador da versão em uso fica guardado com este nome: é o caminho de volta (guard.ts). */
export const setupPath = (dir: string, version: string) => join(dir, `StarChef-Desktop-Setup-${version}.exe`);

/** Mensagem para o operador; o texto técnico fica no registro. */
export function friendly(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/\b404\b/.test(m)) return "Nenhuma versão publicada ainda.";
  if (/sha512|checksum/i.test(m)) return "A atualização baixada não confere. Ela será baixada de novo.";
  if (/ENOSPC/.test(m)) return "Sem espaço no disco para baixar a atualização.";
  if (/net::|ENOTFOUND|ECONNRE|ETIMEDOUT|EAI_AGAIN|socket|não respondeu/i.test(m)) return "Sem conexão com o servidor de atualização.";
  return "Falha ao buscar atualização.";
}

export class NsisUpdate {
  state: UpdateState;
  private ready: { file: string; version: string } | null = null;
  private running = false;
  private token: Token | null = null;
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
    this.state = { status: "idle", version: null, message: "", installed: d.version, kind: "win-setup", progress: null, blocking: false };
    const u = d.updater, log = (level: string) => (m?: unknown) => this.log(`${level}${String(m ?? "").split("\n")[0]!.slice(0, 300)}`);
    u.autoDownload = false; // baixa quem mandamos, com a porcentagem na tela
    u.autoInstallOnAppQuit = false; // ver o cabeçalho: nunca no desligamento
    u.disableDifferentialDownload = true; // o app.asar comprimido quase não aproveita blocos: baixa o instalador inteiro
    u.allowDowngrade = false; // versão antiga republicada nunca rebaixa
    u.logger = { info: log(""), warn: log("aviso: "), error: log("ERRO: ") };
    u.on("download-progress", (p) => {
      const pct = Math.min(99, Math.floor(p.percent));
      if (this.state.status === "downloading" && pct !== this.state.progress) this.set({ progress: pct });
    });
    // sem ouvinte, um erro do atualizador derrubaria o processo principal; o motivo já vai para o registro pelo logger
    u.on("error", () => undefined);
  }
  private set(patch: Partial<UpdateState>) { this.state = { ...this.state, ...patch }; this.d.onChange?.(); }
  /** Mesmo registro da troca antiga: a última linha "ERRO" diz por que não atualizou (guard.ts). */
  private log(line: string) {
    try {
      mkdirSync(this.d.dir, { recursive: true });
      const d = new Date(), two = (n: number) => String(n).padStart(2, "0");
      appendFileSync(join(this.d.dir, LOG), `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${line}\n`);
    } catch { /* sem registro, segue */ }
  }

  /** Consulta e, havendo versão nova, baixa. `blocking`: a tela de atualização cobre o sistema enquanto baixa. */
  async check(o: { blocking?: boolean } = {}): Promise<void> {
    if (this.running) return;
    this.running = true;
    const token = (this.token = this.d.token());
    this.set({ status: "checking", message: "", progress: null, blocking: false });
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("O servidor de atualização não respondeu.")), this.d.timeout ?? 30_000); });
      const r = await Promise.race([this.d.updater.checkForUpdates(), late]);
      clearTimeout(timer);
      const version = r?.updateInfo.version ?? "";
      if (!r || r.isUpdateAvailable === false || !newer(version, this.d.version)) return this.set({ status: "current", version: null, message: "" });
      if (version === this.d.blocked()) return this.set({ status: "current", version: null, message: `A versão ${version} não abriu aqui e foi desfeita.` });
      if (token.cancelled) throw new Error("pulada");
      if (this.ready?.version !== version) this.ready = null; // o atualizador apaga o instalador anterior ao baixar outro
      this.set({ status: "downloading", version, progress: 0, blocking: !!o.blocking });
      const [file] = await this.d.updater.downloadUpdate(token as never);
      if (!file) throw new Error("O instalador baixado não foi encontrado.");
      this.ready = { file, version };
      this.set({ status: "ready", version, progress: 100 });
    } catch (e) {
      clearTimeout(timer);
      if (token.cancelled && !this.ready) this.set({ status: "idle", version: null, progress: null, blocking: false, message: "Atualização pulada. Para buscar de novo: F8 › Atualização." });
      else {
        if (!token.cancelled) this.log(`falha ao buscar ou baixar: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
        // a versão já baixada continua pronta: só a busca de agora falhou
        this.set(this.ready ? { status: "ready", version: this.ready.version, progress: 100, blocking: false, message: "" } : { status: "error", version: null, progress: null, blocking: false, message: friendly(e) });
      }
    } finally {
      this.running = false;
      this.token = null;
    }
  }

  /** "Pular atualização": para o que estiver baixando e libera a tela. */
  skip() {
    if (this.token) this.token.cancel();
    else if (this.state.blocking) this.set({ blocking: false, message: "Atualização pulada. Para instalar: F8 › Atualização." });
  }

  /** Instalador guardado da versão em uso, se ela veio por atualização: o caminho de volta se a próxima não abrir. */
  async current(): Promise<{ file: string; sha256: string } | null> {
    const file = setupPath(this.d.dir, this.d.version), sha256 = (await readFile(`${file}.sha256`, "utf8").catch(() => "")).trim();
    return /^[0-9a-f]{64}$/.test(sha256) && (await hashOf(file)) === sha256 ? { file, sha256 } : null;
  }

  /**
   * Guarda o instalador da versão nova (vira o caminho de volta quando ela for a "anterior") e apaga os outros, menos o
   * da versão em uso (o caminho de volta desta troca). Devolve a versão que vai ser instalada.
   */
  async prepare(): Promise<string> {
    if (!this.ready || this.state.status !== "ready") throw new Error("Nenhuma atualização pronta.");
    const { file, version } = this.ready, keep = setupPath(this.d.dir, version), mine = setupPath(this.d.dir, this.d.version);
    for (const f of await readdir(this.d.dir).catch(() => [] as string[])) {
      const p = join(this.d.dir, f);
      if (/\.(exe|sha256)$/.test(f) && ![keep, mine].some((k) => p === k || p === `${k}.sha256`)) await rm(p, { force: true });
    }
    await copyFile(file, keep);
    await writeFile(`${keep}.sha256`, await hashOf(keep));
    this.log(`troca para ${version} (win-setup) pelo instalador, em silêncio`);
    return version;
  }

  /** A instalação começou: a tela de atualização fica até o app fechar. */
  installing() { this.set({ status: "installing", blocking: true, message: "" }); }
  /** Entrega a troca ao instalador: ele espera o app fechar, instala e abre o app de novo. */
  install() { this.d.updater.quitAndInstall(true, true); }
  /** A instalação não pôde começar: devolve o sistema. */
  failed(message: string) { this.set({ status: this.ready ? "ready" : "error", blocking: false, message }); }
}
