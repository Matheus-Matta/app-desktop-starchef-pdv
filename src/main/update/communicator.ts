/**
 * O Comunicador Fiscal embutido se atualiza sozinho, sem esperar uma versão nova do PDV (doc 10, seção 6.3).
 *
 *   Descobrir  o Release ESTÁVEL mais novo do app-fiscal-acbr (rascunho e pré-lançamento ficam de fora), só da mesma
 *              versão principal do que veio no instalador (1.x): mudança de API ou de cofre vem numa versão do PDV.
 *              Nunca volta para trás; versão que falhou aqui não é tentada de novo.
 *   Conferir   a lista de somas (SHA256SUMS.txt) assinada com a chave do projeto (Ed25519, `RELEASE_KEY`): a soma baixada
 *              junto do pacote, sozinha, não prova nada. Sem assinatura válida, não atualiza. Depois, o SHA-256 do pacote.
 *   Preparar   extrai numa pasta nova dentro da pasta do app (`comunicador-bin/<versão>`); a em uso não é tocada.
 *   Trocar     quem chama (`apply`) espera a nota que está indo à SEFAZ, fecha o comunicador, abre o novo e confere que
 *              subiu e responde na versão certa; senão volta ao anterior. Só então `atual.json` aponta a nova pasta.
 *
 * O cofre dos emitentes, o token e a porta ficam na pasta de dados do comunicador: a troca não pede nada a ninguém.
 * Uma versão do PDV que traga comunicador mais novo vale sobre a baixada (`effective`).
 */
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

export const REPO = "Matheus-Matta/app-fiscal-acbr";
/** Chave pública que assina os Releases do comunicador (a privada é o segredo ASSINATURA_RELEASE do repositório). */
export const RELEASE_KEY = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAzMcWQm+kIHr3yx8st1T23bIqNykGxpZ7PSLWTwgtnJ0=\n-----END PUBLIC KEY-----\n";
const ASSET = { win32: "windows-x64.zip", linux: "linux-x64.tar.gz" } as Partial<Record<NodeJS.Platform, string>>;
export const EXE = process.platform === "win32" ? "AcbrFiscal.exe" : "AcbrFiscal";
/** Ao abrir o app (depois de ele assentar) e a cada 6 h, com uma variação para os caixas não baixarem todos juntos. */
const FIRST_MS = 3 * 60_000, EVERY_MS = 6 * 3_600_000, JITTER_MS = 30 * 60_000;

import type { CommunicatorUpdateState } from "../../shared/ipc.ts";

export type CommunicatorUpdate = CommunicatorUpdateState;

const parts = (v: string) => v.replace(/^v/, "").split(".").map((x) => Number.parseInt(x, 10));
/** a > b, por X.Y.Z. Texto que não é versão nunca é "mais novo". */
export function newer(a: string | null, b: string | null): boolean {
  if (!a || !/^v?\d+\.\d+\.\d+$/.test(a)) return false;
  if (!b || !/^v?\d+\.\d+\.\d+$/.test(b)) return true;
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}
export const major = (v: string) => parts(v)[0];

/** A soma de `name` na lista do Release (formato do sha256sum). */
export function sumFor(text: string, name: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const [hash, file] = line.trim().split(/\s+\*?/);
    if (file === name && /^[0-9a-f]{64}$/i.test(hash ?? "")) return hash!.toLowerCase();
  }
  return null;
}

/** A lista de somas foi assinada pela chave do projeto? (assinatura Ed25519 em base64, sobre os bytes exatos) */
export function signedBy(sums: Buffer, signature: string, key = RELEASE_KEY): boolean {
  try { return verify(null, sums, createPublicKey(key), Buffer.from(signature.trim(), "base64")); } catch { return false; }
}

type Current = { version: string; dir: string; failed?: string[] };
type Release = { tag_name: string; draft?: boolean; prerelease?: boolean; assets: { name: string; browser_download_url: string }[] };

export type UpdaterDeps = {
  /** Pasta das versões baixadas (userData/comunicador-bin). */
  dir: string;
  /** O que veio no instalador. */
  bundled: { exe: string; version: string | null };
  /** Só atualiza com o comunicador embutido em uso (o instalado à parte se atualiza por conta própria). */
  enabled: () => boolean;
  /** Espera a fila fiscal, troca para `exe`, confere a versão; false = voltou ao anterior. */
  apply: (exe: string, version: string) => Promise<boolean>;
  extract: (file: string, into: string) => void | Promise<void>;
  onChange?: (s: CommunicatorUpdate) => void;
  fetch?: typeof fetch;
  /** Testes: outra chave pública no lugar da do projeto. */
  key?: string;
  platform?: NodeJS.Platform;
  now?: () => Date;
};

