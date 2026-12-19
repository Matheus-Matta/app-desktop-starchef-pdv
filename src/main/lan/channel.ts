/**
 * O canal entre dois PDVs da loja (doc 10, seção 8): autenticado e cifrado. Descobrir um colega na rede não dá
 * confiança: só conversa quem estiver na lista de terminais ativos desta loja no StarChef (`peers.ts`), provando
 * que tem a chave da rede daquela instalação.
 *
 * Aperto de mão (cada mensagem é um quadro: 4 bytes de tamanho + JSON):
 *   1. cliente → servidor  {t:"hello", v, id, eph, n}         id = instalação; eph = X25519 efêmera; n = 16 bytes
 *   2. servidor → cliente  {t:"hello", v, id, eph, n, sig}    sig = Ed25519 do servidor sobre a transcrição
 *   3. cliente → servidor  {t:"auth", sig}                    sig = Ed25519 do cliente sobre a transcrição + "cliente"
 * A transcrição junta as duas apresentações (com as duas efêmeras): quem está no meio não consegue trocar nenhuma.
 * Chaves da sessão: HKDF-SHA256(X25519(efêmeras), salt = n_cliente ‖ n_servidor, info = INFO), 64 bytes — metade
 * para cada sentido. Depois, cada quadro é AES-256-GCM com o contador do sentido como nonce (sem repetição possível).
 *
 * A chave Ed25519 aqui é a da REDE (`lan.identity`), não a que assina as vendas.
 */
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject, randomBytes, sign, verify } from "node:crypto";
import type { Socket } from "node:net";

export const PROTOCOL = 1;
const INFO = "starchef-lan-v1";
const MAX_FRAME = 4 * 1024 * 1024;
const HANDSHAKE_MS = 8_000;

const ED_PREFIX = Buffer.from("302a300506032b6570032100", "hex"); // SPKI do Ed25519
const X_PREFIX = Buffer.from("302a300506032b656e032100", "hex"); // SPKI do X25519

/** Chave pública crua (32 bytes, base64) → KeyObject. */
export const edPublic = (raw: string) => createPublicKey({ key: Buffer.concat([ED_PREFIX, Buffer.from(raw, "base64")]), format: "der", type: "spki" });
const xPublic = (raw: Buffer) => createPublicKey({ key: Buffer.concat([X_PREFIX, raw]), format: "der", type: "spki" });
export const rawPublic = (k: KeyObject) => ((k.type === "public" ? k : createPublicKey(k)).export({ format: "der", type: "spki" }) as Buffer).subarray(-32);

/** A identidade desta instalação na rede da loja. */
export type Identity = { id: string; key: KeyObject; publicKey: string };
export function identityFrom(id: string, pem: string): Identity {
  const key = createPrivateKey(pem);
  return { id, key, publicKey: rawPublic(key).toString("base64") };
}
export const newIdentityPem = () => generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();

/** JSON canônico (chaves em ordem): o que se assina. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x ?? null)).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Lê quadros de um socket (4 bytes de tamanho + corpo). */
class Frames {
  private buf = Buffer.alloc(0);
  private waiters: ((b: Buffer | null) => void)[] = [];
  private queue: Buffer[] = [];
  private closed = false;
  constructor(socket: Socket) {
    socket.on("data", (d: Buffer) => {
      this.buf = Buffer.concat([this.buf, d]);
      while (this.buf.length >= 4) {
        const n = this.buf.readUInt32BE(0);
        if (n > MAX_FRAME) { socket.destroy(); return; }
        if (this.buf.length < 4 + n) break;
        const frame = this.buf.subarray(4, 4 + n);
        this.buf = this.buf.subarray(4 + n);
        const w = this.waiters.shift();
        if (w) w(frame); else this.queue.push(frame);
      }
    });
    const end = () => { this.closed = true; for (const w of this.waiters.splice(0)) w(null); };
    socket.on("close", end);
    socket.on("error", end);
  }
  next(): Promise<Buffer | null> {
    const q = this.queue.shift();
    if (q) return Promise.resolve(q);
    if (this.closed) return Promise.resolve(null);
    return new Promise((r) => this.waiters.push(r));
  }
}

const frame = (body: Buffer) => { const h = Buffer.alloc(4); h.writeUInt32BE(body.length); return Buffer.concat([h, body]); };

export type PeerKeys = (id: string) => KeyObject | null;

/** Um canal pronto: manda e recebe objetos JSON cifrados. */
export class Channel {
  private sendCount = 0n;
  private recvCount = 0n;
  readonly peer: string;
  private readonly socket: Socket;
  private readonly frames: Frames;
  private readonly out: Buffer;
  private readonly inn: Buffer;
  constructor(peer: string, socket: Socket, frames: Frames, out: Buffer, inn: Buffer) {
    this.peer = peer; this.socket = socket; this.frames = frames; this.out = out; this.inn = inn;
  }

  private nonce(n: bigint) { const b = Buffer.alloc(12); b.writeBigUInt64BE(n, 4); return b; }

  send(msg: unknown): boolean {
    if (this.socket.destroyed) return false;
    const iv = this.nonce(this.sendCount++), c = createCipheriv("aes-256-gcm", this.out, iv);
    const body = Buffer.concat([c.update(JSON.stringify(msg), "utf8"), c.final(), c.getAuthTag()]);
    return this.socket.write(frame(body));
  }

