/**
 * O caixa na rede da loja (doc 10, seção 8; Entrega 6): conversa com os colegas da lista (`peers.ts`) por canais
 * autenticados e cifrados (`channel.ts`) e troca com eles os eventos de comanda (`store.ts`).
 *
 * - Escuta em TCP (porta 47815, ou a próxima livre) em todas as interfaces; quem conecta tem de provar que é um
 *   terminal ativo desta loja. Nenhuma porta fiscal vai para a rede: o comunicador continua só em 127.0.0.1.
 * - Endereço dos colegas: o do relatório dele no StarChef, atualizado por um aviso assinado que cada caixa manda na
 *   rede (UDP, broadcast, a cada 15 s) — trocou de IP (DHCP), os outros acham sem internet.
 * - Ao conectar, cada lado pede o que falta ("want" com os cursores) e recebe em lotes; depois, cada operação nova
 *   vai na hora a todos os conectados, e o que chega de um colega é repassado aos outros (recuperação de pares).
 * - Dois caixas que se ligam ao mesmo tempo ficam com um canal só (o iniciado pela instalação de id menor).
 */
import { createSocket, type Socket as Udp } from "node:dgram";
import { createServer, type Server, Socket } from "node:net";
import { networkInterfaces } from "node:os";

import type { Handle } from "../database/index.ts";
import { acceptChannel, type Channel, connectChannel, edPublic, type Identity, signObject, verifyObject } from "./channel.ts";
import type { Peer } from "./peers.ts";
import { acceptRemote, advance, captureOwn, cursors, eventsSince, type LanEvent, prune, publishCloudClosed } from "./store.ts";

export const LAN_PORT = 47815;
const BEACON_MS = 15_000, DIAL_MS = 5_000, CAPTURE_MS = 2_000, PING_MS = 15_000;
/** Colega sem dar notícia há isto (nem a resposta do ping): caiu sem fechar a conexão (falta de energia, cabo). */
export const SILENT_MS = 45_000;

export type PeerStatus = { id: string; name: string; connected: boolean; address: string | null; lastSeen: string | null; reportedAt?: string | null };
/**
 * `pull`: a sequência de lotes em andamento — até onde cada origem já veio NELA e quais tiveram evento recusado. O cursor
 * seguro pode não andar (lacuna, assinatura recusada); pedir de novo só por ele repetia o mesmo lote sem parar.
 */
type Link = { ch: Channel; outgoing: boolean; seen: number; pull: { at: Record<string, number>; rejected: Set<string>; since: number } | null };

/** Os IPv4 privados deste PC, com o broadcast de cada rede (para o aviso). */
export function localNetworks(): { address: string; broadcast: string }[] {
  const out: { address: string; broadcast: string }[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const n of list ?? []) {
      if (n.family !== "IPv4" || n.internal || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address)) continue;
      const a = n.address.split(".").map(Number), m = n.netmask.split(".").map(Number);
      out.push({ address: n.address, broadcast: a.map((x, i) => (x & m[i]!) | (~m[i]! & 255)).join(".") });
    }
  }
  return out;
}

export type NodeOptions = {
  me: Identity;
  h: Handle;
  /** A lista de colegas (relida a cada uso: pode ter sido baixada de novo). */
  peers: () => Peer[];
  /** Nome do operador, para o aviso nos colegas ("lançado por Maria"). */
  nameOf?: (operator: string) => string;
  port?: number;
  /** Testes: escuta e liga só em 127.0.0.1, sem aviso na rede. */
  loopbackOnly?: boolean;
  onChange?: () => void;
  log?: (m: string) => void;
  /** Um caixa fora da lista bateu na porta (ligou depois da última baixa da lista): quem baixa a lista pode ir já. */
  unknown?: (id: string) => void;
};

export class LanNode {
  private server: Server | null = null;
  private udp: Udp | null = null;
  private timers: NodeJS.Timeout[] = [];
  private readonly links = new Map<string, Link>();
  private readonly addresses = new Map<string, { address: string; port: number; at: number; ts: number }>();
  private readonly lastSeen = new Map<string, number>();
  private readonly dialing = new Set<string>();
  private boundPort: number | null = null;
  private stopped = false;
  /** Pedidos com resposta entre caixas (consenso do fechamento, `closing.ts`). */
  private handler: ((from: string, body: Record<string, unknown>) => unknown) | null = null;
  private attachHook: ((peer: string) => void) | null = null;
  /** Operações novas deste caixa ou aceitas de um colega (o fechamento decide se aceita para o grupo). */
  private eventsHook: ((events: LanEvent[]) => void) | null = null;
  private readonly waiting = new Map<string, (v: unknown) => void>();
  private nextId = 0;
  private beats = 0;
  private readonly o: NodeOptions;
  constructor(o: NodeOptions) { this.o = o; }