export class CommunicatorUpdater {
  private status: CommunicatorUpdate = { state: "idle", message: "", version: null, available: null, checkedAt: null };
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly d: UpdaterDeps;
  constructor(d: UpdaterDeps) {
    this.d = d;
    this.status.version = this.effective().version;
  }

  get state(): CommunicatorUpdate { return this.status; }
  private get file() { return join(this.d.dir, "atual.json"); }

  private current(): Current | null {
    try {
      const c = JSON.parse(readFileSync(this.file, "utf8")) as Current;
      return typeof c.version === "string" && typeof c.dir === "string" ? c : null;
    } catch { return null; }
  }

  /** O comunicador a usar: o baixado, se for mais novo que o do instalador e estiver inteiro; senão o do instalador. */
  effective(): { exe: string; version: string | null } {
    const c = this.current(), exe = c ? join(this.d.dir, c.dir, EXE) : "";
    if (c && newer(c.version, this.d.bundled.version) && existsSync(exe)) return { exe, version: c.version };
    return this.d.bundled;
  }

  private set(next: Partial<CommunicatorUpdate>) {
    this.status = { ...this.status, ...next };
    this.d.onChange?.(this.status);
  }

  /** Busca ao abrir e a cada 6 h. */
  schedule() {
    const plan = (ms: number) => {
      this.timer = setTimeout(() => { void this.check().finally(() => plan(EVERY_MS + Math.random() * JITTER_MS)); }, ms);
      this.timer.unref();
    };
    plan(FIRST_MS + Math.random() * JITTER_MS);
  }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  /** Uma busca (e a troca, havendo versão nova). Uma de cada vez: a segunda chamada espera a primeira. */
  check(): Promise<void> {
    this.running ??= this.run().catch((e: unknown) => this.set({ state: "error", message: e instanceof Error ? e.message : "Falha ao atualizar o comunicador." }))
      .finally(() => { this.running = null; });
    return this.running;
  }

  private async get(url: string, as: "json" | "text" | "bin") {
    const r = await (this.d.fetch ?? fetch)(url, { headers: { "User-Agent": "starchef-desktop", Accept: as === "json" ? "application/vnd.github+json" : "application/octet-stream" }, redirect: "follow", signal: AbortSignal.timeout(as === "bin" ? 600_000 : 30_000) });
    if (!r.ok) throw new Error(`${url.replace(/^https:\/\/[^/]+/, "")} respondeu ${r.status}`);
    return as === "json" ? r.json() : as === "text" ? r.text() : Buffer.from(await r.arrayBuffer());
  }

