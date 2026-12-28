/**
 * O Comunicador Fiscal que vem no instalador do StarChef Desktop (Windows e Linux): o mesmo `AcbrFiscal[.exe]` do
 * app-fiscal-acbr (o que o desktop dele e o serviço Windows abrem), aberto aqui como processo filho, escondido, só
 * neste computador (127.0.0.1). Ninguém digita porta nem token: o token e a chave do cofre dele são gerados na
 * primeira vez, ficam no `.env` da pasta de dados dele (legível só por este usuário), e o PDV lê de lá.
 *
 * Portado de `desktop/src/main/servidor.js` do app-fiscal-acbr: as mesmas regras de `.env`, de comunicador órfão (o
 * PDV foi fechado à força e ele ficou segurando a porta) e de reabrir quando cai (no máximo 5 vezes por minuto).
 * Porta: 8031 (a 8030 é a do Comunicador instalado à parte, que pode continuar existindo); ocupada, a próxima livre.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";

import type { Connection } from "./communicator.ts";

export const MANAGED_PORT = 8031;
const RESTARTS_PER_MINUTE = 5;
const MAX_LINES = 200;
export const EXE_NAME = process.platform === "win32" ? "AcbrFiscal.exe" : "AcbrFiscal";

/** A versão gravada ao lado do executável (`versao.txt`). */
export function versionAt(exe: string): string | null {
  try { return readFileSync(join(dirname(exe), "versao.txt"), "utf8").trim() || null; } catch { return null; }
}

export type ManagedState = { state: "off" | "starting" | "running" | "error"; message: string; version: string | null; port: number | null };

/** Mesmas regras do `ler_env` do comunicador: o valor vai inteiro, até o "=" do base64. */
export function readEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function writeEnv(file: string, values: Record<string, string>) {
  mkdirSync(dirname(file), { recursive: true });
  const body = "# Gravado pelo StarChef Desktop (Comunicador Fiscal embutido). Mesmo formato do .env do comunicador.\n"
    + Object.entries(values).map(([k, v]) => `${k}=${String(v ?? "").replace(/[\r\n]/g, "")}`).join("\n") + "\n";
  const tmp = `${file}.novo`;
  writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
}

export function portFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.once("listening", () => s.close(() => resolve(true)));
    s.listen(port, host);
  });
}

/**
 * O PID ainda é um processo com este executável? (o PID pode ter sido reaproveitado) No Windows pelo tasklist, sem
 * esperar parado: síncrono, ele segurava o processo principal (a tela e o caixa) de 0,2 s a 0,5 s na abertura.
 */
function sameImage(pid: number, name: string): Promise<boolean> {
  if (process.platform !== "win32") {
    try { return Promise.resolve(name.startsWith(readFileSync(`/proc/${pid}/comm`, "utf8").trim())); } catch { return Promise.resolve(false); }
  }
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 10_000 },
      (e, out) => resolve(!e && out.toLowerCase().includes(`"${name.toLowerCase()}"`)));
  });
}

export type ManagedOptions = {
  /** O AcbrFiscal[.exe]; a pasta dele tem a ACBrLib (lib/) ao lado. */
  exe: string;
  /** ACBR_DATA_DIR: .env, cofre dos emitentes, log. Fora da pasta do programa (a atualização troca a pasta). */
  dataDir: string;
  /** Testes: abre outro programa no lugar do AcbrFiscal (um comunicador falso pelo node). */
  command?: string;
  args?: string[];
  simulator?: boolean;
  onChange?: (s: ManagedState) => void;
  /** Espera pelo /health a cada tentativa (testes encurtam). */
  readyTimeoutMs?: number;
};

export class ManagedCommunicator {
  private child: ChildProcess | null = null;
  /** Abertura em andamento (até o processo existir): uma segunda chamada espera esta, não abre outro. */
  private opening: Promise<{ child: ChildProcess; port: number } | null> | null = null;
  private stopping = false;
  private restarts: number[] = [];
  /** Processo que não respondeu no prazo e está sendo fechado para abrir de novo (a saída dele não é "caiu"). */
  private hung: ChildProcess | null = null;
  private lines: string[] = [];
  private status: ManagedState = { state: "off", message: "", version: null, port: null };
  private readonly o: ManagedOptions;
  constructor(o: ManagedOptions) { this.o = o; }

  get envFile() { return join(this.o.dataDir, ".env"); }
  private get pidFile() { return join(this.o.dataDir, "comunicador.pid"); }
  get installed() { return existsSync(this.o.exe); }
  get state(): ManagedState { return this.status; }
  get log(): string[] { return [...this.lines]; }

