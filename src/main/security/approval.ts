/**
 * Senha do restaurante ("senha de ações do caixa" no StarChef). O servidor entrega só o HASH do Django
 * (`pbkdf2_sha256$iterações$sal$base64`), guardado no cofre: a conferência vale sem rede, como no pdv_desktop.
 * Conferida, a senha vira uma LIBERAÇÃO de uso único, presa a uma operação. A tela só guarda o número da liberação.
 */
import { createHmac, pbkdf2, randomUUID, timingSafeEqual } from "node:crypto";

/** Confere a senha contra o hash do Django. Formato desconhecido ou vazio: nunca confere. */
export function verifyDjangoHash(password: string, encoded: string): Promise<boolean> {
  const [algo, iter, salt, expected] = encoded.split("$");
  const n = Number(iter);
  if (!password || algo !== "pbkdf2_sha256" || !salt || !expected || !Number.isSafeInteger(n) || n <= 0 || n > 5_000_000) return Promise.resolve(false);
  return new Promise((ok) => pbkdf2(password, salt, n, 32, "sha256", (e, key) => {
    if (e) return ok(false);
    const want = Buffer.from(expected, "base64");
    ok(want.length === key.length && timingSafeEqual(want, key));
  }));
}

export type Purpose = "discount" | "cancel-item" | "cancel-sale" | "cancel-order" | "cash";

/**
 * Prova de que este terminal conhece a senha do restaurante, para autorizar no StarChef uma operação de caixa feita sem rede:
 * HMAC-SHA256 do hash sobre `{id do caixa}:{nonce}` (o mesmo `_cash_password_proof` do backend). A senha nunca vai à fila.
 */
export const cashProof = (hash: string, remoteCashId: string, nonce: string) => createHmac("sha256", hash).update(`${remoteCashId}:${nonce}`).digest("hex");

/** Liberações vivas só na memória do processo. Reiniciar o app pede a senha de novo. */
export class Grants {
  private readonly live = new Map<string, { purpose: Purpose; password: string; at: number }>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  issue(purpose: Purpose, password: string): string {
    const id = randomUUID();
    this.live.set(id, { purpose, password, at: this.now() });
    for (const [k, g] of this.live) if (!this.fresh(g)) this.live.delete(k);
    return id;
  }

  /** Turno longo, mas não eterno: vencida também na hora de usar (a limpeza acima só roda quando outra é emitida). */
  private fresh(g: { at: number }) { return this.now() - g.at <= 12 * 3_600_000; }

  /** Usa a liberação (some depois). Devolve a senha, para o StarChef conferir de novo. */
  take(id: unknown, purpose: Purpose): string | null {
    const g = typeof id === "string" ? this.live.get(id) : undefined;
    if (!g || g.purpose !== purpose || !this.fresh(g)) return null;
    this.live.delete(id as string);
    return g.password;
  }

  /** Lê sem usar: quem chama só gasta a liberação (`take`) depois que a operação deu certo. */
  peek(id: unknown, purpose: Purpose): string | null {
    const g = typeof id === "string" ? this.live.get(id) : undefined;
    return g && g.purpose === purpose && this.fresh(g) ? g.password : null;
  }

  has(id: unknown, purpose: Purpose): boolean { return this.peek(id, purpose) !== null; }

  /** Entrou outro operador (ou outra loja): a senha que liberou algo para o anterior não vale para ele. */
  clear() { this.live.clear(); }
}
