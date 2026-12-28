/**
 * Balança Rápida (self-service por quilo): o cliente põe o prato, o peso estabiliza, ele passa o cartão da comanda e o
 * prato entra nela. Máquina pura (relógio e id injetados), sem balança, rede nem tela — a mesma do PDV antigo
 * (pdv_desktop/hands_free_machine.dart), com as mesmas regras:
 *
 * - só peso ESTÁVEL pelo tempo da loja (`quick_scale_stability_seconds`, a sessão da balança é quem mede) e acima do
 *   prato vazio vira pesagem; o preço do kg congela nessa hora;
 * - a comanda tem de ser lida no prazo da loja (`quick_scale_command_timeout_seconds`), um prazo só; passou, a pesagem é
 *   descartada e o prato é pesado de novo;
 * - cada pesagem tem um id próprio: lançar de novo a MESMA pesagem (resposta perdida, cartão lido duas vezes) não cria
 *   outro item; dois pratos de mesmo peso são duas pesagens;
 * - o prato que acabou de ser lançado e continua na balança NÃO é pesado de novo para o próximo cartão: fica retido até
 *   sair (zero ou outro peso) ou até o operador dizer que é outro prato ("Pesar de novo");
 * - a pesagem é do prato que está na balança: saiu (zero ou outro peso) antes do cartão, ou depois de um lançamento
 *   recusado, ela é descartada — o cartão do próximo cliente nunca leva o prato de quem foi embora. Recusado, o cartão
 *   pode ser lido de novo até o fim do prazo (com pelo menos `RETRY_MS` depois da recusa);
 * - comanda automática (`auto`): o peso parado vai direto ao lançamento, sem cartão nem prazo — o StarChef escolhe a
 *   próxima comanda livre. `askCard` faz UMA passagem pedir o cartão (o segundo prato do mesmo cliente); a automática que
 *   falha (sem rede, nenhuma livre) também passa a pedir o cartão nesta passagem, com o prazo inteiro.
 */
import { lineTotal } from "./money.ts";

export type QuickScaleState = "weight" | "command" | "launching" | "done" | "failed";
/** `ready`: a sessão da balança diz que o peso pode ser usado (estável pelo tempo da loja, balança conectada). */
export type QuickScaleSample = { netGrams: number | null; ready: boolean; at: number };
export type QuickScaleProduct = { id: string; description: string; unitCents: number };
export type Weighing = { id: string; grams: number; product: QuickScaleProduct; totalCents: number; at: number };

/** Abaixo disto o prato está vazio. */
export const EMPTY_GRAMS = 5;
/** Diferença que ainda é o mesmo prato (balança oscila uns gramas). */
export const SAME_PLATE_GRAMS = 10;
/** Depois de um lançamento recusado, o cliente tem pelo menos isto para passar o cartão de novo. */
export const RETRY_MS = 15_000;

/** Os tempos da loja, nos limites do StarChef: prazo de 10 a 600 s (padrão 45), estabilidade de 1 a 30 s (padrão 3). */
export function quickScaleTimes(commandTimeoutS: unknown, stabilityS: unknown): { commandTimeoutS: number; stabilityS: number } {
  const n = (v: unknown, fallback: number, min: number, max: number) => {
    const x = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
    return Number.isFinite(x) ? Math.min(max, Math.max(min, Math.round(x))) : fallback;
  };
  return { commandTimeoutS: n(commandTimeoutS, 45, 10, 600), stabilityS: n(stabilityS, 3, 1, 30) };
}

export class QuickScaleMachine {
  state: QuickScaleState = "weight";
  weighing: Weighing | null = null;
  /** Até quando a comanda pode ser lida (ms). */
  deadline: number | null = null;
  /** Comanda lida (e, lançado, a que recebeu o prato). */
  command: string | null = null;
  message = "";
  current: { grams: number | null; ready: boolean } = { grams: null, ready: false };
  /** Comanda automática, escolhida na estação. */
  auto = false;
  /** Na automática, esta passagem pede o cartão. Vale até o prato ser lançado ou descartado. */
  askCard = false;
  /** Peso do prato lançado que pode ainda estar na balança; enquanto ele aparecer, nada é pesado. */
  private retained: number | null = null;
  private removed = false;
  private readonly timeoutMs: number;
  private readonly newId: () => string;

  constructor(o: { commandTimeoutS: number; newId: () => string }) {
    this.timeoutMs = o.commandTimeoutS * 1000;
    this.newId = o.newId;
  }

  /** Esta passagem lança sozinha, na comanda que o StarChef escolher. */
  get autoNow(): boolean { return this.auto && !this.askCard; }

  /** F2 na automática: esta passagem pede o cartão (ou volta ao automático). Só antes do peso. */
  toggleAskCard() { if (this.auto && this.state === "weight") this.askCard = !this.askCard; }

  /** O prato lançado ainda está na balança: a tela mostra "Retire o prato" e o botão "Pesar de novo". */
  get holding(): boolean { return this.state === "weight" && this.retained !== null; }

