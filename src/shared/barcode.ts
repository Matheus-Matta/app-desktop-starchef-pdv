/** Código lido → o que ele é. Formatos de etiqueta de balança são CONFIGURADOS: nenhum é presumido. */
export type LabelFormat = {
  /** Dígitos iniciais que identificam a etiqueta (ex.: "2"). */
  prefix: string;
  productDigits: number;
  valueDigits: number;
  kind: "weight" | "price";
  /** Último dígito é verificador EAN-13 e deve conferir. */
  checkDigit: boolean;
};

export type BarcodeSettings = { clipboard: boolean; labels: LabelFormat[]; /** Leitor em porta serial. */ reader?: { port: string; baudRate: number } };
export const BARCODE_DEFAULTS: BarcodeSettings = { clipboard: false, labels: [] };

export type ParsedCode =
  | { type: "plain"; code: string }
  | { type: "label"; productCode: string; grams: number | null; priceCents: number | null }
  | { type: "invalid"; reason: string };

export function ean13Ok(code: string): boolean {
  if (!/^\d{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}

export const labelLength = (f: LabelFormat) => f.prefix.length + f.productDigits + f.valueDigits + (f.checkDigit ? 1 : 0);

/** Código com cara de leitura: usado para aceitar conteúdo do clipboard e recusar texto qualquer. */
export const looksLikeCode = (text: string) => /^[0-9A-Za-z-]{3,32}$/.test(text) && /\d/.test(text);

export function parseCode(raw: string, labels: LabelFormat[]): ParsedCode {
  const code = raw.trim();
  for (const f of labels) {
    if (!/^\d+$/.test(code) || code.length !== labelLength(f) || !code.startsWith(f.prefix)) continue;
    if (f.checkDigit && !ean13Ok(code)) return { type: "invalid", reason: "Dígito verificador da etiqueta não confere." };
    const at = f.prefix.length + f.productDigits;
    const productCode = code.slice(f.prefix.length, at);
    const value = Number(code.slice(at, at + f.valueDigits));
    if (value <= 0) return { type: "invalid", reason: "Etiqueta com peso ou preço zerado." };
    return { type: "label", productCode, grams: f.kind === "weight" ? value : null, priceCents: f.kind === "price" ? value : null };
  }
  return { type: "plain", code };
}

/**
 * Etiqueta com preço total: peso (gramas) cujo valor dá o preço impresso. Se nenhum peso inteiro em gramas
 * der o preço exato, usa o de baixo e devolve a diferença como acréscimo (desconto exigiria gerente no StarChef).
 */
export function gramsFromPrice(priceCents: number, unitCents: number): { grams: number; adjustCents: number } | null {
  if (unitCents <= 0 || priceCents <= 0) return null;
  const value = (g: number) => Math.floor((unitCents * g + 500) / 1000);
  let grams = Math.max(1, Math.round((priceCents * 1000) / unitCents));
  while (grams > 1 && value(grams) > priceCents) grams -= 1;
  return { grams, adjustCents: priceCents - value(grams) };
}

export function parseBarcodeSettings(input: unknown): BarcodeSettings {
  if (typeof input !== "object" || input === null) return { ...BARCODE_DEFAULTS };
  const v = input as Record<string, unknown>;
  const bad = (why: string): never => { throw new TypeError(`Leitor: ${why}.`); };
  const list: unknown[] = Array.isArray(v.labels) ? v.labels : [];
  if (list.length > 10) bad("formatos demais");
  const labels = list.map((raw): LabelFormat => {
    const l = (raw ?? {}) as Record<string, unknown>;
    const n = (x: unknown): number => (Number.isSafeInteger(x) && (x as number) >= 1 && (x as number) <= 8 ? (x as number) : bad("quantidade de dígitos inválida"));
    if (typeof l.prefix !== "string" || !/^\d{1,4}$/.test(l.prefix)) bad("prefixo de etiqueta inválido");
    if (l.kind !== "weight" && l.kind !== "price") bad("tipo de etiqueta inválido");
    const f: LabelFormat = { prefix: l.prefix as string, productDigits: n(l.productDigits), valueDigits: n(l.valueDigits), kind: l.kind as "weight" | "price", checkDigit: l.checkDigit === true };
    if (f.checkDigit && labelLength(f) !== 13) bad("com dígito verificador a etiqueta precisa ter 13 dígitos (EAN-13)");
    return f;
  });
  if (v.reader == null) return { clipboard: v.clipboard === true, labels };
  const r = v.reader as Record<string, unknown>;
  if (typeof r.port !== "string" || !/^(COM\d{1,3}|\/dev\/[\w.-]+)$/.test(r.port)) bad("porta serial inválida");
  if (!Number.isSafeInteger(r.baudRate) || (r.baudRate as number) < 1200 || (r.baudRate as number) > 115200) bad("baud rate inválido");
  return { clipboard: v.clipboard === true, labels, reader: { port: r.port as string, baudRate: r.baudRate as number } };
}

/** Um evento físico que chega por dois canais (teclado e clipboard) conta uma vez; o mesmo canal NUNCA é deduplicado. */
export class ChannelDedup {
  private recent: { code: string; channel: string; at: number }[] = [];
  private readonly windowMs: number;
  constructor(windowMs = 400) { this.windowMs = windowMs; }

  accept(code: string, channel: string, at: number): boolean {
    this.recent = this.recent.filter((r) => at - r.at <= this.windowMs);
    const twin = this.recent.findIndex((r) => r.code === code && r.channel !== channel);
    if (twin >= 0) {
      this.recent.splice(twin, 1); // cada leitura de um canal anula no máximo UMA do outro
      return false;
    }
    this.recent.push({ code, channel, at });
    return true;
  }
}

/** Rajada de teclado: leitor digita muito mais rápido que uma pessoa. */
export class BurstDetector {
  private chars = "";
  private lastAt = -Infinity;
  private readonly maxGapMs: number;
  private readonly minLength: number;
  constructor(maxGapMs = 35, minLength = 3) {
    this.maxGapMs = maxGapMs;
    this.minLength = minLength;
  }

  /** Devolve true se este caractere COMEÇA uma sequência nova. */
  char(c: string, at: number): boolean {
    const fresh = at - this.lastAt > this.maxGapMs;
    this.chars = fresh ? c : this.chars + c;
    this.lastAt = at;
    return fresh;
  }

  /** Enter/Tab: devolve o código se a sequência foi uma rajada de leitor. */
  end(at: number): string | null {
    const code = this.chars;
    const ok = at - this.lastAt <= this.maxGapMs * 2 && code.length >= this.minLength;
    this.chars = "";
    this.lastAt = -Infinity;
    return ok ? code : null;
  }
}
