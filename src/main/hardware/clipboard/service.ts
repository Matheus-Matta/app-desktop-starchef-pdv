/**
 * Leitores que entregam o código pela área de transferência. Só roda quando habilitado, com a janela em foco e o PDV
 * em contexto de leitura. Nunca grava, loga nem envia o conteúdo; o que não parece código é descartado na hora.
 * Usa o número de sequência do Windows: duas cópias iguais seguidas são dois eventos. Nunca altera o clipboard.
 */
import { looksLikeCode } from "../../../shared/barcode.ts";

export type ClipboardSource = { sequence(): number; read(): Promise<string> };

export class ClipboardService {
  private timer: NodeJS.Timeout | null = null;
  private seen = 0;
  private candidate: number | null = null;
  private readonly source: ClipboardSource;
  private readonly allowed: () => boolean;
  private readonly onCode: (code: string) => void;

  constructor(source: ClipboardSource, allowed: () => boolean, onCode: (code: string) => void) {
    this.source = source;
    this.allowed = allowed;
    this.onCode = onCode;
  }

  start(intervalMs = 60) {
    this.stop();
    this.seen = this.source.sequence(); // o que já estava copiado não é leitura
    this.timer = setInterval(() => void this.poll().catch(() => undefined), intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.candidate = null;
  }

  /** Uma cópia pode mexer na sequência várias vezes: espera ela parar por um ciclo antes de ler UMA vez. */
  async poll() {
    const seq = this.source.sequence();
    if (!this.allowed()) { // fora de contexto: marca como visto SEM ler o conteúdo
      this.seen = seq;
      this.candidate = null;
      return;
    }
    if (seq === this.seen) return;
    if (seq !== this.candidate) {
      this.candidate = seq;
      return;
    }
    this.seen = seq;
    this.candidate = null;
    const text = (await this.source.read()).trim();
    // a leitura é assíncrona: o operador pode ter aberto um diálogo nesse meio tempo
    if (this.timer && this.allowed() && looksLikeCode(text)) this.onCode(text);
  }
}