  /** A versão do comunicador em uso (o empacotamento e a atualização gravam `versao.txt` ao lado do executável). */
  get version(): string | null { return versionAt(this.o.exe); }

  /** Endereço e token de agora (o token sai do .env dele). null se ainda não subiu. */
  connection(): Connection | null {
    const env = readEnv(this.envFile);
    return env.ACBRLIB_TOKEN && env.ACBR_PORT ? { url: `http://127.0.0.1:${env.ACBR_PORT}`, token: env.ACBRLIB_TOKEN } : null;
  }

  private set(state: ManagedState["state"], message = "") {
    this.status = { state, message, version: this.version, port: Number(readEnv(this.envFile).ACBR_PORT) || null };
    this.o.onChange?.(this.status);
  }

  private record(text: unknown) {
    for (const l of String(text).split(/\r?\n/)) {
      if (!l.trim()) continue;
      this.lines.push(l);
      if (this.lines.length > MAX_LINES) this.lines.shift();
    }
  }

  /** Lê o .env; gera token e chave do cofre na primeira vez. Porta: a gravada, se livre; senão 8031 ou a próxima livre. */
  private async ensureEnv(): Promise<Record<string, string>> {
    const now = readEnv(this.envFile);
    let port = Number(now.ACBR_PORT) || MANAGED_PORT;
    if (!(await portFree(port))) {
      port = 0;
      for (let p = MANAGED_PORT; p < MANAGED_PORT + 50 && !port; p++) if (await portFree(p)) port = p;
      if (!port) throw new Error(`Nenhuma porta livre entre ${MANAGED_PORT} e ${MANAGED_PORT + 49} neste computador.`);
    }
    const values = {
      ...now,
      ACBR_MODO: "local",
      ACBRLIB_TOKEN: now.ACBRLIB_TOKEN || randomBytes(32).toString("base64url"),
      ACBR_CHAVE_COFRE: now.ACBR_CHAVE_COFRE || randomBytes(32).toString("base64"),
      ACBR_ALLOWED_ORIGINS: "",
      ACBR_SIMULADOR: this.o.simulator ? "1" : "0",
      ACBR_PORT: String(port),
      ACBR_HOST: "127.0.0.1", // nunca a rede da loja: a configuração e a emissão são só deste PC
    };
    writeEnv(this.envFile, values);
    return values;
  }