  /** Uma leitura da balança. `product`: o produto por quilo desta pesagem (sem ele, nada é capturado). */
  sample(s: QuickScaleSample, product: QuickScaleProduct | null): boolean {
    const grams = s.netGrams ?? 0, empty = grams <= EMPTY_GRAMS;
    this.current = { grams: s.netGrams, ready: s.ready };
    if (this.weighing) this.removed = empty || Math.abs(grams - this.weighing.grams) > SAME_PLATE_GRAMS;
    // O prato desta pesagem saiu antes de entrar numa comanda (leitura sem peso, balança caindo, não conta).
    if ((this.state === "command" || this.state === "failed") && s.netGrams !== null && this.removed) {
      this.reset();
      this.message = "O prato saiu da balança antes do cartão: a pesagem foi descartada.";
    }
    if (this.state !== "weight") return false;
    if (this.retained !== null) {
      if (!empty && Math.abs(grams - this.retained) <= SAME_PLATE_GRAMS) return false; // o mesmo prato, ainda lá
      this.retained = null;
    }
    if (empty || !s.ready || !product) return false;
    this.weighing = { id: this.newId(), grams, product, totalCents: lineTotal(product.unitCents, grams), at: s.at };
    this.removed = false;
    this.message = "";
    if (this.autoNow) { // sem cartão: a tela lança já
      this.state = "launching";
      this.deadline = null;
      this.command = null;
      return true;
    }
    this.state = "command";
    this.deadline = s.at + this.timeoutMs;
    this.message = "";
    return true;
  }

  /** O relógio. Devolve true quando o prazo da comanda acabou agora (a pesagem foi descartada). */
  tick(now: number): boolean {
    if ((this.state !== "command" && this.state !== "failed") || this.deadline === null || now < this.deadline) return false;
    this.reset();
    this.message = "Tempo esgotado: o prato é pesado de novo. Passe o cartão logo depois do peso.";
    return true;
  }

  /** Segundos que faltam para ler a comanda. */
  remaining(now: number): number | null {
    return (this.state === "command" || this.state === "failed") && this.deadline !== null ? Math.max(0, Math.ceil((this.deadline - now) / 1000)) : null;
  }

  /** Cartão lido. true = lançar agora (a mesma pesagem, se for uma nova tentativa depois de falhar). */
  read(code: string): boolean {
    const c = code.trim();
    if (!c || this.autoNow || !this.weighing || (this.state !== "command" && this.state !== "failed")) return false;
    this.command = c;
    this.state = "launching";
    this.message = "";
    return true;
  }

  /** O prato entrou na comanda (`label`: o número que o cliente vê). */
  launched(label: string) {
    if (this.state !== "launching") return;
    this.command = label;
    this.state = "done";
  }

  /** Não entrou: a pesagem fica e o cartão pode ser lido de novo (recusa da comanda, por exemplo) até o fim do prazo. */
  failed(message: string, now: number) {
    if (this.state !== "launching") return;
    const auto = this.autoNow;
    this.state = "failed";
    // A automática não lançou: esta passagem pede o cartão, com o prazo inteiro (o cliente não estava com ele na mão).
    if (auto) this.askCard = true;
    this.deadline = auto ? now + this.timeoutMs : Math.max(this.deadline ?? 0, now + RETRY_MS);
    this.message = message;
    this.command = null;
    // O prato saiu durante o lançamento (balança que só manda o zero uma vez): não espera o cartão de ninguém.
    if (this.removed && this.current.grams !== null) {
      this.reset();
      this.message = `${message} O prato saiu da balança: a pesagem foi descartada.`;
    }
  }

  /** Depois do "lançado": volta a esperar peso, retendo o prato que ainda não saiu da balança. */
  next() {
    if (this.state !== "done") return;
    const still = this.weighing && !this.removed ? this.weighing.grams : null;
    this.reset();
    this.retained = still;
  }

  /** Automática que falhou: tenta de novo a MESMA pesagem (outra comanda livre pode ter aparecido), sem cartão. */
  retryAuto(): boolean {
    if (!this.auto || this.state !== "failed" || !this.weighing) return false;
    this.askCard = false;
    this.state = "launching";
    this.deadline = null;
    this.command = null;
    this.message = "";
    return true;
  }

  /** Esc: descarta a pesagem (não durante o lançamento). */
  cancel() {
    if (this.state === "launching") return;
    // Na automática o prato cancelado, ainda na balança, seria lançado na próxima leitura: fica retido até sair.
    const still = this.auto && this.weighing && !this.removed ? this.weighing.grams : null;
    this.reset();
    if (still !== null) this.retained = still;
  }

  /** O peso na balança é OUTRO prato, de peso igual ao lançado (balança que não manda o zero). */
  weighAgain() { this.retained = null; }

  private reset() {
    this.state = "weight";
    this.weighing = null;
    this.deadline = null;
    this.command = null;
    this.message = "";
    this.removed = false;
    this.askCard = false;
  }
}