  /** O próximo objeto; null = o canal fechou (ou chegou algo que não abre: fecha). */
  async receive(): Promise<unknown> {
    const f = await this.frames.next();
    if (!f || f.length < 16) { this.close(); return null; }
    try {
      const d = createDecipheriv("aes-256-gcm", this.inn, this.nonce(this.recvCount++));
      d.setAuthTag(f.subarray(f.length - 16));
      return JSON.parse(Buffer.concat([d.update(f.subarray(0, f.length - 16)), d.final()]).toString("utf8"));
    } catch {
      this.close();
      return null;
    }
  }

  close() { this.socket.destroy(); }
  get closed() { return this.socket.destroyed; }
}

function transcript(client: Record<string, unknown>, server: Record<string, unknown>): Buffer {
  const { sig: _ignored, ...s } = server;
  return Buffer.from(`${INFO}\n${canonical([client, s])}`, "utf8");
}

function keys(myEph: KeyObject, theirEph: Buffer, nClient: Buffer, nServer: Buffer, isClient: boolean) {
  const shared = diffieHellman({ privateKey: myEph, publicKey: xPublic(theirEph) });
  const k = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([nClient, nServer]), INFO, 64));
  const c2s = k.subarray(0, 32), s2c = k.subarray(32);
  return isClient ? { out: c2s, inn: s2c } : { out: s2c, inn: c2s };
}

const b64 = (s: unknown, len?: number) => {
  if (typeof s !== "string") return null;
  const b = Buffer.from(s, "base64");
  return len === undefined || b.length === len ? b : null;
};

async function read(frames: Frames): Promise<Record<string, unknown> | null> {
  const f = await frames.next();
  if (!f) return null;
  try { const v = JSON.parse(f.toString("utf8")) as unknown; return v && typeof v === "object" ? (v as Record<string, unknown>) : null; } catch { return null; }
}

function deadline<T>(p: Promise<T>, socket: Socket): Promise<T> {
  const t = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
  return p.finally(() => clearTimeout(t));
}

/** Lado de quem liga. `expect`: a instalação que se espera do outro lado. */
export function connectChannel(socket: Socket, me: Identity, expect: string, peerKey: PeerKeys): Promise<Channel> {
  return deadline((async () => {
    const frames = new Frames(socket);
    const eph = generateKeyPairSync("x25519"), n = randomBytes(16);
    const hello = { t: "hello", v: PROTOCOL, id: me.id, eph: rawPublic(eph.publicKey).toString("base64"), n: n.toString("base64") };
    socket.write(frame(Buffer.from(JSON.stringify(hello))));
    const s = await read(frames);
    const sEph = b64(s?.eph, 32), sN = b64(s?.n, 16), key = typeof s?.id === "string" ? peerKey(s.id) : null;
    if (!s || s.t !== "hello" || s.v !== PROTOCOL || s.id !== expect || !sEph || !sN || !key || typeof s.sig !== "string") throw new Error("O colega não se apresentou como esperado.");
    const t = transcript(hello, s);
    if (!verify(null, t, key, Buffer.from(s.sig, "base64"))) throw new Error("O colega não provou a chave da rede dele.");
    socket.write(frame(Buffer.from(JSON.stringify({ t: "auth", sig: sign(null, Buffer.concat([t, Buffer.from("\ncliente")]), me.key).toString("base64") }))));
    const k = keys(eph.privateKey, sEph, n, sN, true);
    return new Channel(expect, socket, frames, k.out, k.inn);
  })(), socket).catch((e: unknown) => { socket.destroy(); throw e; });
}

/** Lado de quem atende: só aceita uma instalação conhecida (`peerKey`) que prove a chave dela. */
export function acceptChannel(socket: Socket, me: Identity, peerKey: PeerKeys): Promise<Channel> {
  return deadline((async () => {
    const frames = new Frames(socket);
    const c = await read(frames);
    const cEph = b64(c?.eph, 32), cN = b64(c?.n, 16), key = typeof c?.id === "string" && c.id !== me.id ? peerKey(c.id) : null;
    if (!c || c.t !== "hello" || c.v !== PROTOCOL || !cEph || !cN || !key) throw new Error("Instalação desconhecida nesta loja.");
    const client = { t: "hello", v: PROTOCOL, id: c.id, eph: c.eph, n: c.n };
    const eph = generateKeyPairSync("x25519"), n = randomBytes(16);
    const hello: Record<string, unknown> = { t: "hello", v: PROTOCOL, id: me.id, eph: rawPublic(eph.publicKey).toString("base64"), n: n.toString("base64") };
    const t = transcript(client, hello);
    hello.sig = sign(null, t, me.key).toString("base64");
    socket.write(frame(Buffer.from(JSON.stringify(hello))));
    const a = await read(frames);
    if (!a || a.t !== "auth" || typeof a.sig !== "string" || !verify(null, Buffer.concat([t, Buffer.from("\ncliente")]), key, Buffer.from(a.sig, "base64"))) throw new Error("O colega não provou a chave da rede dele.");
    const k = keys(eph.privateKey, cEph, cN, n, false);
    return new Channel(String(c.id), socket, frames, k.out, k.inn);
  })(), socket).catch((e: unknown) => { socket.destroy(); throw e; });
}

/** Assina / confere um objeto (evento, aviso na rede) com a chave da rede. */
export const signObject = (o: unknown, key: KeyObject) => sign(null, Buffer.from(`${INFO}\n${canonical(o)}`, "utf8"), key).toString("base64");
export function verifyObject(o: unknown, sig: string, key: KeyObject): boolean {
  try { return verify(null, Buffer.from(`${INFO}\n${canonical(o)}`, "utf8"), key, Buffer.from(sig, "base64")); } catch { return false; }
}
