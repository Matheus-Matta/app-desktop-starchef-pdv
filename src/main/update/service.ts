/**
 * Atualização do aplicativo. O instalador não tem certificado de código, então a confiança vem da assinatura Ed25519 do
 * manifesto: sem ela um servidor invadido instalaria qualquer coisa em todos os caixas. Baixa sozinho; instala só quando o
 * operador manda e nada está em andamento. Bancos e filas ficam em %APPDATA% e não são tocados.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export type Manifest = { version: string; url: string; sha256: string; size: number };
export type UpdateState = { status: "off" | "current" | "downloading" | "ready" | "error"; version: string | null; message: string };

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
const MAX = 400 * 1024 * 1024;

export function newer(a: string, b: string): boolean {
  const x = VERSION.exec(a), y = VERSION.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

/** `{payload, signature}`: a assinatura cobre o TEXTO do payload, então nada é reinterpretado antes de conferir. */
export function readManifest(text: string, publicKey: string): Manifest {
  const env = JSON.parse(text) as { payload?: unknown; signature?: unknown };
  if (typeof env.payload !== "string" || typeof env.signature !== "string") throw new Error("Manifesto inválido.");
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, Buffer.from(env.payload), key, Buffer.from(env.signature, "base64"))) throw new Error("Assinatura da atualização não confere.");
  const m = JSON.parse(env.payload) as Manifest;
  if (!VERSION.test(m.version) || !/^[0-9a-f]{64}$/.test(m.sha256) || !Number.isSafeInteger(m.size) || m.size <= 0 || m.size > MAX || !String(m.url).startsWith("https://")) throw new Error("Manifesto inválido.");
  return m;
}

type Deps = { feed: string; publicKey: string; version: string; dir: string; /** Versão que já voltou atrás. */ blocked?: () => string; fetch?: typeof fetch; onChange?: () => void };

export class UpdateService {
  state: UpdateState = { status: "off", version: null, message: "" };
  private file: string | null = null;
  private manifest: Manifest | null = null;
  private running = false;
  private readonly d: Deps;
  constructor(d: Deps) { this.d = d; }
  private set(status: UpdateState["status"], version: string | null = null, message = "") { this.state = { status, version, message }; this.d.onChange?.(); }

  private path(version: string) { return join(this.d.dir, `StarChef-Desktop-Setup-${version}.exe`); }
  /** Instalador guardado da versão em uso, se ela veio por atualização. */
  async current(): Promise<{ file: string; sha256: string } | null> {
    const file = this.path(this.d.version), sha256 = (await readFile(`${file}.sha256`, "utf8").catch(() => "")).trim(), bytes = await readFile(file).catch(() => null);
    return bytes && createHash("sha256").update(bytes).digest("hex") === sha256 ? { file, sha256 } : null;
  }

  async check(): Promise<void> {
    if (!this.d.feed || !this.d.publicKey || this.running) return;
    this.running = true;
    const get = this.d.fetch ?? fetch;
    try {
      const r = await get(this.d.feed, { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`Servidor de atualização respondeu ${r.status}.`);
      const m = readManifest((await r.text()).slice(0, 20_000), this.d.publicKey);
      if (!newer(m.version, this.d.version)) return this.set("current"); // versão antiga republicada nunca rebaixa
      if (m.version === this.d.blocked?.()) return this.set("current", null, `A versão ${m.version} não abriu aqui e foi desfeita.`);
      if (this.state.status === "ready" && this.manifest?.sha256 === m.sha256) return;
      this.set("downloading", m.version);
      const file = this.path(m.version), keep = [file, this.path(this.d.version)]; // o instalador da versão atual fica: é o caminho de volta
      await mkdir(this.d.dir, { recursive: true });
      for (const f of await readdir(this.d.dir)) if (/\.(exe|part|sha256)$/.test(f) && !keep.some((k) => join(this.d.dir, f) === k || join(this.d.dir, f) === `${k}.sha256`)) await rm(join(this.d.dir, f), { force: true });
      if (!(await this.matches(file, m))) await this.download(get, m, file);
      await writeFile(`${file}.sha256`, m.sha256);
      this.file = file;
      this.manifest = m;
      this.set("ready", m.version);
    } catch (e) {
      if (this.state.status !== "ready") this.set("error", null, e instanceof Error ? e.message : "Falha ao buscar atualização.");
    } finally {
      this.running = false;
    }
  }

  private async download(get: typeof fetch, m: Manifest, file: string) {
    const r = await get(m.url, { signal: AbortSignal.timeout(30 * 60_000) });
    if (!r.ok || !r.body) throw new Error("Falha ao baixar a atualização.");
    const part = `${file}.part`;
    let size = 0;
    const limit = new Transform({ transform(chunk: Buffer, _e, done) { size += chunk.length; done(size > m.size ? new Error("Atualização maior que o anunciado.") : null, chunk); } });
    try {
      await pipeline(Readable.fromWeb(r.body as never), limit, createWriteStream(part));
      if (!(await this.matches(part, m))) throw new Error("A atualização baixada não confere.");
      await rename(part, file);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
  }

  private async matches(file: string, m: Manifest): Promise<boolean> {
    const bytes = await readFile(file).catch(() => null);
    return bytes !== null && bytes.length === m.size && createHash("sha256").update(bytes).digest("hex") === m.sha256;
  }

  /** Confere de novo imediatamente antes de executar: o arquivo ficou em disco desde o download. */
  async installer(): Promise<string> {
    if (!this.file || !this.manifest || this.state.status !== "ready") throw new Error("Nenhuma atualização pronta.");
    if (!(await this.matches(this.file, this.manifest))) {
      await rm(this.file, { force: true });
      this.set("error", null, "O arquivo da atualização foi alterado.");
      throw new Error("O arquivo da atualização foi alterado. Ele será baixado de novo.");
    }
    return this.file;
  }
}