  get port() { return this.boundPort; }
  /** O endereço deste caixa na loja, para o relatório ao StarChef (os colegas acham por ele). */
  get address(): string | null { return this.o.loopbackOnly ? "127.0.0.1" : localNetworks()[0]?.address ?? null; }

  /** Guarda eventos assinados vindos de outro caminho (as promessas do fechamento). */
  acceptSigned(events: unknown): LanEvent[] {
    const accepted = acceptRemote(this.o.h, events, this.keyOf);
    if (accepted.length) { this.broadcast(accepted); this.eventsHook?.(accepted); this.o.onChange?.(); }
    return accepted;
  }

  private keyOf = (id: string) => {
    const p = this.o.peers().find((x) => x.id === id);
    if (!p && id !== this.o.me.id) this.o.unknown?.(id);
    try { return p ? edPublic(p.key) : null; } catch { return null; }
  };

  async start(): Promise<void> {
    const host = this.o.loopbackOnly ? "127.0.0.1" : "0.0.0.0";
    for (let p = this.o.port ?? LAN_PORT, tries = 0; tries < 10 && !this.server; p++, tries++) {
      const s = createServer((socket) => void this.incoming(socket));
      const ok = await new Promise<boolean>((r) => { s.once("error", () => r(false)); s.listen(p, host, () => r(true)); });
      if (ok) { this.server = s; this.boundPort = (s.address() as { port: number }).port; }
    }
    if (!this.server) throw new Error("Nenhuma porta livre para a rede da loja.");
    if (!this.o.loopbackOnly) this.beacon();
    const every = (ms: number, f: () => void) => { const t = setInterval(() => { try { f(); } catch (e) { this.o.log?.(`[rede] ${e instanceof Error ? e.message : "erro"}`); } }, ms); t.unref(); this.timers.push(t); };
    every(CAPTURE_MS, () => this.capture());
    every(DIAL_MS, () => this.dialAll());
    every(PING_MS, () => this.heartbeat());
    every(3_600_000, () => prune(this.o.h));
    this.capture();
    this.dialAll();
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const l of this.links.values()) l.ch.close();
    this.links.clear();
    this.server?.close();
    this.server = null;
    try { this.udp?.close(); } catch { /* já fechado */ }
    this.udp = null;
  }

  /** Quem responde aos pedidos dos colegas (`closing.ts`). */
  onRequest(fn: (from: string, body: Record<string, unknown>) => unknown) { this.handler = fn; }
  /** Chamado quando um colega conecta (troca do que ficou decidido enquanto ele estava fora). */
  onAttach(fn: (peer: string) => void) { this.attachHook = fn; }
  get self() { return this.o.me.id; }
  onEvents(fn: (events: LanEvent[]) => void) { this.eventsHook = fn; }
  /** Os membros da loja: este caixa e os colegas da lista (conectados ou não). */
  members(): string[] { return [this.o.me.id, ...this.o.peers().map((p) => p.id)]; }
  connected(id: string) { return this.links.has(id); }

  /** Um pedido a um colega; null = sem conexão ou sem resposta no prazo. */
  request(peer: string, body: Record<string, unknown>, ms = 3_000): Promise<unknown> {
    const l = this.links.get(peer);
    if (!l) return Promise.resolve(null);
    const id = `${this.o.me.id}:${++this.nextId}`;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiting.delete(id); resolve(null); }, ms);
      this.waiting.set(id, (v) => { clearTimeout(t); resolve(v); });
      if (!l.ch.send({ t: "req", id, body })) { /* buffer cheio: a resposta ainda pode vir */ }
    });
  }

  /** Manda a todos os conectados (sem resposta). */
  tell(body: Record<string, unknown>) { for (const l of this.links.values()) l.ch.send({ t: "tell", body }); }

  status(): PeerStatus[] {
    return this.o.peers().map((p) => {
      const at = this.lastSeen.get(p.id), a = this.addresses.get(p.id);
      return { id: p.id, name: p.name, connected: this.links.has(p.id), address: a?.address ?? p.address, lastSeen: at ? new Date(at).toISOString() : null, reportedAt: p.reportedAt ?? null };
    });
  }

  /**
   * Ping a todos; quem não respondeu nada em `SILENT_MS` caiu sem fechar a conexão (o TCP pode levar horas para
   * perceber): o canal é fechado, a F9 mostra "sem contato" e o consenso deixa de esperar por ele.
   */
  heartbeat(now = Date.now()) {
    const pull = ++this.beats % 4 === 0; // a cada minuto, pede de novo o que falta (fecha lacunas do que veio empurrado)
    const members = new Set(this.o.peers().map((p) => p.id));
    for (const [id, l] of this.links) {
      if (!members.has(id)) { l.ch.close(); continue; } // revogado no StarChef com o canal aberto: sai da rede da loja já
      if (now - (this.lastSeen.get(id) ?? l.seen) > SILENT_MS) { l.ch.close(); continue; }
      l.ch.send({ t: "ping" });
      if (pull && (!l.pull || now - l.pull.since > 60_000)) this.want(l, now);
    }
  }

  /** As operações novas deste caixa vão já a todos os conectados. */
  capture() {
    if (this.stopped) return;
    const fresh = [...captureOwn(this.o.h, this.o.me, Date.now(), this.o.nameOf), ...publishCloudClosed(this.o.h, this.o.me)];
    if (fresh.length) { this.broadcast(fresh); this.eventsHook?.(fresh); }
    else this.eventsHook?.([]);
  }

  private broadcast(events: LanEvent[], except?: string) {
    for (const [id, l] of this.links) if (id !== except) l.ch.send({ t: "events", events });
  }

  private target(p: Peer): { address: string; port: number } | null {
    const a = this.addresses.get(p.id);
    if (a) return a;
    if (this.o.loopbackOnly && p.port) return { address: "127.0.0.1", port: p.port };
    return p.address && p.port ? { address: p.address, port: p.port } : null;
  }

  private dialAll() {
    if (this.stopped) return;
    for (const p of this.o.peers()) {
      if (this.links.has(p.id) || this.dialing.has(p.id)) continue;
      // Liga quem tem o id menor; o outro só liga se o colega não ligou nele há 30 s (firewall de um lado só).
      const seen = this.lastSeen.get(p.id) ?? 0;
      if (this.o.me.id > p.id && Date.now() - seen < 30_000) continue;
      const t = this.target(p);
      if (t) void this.dial(p.id, t);
    }
  }

  private async dial(id: string, t: { address: string; port: number }) {
    this.dialing.add(id);
    const socket = new Socket();
    socket.setKeepAlive(true, 10_000);
    try {
      await new Promise<void>((ok, fail) => { socket.once("error", fail); socket.setTimeout(4_000, () => socket.destroy(new Error("tempo"))); socket.connect(t.port, t.address, () => { socket.setTimeout(0); ok(); }); });
      const ch = await connectChannel(socket, this.o.me, id, this.keyOf);
      this.attach(ch, true);
    } catch {
      socket.destroy();
    } finally {
      this.dialing.delete(id);
    }
  }

  private async incoming(socket: Socket) {
    if (this.stopped) return socket.destroy();
    socket.setKeepAlive(true, 10_000);
    try { this.attach(await acceptChannel(socket, this.o.me, this.keyOf), false); } catch { socket.destroy(); }
  }

  private attach(ch: Channel, outgoing: boolean) {
    if (this.stopped) return ch.close();
    const had = this.links.get(ch.peer);
    if (had && !had.ch.closed) {
      // canal duplicado: fica o iniciado pelo id menor
      const keepNew = outgoing === this.o.me.id < ch.peer;
      if (!keepNew) return ch.close();
      had.ch.close();
    }
    const link: Link = { ch, outgoing, seen: Date.now(), pull: null };
    this.links.set(ch.peer, link);
    this.lastSeen.set(ch.peer, Date.now());
    this.o.log?.(`[rede] conectado a ${ch.peer.slice(0, 8)}`);
    this.o.onChange?.();
    this.want(link);
    this.attachHook?.(ch.peer);
    void this.loop(link);
  }

  /** Pede ao colega o que falta: do começo (cursores seguros) ou, com lote em andamento, do ponto em que ele parou. */
  private want(link: Link, now = Date.now(), next = false) {
    const safe = cursors(this.o.h);
    if (!next || !link.pull) link.pull = { at: {}, rejected: new Set(), since: now };
    link.pull.since = now;
    for (const [o, v] of Object.entries(link.pull.at)) if (v > (safe[o] ?? 0)) safe[o] = v;
    link.ch.send({ t: "want", cursors: safe, known: this.members() });
  }

  private async loop(link: Link) {
    try { await this.read(link); } catch (e) {
      this.o.log?.(`[rede] conexão com ${link.ch.peer.slice(0, 8)} fechada por erro: ${e instanceof Error ? e.message : "erro"}`);
      link.ch.close();
    }
    if (this.links.get(link.ch.peer) === link) {
      this.links.delete(link.ch.peer);
      this.o.log?.(`[rede] desconectado de ${link.ch.peer.slice(0, 8)}`);
      this.o.onChange?.();
    }
  }

  private async read(link: Link) {
    const { ch } = link;
    for (;;) {
      const m = (await ch.receive()) as Record<string, unknown> | null;
      if (!m) break;
      this.lastSeen.set(ch.peer, Date.now());
      if (m.t === "want") {
        const theirs = (m.cursors && typeof m.cursors === "object" ? m.cursors : {}) as Record<string, number>;
        const r = eventsSince(this.o.h, theirs, 200, Array.isArray(m.known) ? new Set(m.known.map(String)) : undefined);
        ch.send({ t: "events", events: r.events, safe: r.safe, more: r.more });
      } else if (m.t === "events") {
        const answer = m.safe && typeof m.safe === "object" ? link.pull : null; // resposta a um pedido (o empurrado não traz `safe`)
        const rejected = answer?.rejected ?? new Set<string>();
        const accepted = acceptRemote(this.o.h, m.events, this.keyOf, rejected);
        if (accepted.length) { this.broadcast(accepted, ch.peer); this.eventsHook?.(accepted); this.o.onChange?.(); }
        // resposta a um pedido: o colega garante ter tudo até `safe` de cada origem (sem evento recusado no meio)
        if (m.safe && typeof m.safe === "object") for (const [o, v] of Object.entries(m.safe as Record<string, unknown>)) if (!rejected.has(o) && typeof v === "number") advance(this.o.h, o, v);
        if (answer) {
          let moved = false;
          for (const e of (Array.isArray(m.events) ? m.events : []) as { origin?: unknown; rev?: unknown }[]) {
            if (typeof e?.origin === "string" && typeof e.rev === "number" && e.rev > (answer.at[e.origin] ?? 0)) { answer.at[e.origin] = e.rev; moved = true; }
          }
          if (m.more === true && moved) this.want(link, Date.now(), true); else link.pull = null;
        }
      } else if (m.t === "ping") ch.send({ t: "pong" });
      else if (m.t === "req" && typeof m.id === "string" && m.body && typeof m.body === "object") {
        const id = m.id;
        void Promise.resolve().then(() => this.handler?.(ch.peer, m.body as Record<string, unknown>) ?? null)
          .catch(() => null).then((r) => ch.send({ t: "res", id, body: r }));
      } else if (m.t === "res" && typeof m.id === "string") { this.waiting.get(m.id)?.(m.body); this.waiting.delete(m.id); }
      else if (m.t === "tell" && m.body && typeof m.body === "object") { try { await this.handler?.(ch.peer, m.body as Record<string, unknown>); } catch { /* ignora */ } }
    }
  }

  /** O aviso assinado na rede: "a instalação X está neste endereço e porta". */
  private beacon() {
    const udp = createSocket({ type: "udp4", reuseAddr: true });
    this.udp = udp;
    udp.on("error", (e) => this.o.log?.(`[rede] aviso: ${e.message}`));
    udp.on("message", (buf, rinfo) => {
      try {
        const m = JSON.parse(buf.toString("utf8")) as { t?: string; id?: string; port?: number; ts?: number; sig?: string };
        if (m.t !== "beacon" || typeof m.id !== "string" || m.id === this.o.me.id || typeof m.sig !== "string" || !Number.isInteger(m.port) || typeof m.ts !== "number") return;
        // relógio de PC de loja erra minutos: o aviso é assinado, e repetido só reaponta para um endereço do próprio caixa
        if (Math.abs(Date.now() - m.ts) > 86_400_000) return;
        const key = this.keyOf(m.id);
        if (!key || !verifyObject({ t: "beacon", id: m.id, port: m.port, ts: m.ts }, m.sig, key)) return;
        // Só um aviso mais novo que o último muda o endereço: o antigo, repetido de outro PC, não desvia o colega.
        const was = this.addresses.get(m.id);
        // (Sem aviso aceito há 10 min, vale de novo: o relógio do colega pode ter sido atrasado.)
        if (was && Date.now() - was.at < 600_000 && (m.ts < was.ts || (m.ts === was.ts && (was.address !== rinfo.address || was.port !== m.port)))) return;
        this.addresses.set(m.id, { address: rinfo.address, port: m.port!, at: Date.now(), ts: m.ts });
      } catch { /* não é nosso */ }
    });
    udp.bind(LAN_PORT, () => {
      try { udp.setBroadcast(true); } catch { /* sem broadcast nesta rede */ }
      const send = () => {
        if (!this.boundPort) return;
        const body = { t: "beacon", id: this.o.me.id, port: this.boundPort, ts: Date.now() };
        const msg = Buffer.from(JSON.stringify({ ...body, sig: signObject(body, this.o.me.key) }));
        for (const target of new Set(["255.255.255.255", ...localNetworks().map((n) => n.broadcast)])) udp.send(msg, LAN_PORT, target, () => undefined);
      };
      send();
      const t = setInterval(send, BEACON_MS);
      t.unref();
      this.timers.push(t);
    });
  }
}
