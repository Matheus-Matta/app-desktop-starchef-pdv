/**
 * Serviço ÚNICO de balança (PDV e Balança Rápida usam este). Dono da porta, da reconexão e da sessão.
 * Transporte e relógio injetáveis: testável sem hardware. Uma sessão por vez (posse por `owner`).
 */
import { randomUUID } from "node:crypto";

import type { ScaleLink, ScaleSettings, WeighEvent } from "../../../shared/scale.ts";
import { type Frame, FrameDecoder, protocolFor, type ScaleProtocol } from "./protocols.ts";
import { WEIGH_DEFAULTS, WeighingSession } from "./session.ts";

export interface ScaleTransport {
  open(onData: (bytes: Uint8Array) => void, onClose: (reason: string) => void): Promise<void>;
  write(bytes: number[]): Promise<boolean>;
  close(): Promise<void>;
}
export class TransportError extends Error {
  readonly busy: boolean;
  constructor(message: string, busy = false) {
    super(message);
    this.busy = busy;
  }
}
/** Erro de operação da balança: a mensagem pode ser mostrada ao operador. */
export class ScaleError extends Error {}
export type TransportFactory = (s: ScaleSettings, p: ScaleProtocol) => ScaleTransport;

const RETRY_MAX_MS = 15_000, TICK_MS = 200, POLL_MS = 500;

export class ScaleManager {
  private settings: ScaleSettings | null = null;
  private transport: ScaleTransport | null = null;
  private decoder: FrameDecoder | null = null;
  private protocol: ScaleProtocol | null = null;
  private session: { w: WeighingSession; owner: string; emit: (e: WeighEvent) => void; timer: NodeJS.Timeout; lastPoll: number } | null = null;
  private retry: NodeJS.Timeout | null = null;
  private attempt = 0;
  private epoch = 0; // invalida callbacks de conexões antigas
  private link: ScaleLink = { state: "disconnected", message: "Balança não configurada." };
  private openedAt = 0;
  private gotBytes = false;
  private lastRaw: { raw: string; at: number } | null = null;
  private readonly factory: TransportFactory;
  private readonly onLink: (l: ScaleLink) => void;
  private readonly now: () => number;

  constructor(factory: TransportFactory, onLink: (l: ScaleLink) => void = () => {}, now: () => number = Date.now) {
    this.factory = factory;
    this.onLink = onLink;
    this.now = now;
  }

  status(): ScaleLink { return this.link; }
  /** Último quadro bruto, para a tela de diagnóstico. */
  diagnostics() { return this.lastRaw; }

  private turn = 0;
  private closing: Promise<unknown> = Promise.resolve();

  /** Duas trocas seguidas (sair de uma loja e entrar noutra): vale a última, e só depois de a porta da anterior fechar. */
  async configure(settings: ScaleSettings | null) {
    const mine = ++this.turn;
    this.cancelAll();
    await this.disconnect();
    if (mine !== this.turn) return;
    this.settings = settings;
    this.attempt = 0;
    if (!settings) {
      this.publish({ state: "disconnected", message: "Balança não configurada." });
      return;
    }
    await this.connect();
  }

  private async connect() {
    const s = this.settings;
    if (!s) return;
    const epoch = ++this.epoch;
    this.protocol = protocolFor(s.protocol);
    this.decoder = new FrameDecoder(this.protocol);
    this.publish({ state: "connecting", message: `Abrindo ${s.port}…` });
    let transport: ScaleTransport;
    try {
      transport = this.factory(s, this.protocol); // porta com nome ou velocidade que o driver recusa já na criação
    } catch (e) {
      if (epoch === this.epoch) this.fail(e instanceof Error ? e.message : String(e), false);
      return;
    }
    try {
      await transport.open(
        (b) => { if (epoch === this.epoch) this.onBytes(b); },
        (why) => { if (epoch === this.epoch) this.fail(why, false); },
      );
    } catch (e) {
      await transport.close().catch(() => undefined);
      if (epoch === this.epoch) this.fail(e instanceof Error ? e.message : String(e), e instanceof TransportError && e.busy);
      return;
    }
    if (epoch !== this.epoch) { // reconfigurada enquanto abria
      await transport.close().catch(() => undefined);
      return;
    }
    this.transport = transport;
    this.attempt = 0;
    this.openedAt = this.now();
    this.gotBytes = false;
    this.publish({ state: "connected", message: `Conectada em ${s.port}.` });
  }

  private onBytes(bytes: Uint8Array) {
    const at = this.now();
    this.gotBytes ||= bytes.length > 0;
    for (const frame of this.decoder?.decode(bytes) ?? []) this.onFrame(frame, at);
  }

  private onFrame(frame: Frame, at: number) {
    this.lastRaw = { raw: frame.raw, at };
    if (!this.session) return; // sem sessão nada é guardado: peso antigo nunca é reaproveitado
    this.session.w.push(frame, at);
    this.tick();
  }

