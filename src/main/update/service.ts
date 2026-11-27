/**
 * Atualização do aplicativo, como no PDV do StarChef: o manifesto `latest.json` da última release no GitHub diz a
 * versão e, para cada jeito de instalar, o arquivo com SHA-256 e tamanho. A confiança vem do https do GitHub e do hash;
 * com `PUBLIC_KEY` preenchida, o manifesto também precisa da assinatura Ed25519 (ver docs/05-atualizacao.md).
 * Bancos e filas ficam na pasta de dados do usuário e não são tocados.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { UpdateKind, UpdateState } from "../../shared/ipc.ts";

export type Artifact = { name: string; url: string; sha256: string; size: number };
export type Manifest = { version: string; files: Partial<Record<UpdateKind, Artifact>> };

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
const MAX = 400 * 1024 * 1024;
export const KINDS: readonly UpdateKind[] = ["win-setup", "win-zip", "linux-zip", "linux-deb"];

export function newer(a: string, b: string): boolean {
  const x = VERSION.exec(a), y = VERSION.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

function artifact(v: unknown): Artifact {
  const a = (v ?? {}) as Record<string, unknown>;
  const name = String(a.name ?? ""), url = String(a.url ?? ""), sha256 = String(a.sha256 ?? "");
  if (!/^[\w.+-]{1,120}$/.test(name) || !url.startsWith("https://") || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(a.size) || (a.size as number) <= 0 || (a.size as number) > MAX) throw new Error("Manifesto inválido.");
  return { name, url, sha256, size: a.size as number };
}

/**
 * Sem chave: o próprio JSON (ou o `payload` de um envelope). Com chave: só `{payload, signature}` com a assinatura
 * certa sobre o TEXTO do payload, para nada ser reinterpretado antes de conferir.
 */
export function readManifest(text: string, publicKey: string): Manifest {
  const env = JSON.parse(text) as { payload?: unknown; signature?: unknown };
  let payload = text;
  if (publicKey) {
    if (typeof env.payload !== "string" || typeof env.signature !== "string") throw new Error("Manifesto sem assinatura.");
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519" || !verify(null, Buffer.from(env.payload), key, Buffer.from(env.signature, "base64"))) throw new Error("Assinatura da atualização não confere.");
    payload = env.payload;
  } else if (typeof env.payload === "string") payload = env.payload;
  const m = JSON.parse(payload) as { version?: unknown; files?: unknown; url?: unknown };
  const version = String(m.version ?? "");
  if (!VERSION.test(version)) throw new Error("Manifesto inválido.");
  const files: Manifest["files"] = {};
  if (m.files && typeof m.files === "object") {
    for (const k of KINDS) if ((m.files as Record<string, unknown>)[k] !== undefined) files[k] = artifact((m.files as Record<string, unknown>)[k]);
  } else files["win-setup"] = artifact({ ...m, name: `StarChef-Desktop-Setup-${version}.exe` }); // manifesto antigo: só o instalador
  return { version, files };
}

type Deps = {
  feed: string; publicKey: string; version: string; dir: string;
  /** Jeito de instalar deste app; null: sem atualização (app de desenvolvimento ou sistema sem pacote). */
  kind: UpdateKind | null;
  /** Versão que já voltou atrás. */ blocked?: () => string; fetch?: typeof fetch; onChange?: () => void;
};

