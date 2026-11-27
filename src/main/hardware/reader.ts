/**
 * Leitor de código em porta serial. Reconecta sozinho. Só entrega leitura com a tela de venda pronta: com diálogo aberto
 * ou fora do PDV o código é descartado, e nunca fica guardado para entrar depois.
 */
import { looksLikeCode } from "../../shared/barcode.ts";

export type ReaderPort = { open(onData: (b: Uint8Array) => void, onClose: () => void): Promise<void>; close(): Promise<void> };
export type ReaderSettings = { port: string; baudRate: number };

const MAX = 64, QUIET_MS = 80;

export class SerialReader {
  private port: ReaderPort | null = null;
  private retry: NodeJS.Timeout | null = null;
  private quiet: NodeJS.Timeout | null = null;
  private buffer = "";
  private generation = 0;
  connected = false;
  private readonly d: { make: (s: ReaderSettings) => ReaderPort; allowed: () => boolean; onCode: (c: string) => void; onBlocked: (c: string) => void; retryMs?: number };
  constructor(d: SerialReader["d"]) { this.d = d; }

  async configure(s: ReaderSettings | null): Promise<void> {
    const mine = ++this.generation;
    if (this.retry) clearTimeout(this.retry);
    this.reset();
    const old = this.port;
    this.port = null;
    this.connected = false;
    await old?.close().catch(() => undefined);
    if (s && mine === this.generation) await this.connect(s, mine);
  }

  private async connect(s: ReaderSettings, mine: number): Promise<void> {
    const port = this.d.make(s);
    this.port = port;
    const lost = () => {
      if (mine !== this.generation || this.port !== port) return;
      this.port = null;
      this.connected = false;
      this.reset(); // meio código de antes da queda não se junta ao próximo
      void port.close().catch(() => undefined);
      this.retry = setTimeout(() => void this.connect(s, mine), this.d.retryMs ?? 3000);
      this.retry.unref?.();
    };
    try {
      await port.open((b) => { if (mine === this.generation) this.feed(b); }, lost);
      if (mine !== this.generation) return void port.close().catch(() => undefined);
      this.connected = true;
    } catch { lost(); }
  }

  private reset() {
    this.buffer = "";
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = null;
  }

  private feed(bytes: Uint8Array) {
    for (const b of bytes) {
      if (b === 0x0d || b === 0x0a || b === 0x09 || b === 0x03) this.flush(); // CR, LF, TAB, ETX
      else if (b >= 0x20 && b <= 0x7e) {
        this.buffer += String.fromCharCode(b);
        if (this.buffer.length > MAX * 4) this.reset(); // lixo contínuo (baud errado)
      }
    }
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = this.buffer ? setTimeout(() => this.flush(), QUIET_MS) : null; // leitor sem sufixo: o silêncio termina o código
  }

  private flush() {
    const code = this.buffer.trim();
    this.reset();
    if (!looksLikeCode(code)) return;
    if (this.d.allowed()) this.d.onCode(code);
    else this.d.onBlocked(code);
  }
}