  private async run() {
    const now = () => (this.d.now?.() ?? new Date()).toISOString();
    const asset = ASSET[this.d.platform ?? process.platform];
    if (!this.d.enabled() || !asset || !this.d.bundled.version || !/^\d+\.\d+\.\d+$/.test(this.d.bundled.version)) {
      return this.set({ state: "off", message: !asset ? "Sem comunicador para este sistema." : !this.d.bundled.version || this.d.bundled.version === "local" ? "Comunicador de teste (cópia local): não se atualiza." : "Este PC usa outro comunicador, que se atualiza por conta própria." });
    }
    const using = this.effective();
    this.set({ state: "checking", message: "", version: using.version });
    // "latest" do GitHub: o Release estável mais novo (nunca rascunho nem pré-lançamento)
    const rel = (await this.get(`https://api.github.com/repos/${REPO}/releases/latest`, "json")) as Release;
    const version = rel.tag_name.replace(/^v/, "");
    const failed = this.current()?.failed ?? [];
    if (rel.draft || rel.prerelease || !newer(version, using.version)) return this.set({ state: "current", available: null, checkedAt: now(), message: "" });
    if (major(version) !== major(this.d.bundled.version)) {
      return this.set({ state: "current", available: version, checkedAt: now(), message: `A versão ${version} do comunicador muda a versão principal: chega numa atualização do StarChef Desktop.` });
    }
    if (failed.includes(version)) return this.set({ state: "error", available: version, checkedAt: now(), message: `A versão ${version} do comunicador não subiu neste PC; continua a ${using.version}.` });

    const name = `AcbrFiscal-${version}-${asset}`;
    const pkg = rel.assets.find((a) => a.name === name), sums = rel.assets.find((a) => a.name === "SHA256SUMS.txt"), sig = rel.assets.find((a) => a.name === "SHA256SUMS.txt.sig");
    if (!pkg || !sums) return this.set({ state: "current", available: version, checkedAt: now(), message: `O Release ${version} não tem o comunicador deste sistema.` });
    if (!sig) return this.set({ state: "error", available: version, checkedAt: now(), message: `O Release ${version} do comunicador não está assinado: não instalado.` });
    const list = (await this.get(sums.browser_download_url, "bin")) as Buffer;
    if (!signedBy(list, (await this.get(sig.browser_download_url, "text")) as string, this.d.key)) {
      return this.set({ state: "error", available: version, checkedAt: now(), message: `A assinatura do Release ${version} do comunicador não confere: não instalado.` });
    }
    const expected = sumFor(list.toString("utf8"), name);
    if (!expected) return this.set({ state: "error", available: version, checkedAt: now(), message: `A lista assinada do Release ${version} não traz ${name}.` });

    this.set({ state: "downloading", available: version, message: `Baixando o comunicador ${version}…` });
    const bytes = (await this.get(pkg.browser_download_url, "bin")) as Buffer;
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error(`O pacote do comunicador ${version} chegou diferente do publicado (SHA-256).`);
    mkdirSync(this.d.dir, { recursive: true });
    const work = join(this.d.dir, `.novo-${version}`), into = join(this.d.dir, version);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    try {
      const archive = join(work, name);
      writeFileSync(archive, bytes);
      await this.d.extract(archive, join(work, "x"));
      const folder = join(work, "x", "AcbrFiscal");
      if (!existsSync(join(folder, EXE))) throw new Error(`O pacote do comunicador ${version} não tem ${EXE}.`);
      writeFileSync(join(folder, "versao.txt"), `${version}\n`);
      rmSync(into, { recursive: true, force: true });
      renameSync(folder, into);
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    this.set({ state: "installing", message: `Trocando para o comunicador ${version}…` });
    const ok = await this.d.apply(join(into, EXE), version);
    const before = this.current();
    if (!ok) {
      writeFileSync(this.file, JSON.stringify({ ...(before ?? { version: this.d.bundled.version, dir: "" }), failed: [...failed, version] }));
      rmSync(into, { recursive: true, force: true });
      return this.set({ state: "error", checkedAt: now(), message: `O comunicador ${version} não subiu: voltou para a ${using.version}.` });
    }
    writeFileSync(`${this.file}.novo`, JSON.stringify({ version, dir: version, failed }));
    renameSync(`${this.file}.novo`, this.file);
    // Fica a em uso e a anterior (caminho de volta); o resto sai.
    for (const f of readdirSync(this.d.dir)) {
      if (f !== version && f !== before?.dir && f !== "atual.json" && /^\d+\.\d+\.\d+$/.test(f)) await rm(join(this.d.dir, f), { recursive: true, force: true });
    }
    this.set({ state: "updated", version, available: null, checkedAt: now(), message: `Comunicador atualizado para a ${version}.` });
  }
}

/**
 * Descompacta o pacote do Release: zip no Windows (o tar do sistema, que recusa caminho com ".."), tar.gz no Linux.
 * Sem travar o processo principal: a atualização roda com o caixa vendendo, e descompactar ~55 MB leva segundos num PC
 * de caixa (com `spawnSync`, lançar item, pagar e emitir ficavam parados esse tempo todo).
 */
export function extractArchive(file: string, into: string): Promise<void> {
  mkdirSync(into, { recursive: true });
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  return new Promise((resolve, reject) => {
    let err = "";
    const fail = (why: string) => reject(new Error(`Não deu para descompactar o comunicador (${why.trim().slice(0, 200)}).`));
    const p = spawn(tar, [process.platform === "win32" ? "-xf" : "-xzf", file, "-C", into], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    p.stderr?.on("data", (d: Buffer) => { if (err.length < 2000) err += d.toString("utf8"); });
    p.once("error", (e) => fail(e.message));
    p.once("close", (code) => (code === 0 ? resolve() : fail(err || String(code))));
  });
}