export class UpdateService {
  state: UpdateState;
  private ready: { file: string; artifact: Artifact; version: string } | null = null;
  private running = false;
  private abort: AbortController | null = null;
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
    this.state = { status: this.on ? "idle" : "off", version: null, message: "", installed: d.version, kind: d.kind, progress: null, blocking: false };
  }
  private get on() { return !!this.d.feed && this.d.kind !== null; }
  private set(patch: Partial<UpdateState>) { this.state = { ...this.state, ...patch }; this.d.onChange?.(); }

  /** O instalador da versão em uso fica guardado com este nome: é o caminho de volta (guard.ts). */
  private setupPath(version: string) { return join(this.d.dir, `StarChef-Desktop-Setup-${version}.exe`); }
  private pathFor(a: Artifact, version: string) { return this.d.kind === "win-setup" ? this.setupPath(version) : join(this.d.dir, a.name); }

  /** Instalador guardado da versão em uso, se ela veio por atualização. */
  async current(): Promise<{ file: string; sha256: string } | null> {
    if (this.d.kind !== "win-setup") return null;
    const file = this.setupPath(this.d.version), sha256 = (await readFile(`${file}.sha256`, "utf8").catch(() => "")).trim();
    return /^[0-9a-f]{64}$/.test(sha256) && (await hashOf(file)) === sha256 ? { file, sha256 } : null;
  }

  /** Consulta e, havendo versão nova, baixa. `blocking`: a tela de atualização cobre o sistema enquanto baixa. */
  async check(o: { blocking?: boolean } = {}): Promise<void> {
    if (!this.on || this.running) return;
    this.running = true;
    const abort = (this.abort = new AbortController());
    const get = this.d.fetch ?? fetch, kind = this.d.kind!;
    this.set({ status: "checking", message: "", progress: null, blocking: false });
    try {
      const r = await get(this.d.feed, { signal: AbortSignal.any([AbortSignal.timeout(20_000), abort.signal]) });
      if (!r.ok) throw new Error(r.status === 404 ? "Nenhuma versão publicada ainda." : `Servidor de atualização respondeu ${r.status}.`);
      const m = readManifest((await r.text()).slice(0, 50_000), this.d.publicKey);
      if (!newer(m.version, this.d.version)) return this.set({ status: "current", version: null, message: "" }); // versão antiga republicada nunca rebaixa
      if (m.version === this.d.blocked?.()) return this.set({ status: "current", version: null, message: `A versão ${m.version} não abriu aqui e foi desfeita.` });
      const a = m.files[kind];
      if (!a) throw new Error(`A versão ${m.version} não tem pacote para este computador.`);
      const file = this.pathFor(a, m.version);
      if (this.ready?.artifact.sha256 === a.sha256 && (await hashOf(file)) === a.sha256) return this.set({ status: "ready", version: m.version, progress: 100, blocking: !!o.blocking });
      this.ready = null;
      this.set({ status: "downloading", version: m.version, progress: 0, blocking: !!o.blocking });
      await mkdir(this.d.dir, { recursive: true });
      const keep = [file, this.setupPath(this.d.version)].flatMap((k) => [k, `${k}.sha256`]);
      for (const f of await readdir(this.d.dir)) if (/\.(exe|zip|deb|part|sha256)$/.test(f) && !keep.includes(join(this.d.dir, f))) await rm(join(this.d.dir, f), { force: true });
      if ((await hashOf(file)) !== a.sha256) await this.download(get, a, file, abort.signal);
      await writeFile(`${file}.sha256`, a.sha256);
      this.ready = { file, artifact: a, version: m.version };
      this.set({ status: "ready", version: m.version, progress: 100 });
    } catch (e) {
      if (abort.signal.aborted) this.set({ status: "idle", version: null, progress: null, blocking: false, message: "Atualização pulada. Para buscar de novo: F8 › Atualização." });
      else this.set({ status: "error", version: null, progress: null, blocking: false, message: e instanceof Error ? e.message : "Falha ao buscar atualização." });
    } finally {
      this.running = false;
      this.abort = null;
    }
  }

  /** "Pular atualização": para o que estiver baixando e libera a tela. */
  skip() {
    if (this.abort) this.abort.abort();
    else if (this.state.blocking) this.set({ blocking: false, message: "Atualização pulada. Para instalar: F8 › Atualização." });
  }

  private async download(get: typeof fetch, a: Artifact, file: string, signal: AbortSignal) {
    const r = await get(a.url, { signal: AbortSignal.any([AbortSignal.timeout(30 * 60_000), signal]) });
    if (!r.ok || !r.body) throw new Error("Falha ao baixar a atualização.");
    const part = `${file}.part`;
    let size = 0, shown = 0;
    const progress = new Transform({
      transform: (chunk: Buffer, _e, done) => {
        size += chunk.length;
        if (size > a.size) return done(new Error("Atualização maior que o anunciado."));
        const pct = Math.min(99, Math.floor((size * 100) / a.size));
        if (pct !== shown) { shown = pct; this.set({ progress: pct }); }
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(r.body as never), progress, createWriteStream(part), { signal });
      if ((await hashOf(part)) !== a.sha256) throw new Error("A atualização baixada não confere.");
      await rename(part, file);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
  }

  /** Confere de novo imediatamente antes de usar: o arquivo ficou em disco desde o download. */
  async installer(): Promise<{ file: string; version: string; kind: UpdateKind }> {
    if (!this.ready || this.state.status !== "ready") throw new Error("Nenhuma atualização pronta.");
    if ((await hashOf(this.ready.file)) !== this.ready.artifact.sha256) {
      await rm(this.ready.file, { force: true });
      this.ready = null;
      this.set({ status: "error", version: null, progress: null, blocking: false, message: "O arquivo da atualização foi alterado." });
      throw new Error("O arquivo da atualização foi alterado. Ele será baixado de novo.");
    }
    return { file: this.ready.file, version: this.ready.version, kind: this.d.kind! };
  }

  /** A instalação começou: a tela de atualização fica até o app fechar. */
  installing() { this.set({ status: "installing", blocking: true, message: "" }); }
  /** A instalação não pôde começar: devolve o sistema. */
  failed(message: string) { this.set({ status: this.ready ? "ready" : "error", blocking: false, message }); }
}

/** SHA-256 em fluxo (o pacote tem mais de 100 MB). Sem arquivo: "". */
export async function hashOf(file: string): Promise<string> {
  if (!(await stat(file).catch(() => null))?.isFile()) return "";
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}
