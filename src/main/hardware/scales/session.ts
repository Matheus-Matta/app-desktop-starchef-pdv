/**
 * Sessão de pesagem: decide se o peso atual PODE ser confirmado. Pura (relógio injetado), sem serial nem UI.
 * Serve ao PDV e à Balança Rápida. Só considera quadros recebidos depois do início da sessão.
 */
import type { Frame } from "./protocols.ts";

export type WeighState = "waiting" | "unstable" | "valid" | "invalid" | "confirmed" | "cancelled" | "no_response";
export type WeighSnapshot = {
  sessionId: string; state: WeighState; grams: number | null; tareGrams: number; netGrams: number | null;
  /** true só quando o PRÓPRIO equipamento garante a estabilidade: condição para confirmação automática. */
  deviceStable: boolean; canConfirm: boolean; message: string;
};

export type WeighOptions = { toleranceGrams: number; settleMs: number; silenceMs: number; tareGrams: number };
export const WEIGH_DEFAULTS: WeighOptions = { toleranceGrams: 2, settleMs: 2000, silenceMs: 4000, tareGrams: 0 };

export class WeighingSession {
  readonly id: string;
  private readonly o: WeighOptions;
  private readonly startedAt: number;
  private last: { grams: number; negative: boolean; stable: boolean | null; at: number } | null = null;
  private reference = 0;
  private stableSince: number | null = null;
  private frames = 0;
  private ended: "confirmed" | "cancelled" | null = null;

  constructor(id: string, startedAt: number, options: Partial<WeighOptions> = {}) {
    this.id = id;
    this.startedAt = startedAt;
    this.o = { ...WEIGH_DEFAULTS, ...options };
  }

  /** `at` = chegada do quadro. Leitura atrasada (de antes da sessão) ou depois do fim é descartada. */
  push(frame: Frame, at: number) {
    if (this.ended || at < this.startedAt) return;
    if (frame.grams === null) { // só status: não traz peso, mas "em movimento" reinicia a estabilidade
      if (frame.stable === false && this.last) this.stableSince = at;
      return;
    }
    this.frames += 1;
    const signed = frame.negative ? -frame.grams : frame.grams;
    const drifted = this.last === null || Math.abs(signed - this.reference) > this.o.toleranceGrams;
    if (drifted) {
      this.reference = signed;
      this.stableSince = at;
    } else if (frame.stable === false) this.stableSince = at;
    this.last = { grams: frame.grams, negative: frame.negative, stable: frame.stable, at };
  }

  snapshot(now: number): WeighSnapshot {
    const l = this.last;
    const grams = l ? (l.negative ? -l.grams : l.grams) : null;
    const base = { sessionId: this.id, grams, tareGrams: this.o.tareGrams, netGrams: grams === null ? null : grams - this.o.tareGrams };
    const out = (state: WeighState, message: string, extra: Partial<WeighSnapshot> = {}): WeighSnapshot =>
      ({ ...base, state, message, deviceStable: false, canConfirm: false, ...extra });
    if (this.ended) return out(this.ended, this.ended === "confirmed" ? "Peso confirmado." : "Pesagem cancelada.");
    if (!l) return out("waiting", "Aguardando leitura da balança.");
    // Balança contínua que emudeceu: o último peso não é mais confiável. Envio único (≤ 2 quadros, por tecla) é válido.
    if (this.frames > 2 && now - l.at > this.o.silenceMs) return out("no_response", "A balança parou de transmitir.");
    if (l.negative) return out("invalid", "Peso negativo: verifique o prato e a tara.");
    if (base.netGrams! <= 0) return out("invalid", "Peso zerado: coloque o produto na balança.");
    if (l.stable === false || this.stableSince === null || now - this.stableSince < this.o.settleMs) return out("unstable", "Aguardando o peso estabilizar.");
    return out("valid", "Peso estável.", { canConfirm: true, deviceStable: l.stable === true });
  }

  /** Confirma UMA vez. Lança se o peso não puder ser usado. */
  confirm(now: number): number {
    const s = this.snapshot(now);
    if (!s.canConfirm) throw new Error(s.message);
    this.ended = "confirmed";
    return s.netGrams!;
  }

  /** A conexão caiu: o que foi lido antes não vale mais. */
  reset() {
    this.last = null;
    this.stableSince = null;
    this.frames = 0;
  }

  cancel() { this.ended ??= "cancelled"; }
}
