/**
 * Dinheiro e quantidade SEM ponto flutuante.
 *
 * - Dinheiro: centavos inteiros (`Cents`).
 * - Quantidade/peso: milésimos inteiros (`Milli`): 1 UN = 1000; 0,450 kg = 450.
 *
 * Arredondamento monetário: meio para cima (half-up), em valores não negativos.
 */
export type Cents = number;
export type Milli = number;

/** unitário (centavos) × quantidade (milésimos) → centavos, half-up. 6990 × 450 = 3146 (R$ 31,46). */
export function lineTotal(unitCents: Cents, qtyMilli: Milli): Cents {
  return Math.floor((unitCents * qtyMilli + 500) / 1000);
}

/** Percentual com 2 casas (1050 = 10,50%) sobre centavos, half-up. */
export function percentOf(cents: Cents, basisPoints: number): Cents {
  return Math.floor((cents * basisPoints + 5000) / 10000);
}

export const brl = (cents: Cents) =>
  (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

export const formatQty = (qtyMilli: Milli, unit: "UN" | "KG") =>
  unit === "KG" ? (qtyMilli / 1000).toLocaleString("pt-BR", { minimumFractionDigits: 3, maximumFractionDigits: 3 })
                : (qtyMilli / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 3 });

/** Parte de quem paga agora, com `people` pessoas ainda por pagar. Refeita a cada pagamento, a soma fecha no centavo. */
export function splitPart(remaining: Cents, people: number): Cents {
  return Number.isSafeInteger(people) && people > 1 ? Math.ceil(remaining / people) : remaining;
}

/**
 * "12,50" | "12.50" | "1.234,50" | "1.234" → centavos. Com vírgula, o ponto é de milhar; sem vírgula, um ponto só com 1
 * ou 2 casas depois é decimal (o teclado numérico digita ponto: "12.50" virava R$ 1.250,00). null se inválido ou negativo.
 */
export function parseMoney(text: string): Cents | null {
  const raw = text.trim().replace(/^R\$\s*/, "");
  // Ponto fora do lugar (".50", "1.2.3", "12.3456") não é valor nenhum: tirar os pontos fazia de ".50" R$ 50,00.
  if (!/^(\d+([.,]\d{1,2})?|\d{1,3}(\.\d{3})+(,\d{1,2})?)$/.test(raw)) return null;
  const t = /^\d+\.\d{1,2}$/.test(raw) ? raw : raw.replace(/\./g, "").replace(",", ".");
  const [int = "0", frac = ""] = t.split(".");
  return Number(int) * 100 + Number(frac.padEnd(2, "0"));
}

/** "2" | "0,450" | "1.5" → milésimos. Retorna null se inválido ou ≤ 0. */
export function parseQty(text: string): Milli | null {
  const t = text.trim().replace(",", ".");
  if (!/^\d+(\.\d{1,3})?$/.test(t)) return null;
  const [int = "0", frac = ""] = t.split(".");
  const value = Number(int) * 1000 + Number(frac.padEnd(3, "0"));
  return value > 0 ? value : null;
}