  /** O PDV foi encerrado à força e o comunicador ficou aberto, segurando a porta. */
  private async killOrphan() {
    let pid: number;
    try { pid = Number(readFileSync(this.pidFile, "utf8")); } catch { return; }
    rmSync(this.pidFile, { force: true });
    const name = basename(this.o.exe);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !(await sameImage(pid, name))) return;
    this.record(`--- encerrando o comunicador anterior que ficou aberto (PID ${pid}) ---`);
    try { process.kill(pid); } catch { return; }
    // Espera ele sair sem abrir o tasklist a cada volta (síncrono: segurava a abertura do PDV até 5 s). O PID já foi
    // conferido acima; em 5 s o sistema não o dá a outro programa.
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 250));
  }

  async start(): Promise<void> {
    if (this.child) return;
    const mine = !this.opening;
    this.opening ??= this.open().finally(() => { this.opening = null; });
    const r = await this.opening;
    if (r && mine) await this.waitReady(r.child, r.port, true);
  }

  /** Linux: o executável que veio num zip pode chegar sem a permissão de executar (no .deb ela vem). */
  private executable() {
    if (process.platform === "win32" || this.o.command) return;
    try { accessSync(this.o.exe, constants.X_OK); } catch { chmodSync(this.o.exe, statSync(this.o.exe).mode | 0o755); }
  }

  private async open(): Promise<{ child: ChildProcess; port: number } | null> {
    if (this.child) return null;
    if (!this.installed) {
      this.set("error", `O Comunicador Fiscal não veio nesta instalação (${this.o.exe}). Reinstale o StarChef Desktop.`);
      return null;
    }
    this.stopping = false;
    this.set("starting");
    let env: Record<string, string>;
    try {
      mkdirSync(this.o.dataDir, { recursive: true });
      this.executable();
      await this.killOrphan();
      env = await this.ensureEnv();
    } catch (e) {
      this.set("error", e instanceof Error ? e.message : "Não deu para preparar o comunicador.");
      return null;
    }
    if (this.stopping) { this.set("off"); return null; } // fecharam o PDV enquanto ele preparava
    // Nada de ACBR_* herdado do sistema: vale só o .env da pasta dele.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^ACBR/i.test(k)));
    const child = spawn(this.o.command ?? this.o.exe, this.o.args ?? [], {
      env: { ...inherited, ACBR_DATA_DIR: this.o.dataDir, PYTHONIOENCODING: "utf-8" },
      cwd: dirname(this.o.exe), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    if (child.pid) writeFileSync(this.pidFile, String(child.pid));
    child.stdout?.on("data", (d) => this.record(d));
    child.stderr?.on("data", (d) => this.record(d));
    child.on("error", (e) => {
      this.record(`erro ao abrir: ${e.message}`);
      // Nem chegou a abrir (antivírus, sem permissão): não vem "exit", e o processo fantasma travava até o Reparar.
      if (child.pid !== undefined || this.child !== child) return;
      this.child = null;
      this.set("error", `O Comunicador Fiscal não abriu: ${e.message}`);
    });
    child.on("exit", (code) => this.exited(child, code));
    return { child, port: Number(env.ACBR_PORT) };
  }

  /**
   * `retry`: sem resposta no prazo, fecha esse processo e abre outro uma vez antes de dar erro. Já aconteceu de o
   * comunicador escrever a primeira linha e travar sem abrir a porta (o normal é responder em ~1 s); reabrir resolve, e
   * no PC lento a segunda abertura já encontra as bibliotecas no cache do disco.
   */
  private async waitReady(child: ChildProcess, port: number, retry = false) {
    const limit = this.o.readyTimeoutMs ?? 30_000, until = Date.now() + limit;
    while (this.child === child && Date.now() < until) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
        if (r.status > 0) { if (this.child === child) this.set("running"); return; }
      } catch { /* ainda subindo */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (this.child !== child) return;
    const secs = Math.round(limit / 1000);
    if (!retry || this.stopping) return this.set("error", `O comunicador abriu, mas não respondeu em ${secs} s.`);
    this.record(`--- sem resposta em ${secs} s: fechando e abrindo de novo ---`);
    this.set("starting", "O comunicador demorou para responder; abrindo de novo…");
    this.hung = child;
    await new Promise<void>((done) => {
      const t = setTimeout(() => { child.kill("SIGKILL"); done(); }, 5000);
      child.once("exit", () => { clearTimeout(t); done(); });
      child.kill();
    });
    if (this.child === child) { this.child = null; rmSync(this.pidFile, { force: true }); }
    this.hung = null;
    if (this.stopping) return this.set("off");
    const again = await (this.opening ??= this.open().finally(() => { this.opening = null; }));
    if (again) await this.waitReady(again.child, again.port, false);
  }

  private exited(child: ChildProcess, code: number | null) {
    if (this.child !== child || this.hung === child) return; // o travado é fechado e reaberto por `waitReady`
    this.child = null;
    rmSync(this.pidFile, { force: true });
    this.record(`--- comunicador encerrou (código ${code}) ---`);
    if (this.stopping) return this.set("off");
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 60_000);
    if (this.restarts.length >= RESTARTS_PER_MINUTE) {
      return this.set("error", `O comunicador caiu ${RESTARTS_PER_MINUTE} vezes em 1 minuto. Último registro: ${this.lines.slice(-3).join(" | ")}`);
    }
    this.restarts.push(now);
    this.set("starting", "O comunicador caiu; reabrindo…");
    setTimeout(() => { if (!this.child && !this.stopping) void this.start(); }, 2000).unref();
  }

  /** Fecha o comunicador (ao sair do PDV). Espera até 5 s. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.opening?.catch(() => null); // abrindo agora: espera o processo existir para fechá-lo
    const child = this.child;
    if (!child) { this.set("off"); return; }
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL"); // Linux: não saiu com o pedido educado
        if (this.child === child) this.child = null; // senão a próxima abertura não faria nada
        resolve();
      }, 5000);
      child.once("exit", () => { clearTimeout(t); resolve(); });
      child.kill();
    });
  }

  /** Respondeu à conferência: demorou mais de 30 s para subir (PC lento), mas está no ar. */
  answered() { if (this.child && this.status.state === "error") this.set("running"); }

  /** O executável que abre daqui em diante (comunicador atualizado sozinho, ou a volta ao anterior). Feche antes. */
  useExe(exe: string) { this.o.exe = exe; }
  get exe() { return this.o.exe; }

  /** "Reparar": fecha, zera o limite de quedas e abre de novo. */
  async restart() {
    await this.stop();
    this.restarts = [];
    await this.start();
  }
}

/** Onde o comunicador embutido fica: ao lado do app instalado; no desenvolvimento, em resources/comunicador/<sistema>. */
export function managedExe(o: { packaged: boolean; resourcesPath: string; appPath: string; override?: string }): string {
  if (o.override) return o.override;
  if (o.packaged) return join(o.resourcesPath, "comunicador", EXE_NAME);
  return join(o.appPath, "resources", "comunicador", process.platform === "win32" ? "win" : "linux", EXE_NAME);
}