  private fail(message: string, busy: boolean) {
    const dead = this.transport;
    this.transport = null;
    this.epoch += 1;
    this.session?.w.reset();
    void dead?.close().catch(() => undefined);
    this.attempt = Math.min(this.attempt + 1, 5);
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.connect(), Math.min(1000 * 2 ** (this.attempt - 1), RETRY_MAX_MS));
    this.publish({ state: busy ? "busy" : "error", message });
  }

  private async disconnect() {
    this.epoch += 1;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const t = this.transport;
    this.transport = null;
    if (t) this.closing = Promise.all([this.closing, t.close().catch(() => undefined)]);
    await this.closing;
  }

  private publish(link: ScaleLink) {
    this.link = link;
    this.onLink(link);
    this.tick();
  }

  /** Abre a sessão. Recusa se outro módulo estiver pesando: ninguém rouba a pesagem em silêncio. */
  /** `settleMs`: o tempo de peso parado desta sessão (a Balança Rápida usa o da loja); sem ele, o do equipamento. */
  start(owner: string, emit: (e: WeighEvent) => void, tareGrams = 0, settleMs?: number): string {
    if (this.session) {
      throw new ScaleError(this.session.owner === owner ? "Já existe uma pesagem em andamento." : `A balança está em uso por: ${this.session.owner}.`);
    }
    const id = randomUUID();
    this.decoder?.reset(); // um quadro pela metade, de antes da sessão, não pode completar agora
    const settle = settleMs ?? this.settings?.settleMs ?? 2000;
    // O silêncio só vale depois do tempo de peso parado: balança que transmite só quando o peso muda fica muda com o prato
    // parado, e o "parou de transmitir" chegando antes do peso valer não deixaria pesar nunca (estabilidade da loja ≥ 4 s).
    const w = new WeighingSession(id, this.now(), { toleranceGrams: this.settings?.toleranceGrams ?? 2, settleMs: settle, silenceMs: Math.max(WEIGH_DEFAULTS.silenceMs, settle + 1500), tareGrams });
    const timer = setInterval(() => {
      this.poll();
      this.tick();
    }, TICK_MS);
    this.session = { w, owner, emit, timer, lastPoll: -Infinity };
    this.poll();
    this.tick();
    return id;
  }

  /** Modo ativo: pede o peso periodicamente. Modo passivo: só escuta. */
  private poll() {
    const s = this.session;
    if (!s || this.settings?.mode !== "active" || !this.transport || !this.protocol || this.now() - s.lastPoll < POLL_MS) return;
    s.lastPoll = this.now();
    void this.transport.write(this.protocol.request).catch(() => false);
  }

  /** Botão "nova leitura": pede o peso mesmo em modo passivo. Não confirma nada. */
  async request(sessionId: string): Promise<boolean> {
    this.require(sessionId);
    if (!this.transport || !this.protocol) return false;
    return this.transport.write(this.protocol.request).catch(() => false);
  }

  private tick() {
    const s = this.session;
    if (!s) return;
    const weigh = s.w.snapshot(this.now());
    const up = this.link.state === "connected";
    const canConfirm = weigh.canConfirm && up;
    s.emit({ ...weigh, link: this.link, canConfirm, message: !up ? this.link.message : weigh.state === "waiting" ? this.silence() ?? weigh.message : weigh.message,
      // Peso parado pelo tempo configurado (e a balança não dizendo "em movimento"). Exigir o sinal de estável da própria
      // balança deixava a opção morta nos protocolos que não o mandam (Toledo, genérico).
      autoConfirm: canConfirm && this.settings?.autoConfirm === true });
  }

  /** Por que o peso não chega: porta muda e protocolo errado pedem providências diferentes. */
  private silence(): string | null {
    if (this.now() - this.openedAt < 4000) return null;
    if (!this.gotBytes) return "A porta abriu, mas nada chegou dela. Confira porta, cabo e baud rate, ou use Nova leitura.";
    return this.lastRaw ? null : "A balança transmite, mas nada é legível neste protocolo. Confira o protocolo.";
  }

  confirm(sessionId: string): number {
    const s = this.require(sessionId);
    if (this.link.state !== "connected") throw new ScaleError(this.link.message);
    let grams: number;
    try {
      grams = s.w.confirm(this.now());
    } catch (e) {
      throw new ScaleError(e instanceof Error ? e.message : "Peso inválido.");
    }
    this.end();
    return grams;
  }

  cancel(sessionId: string) {
    if (this.session?.w.id === sessionId) this.cancelAll();
  }

  cancelAll() {
    this.session?.w.cancel();
    this.end();
  }

  private require(sessionId: string) {
    if (!this.session || this.session.w.id !== sessionId) throw new ScaleError("Esta pesagem já foi encerrada.");
    return this.session;
  }

  private end() {
    if (this.session) clearInterval(this.session.timer);
    this.session = null;
  }
}
