/**
 * Protocolos de balança, portados de `starchef` release/v3.0.0 (`pdv_desktop/lib/core/hardware/scale/scale_protocol.dart`).
 * Peso em GRAMAS inteiros (o Flutter usa double em kg). Modelo novo exige homologação física.
 */
export type Frame = {
  /** Gramas, sempre ≥ 0 (o sinal fica em `negative`). null = o quadro só trouxe status, SEM peso. */
  grams: number | null;
  negative: boolean;
  /** Estabilidade informada pelo equipamento; null = o protocolo não informa. */
  stable: boolean | null;
  raw: string;
};

/** 8N1 em todas as famílias: com 2 stop bits a Urano não entrega quadro nenhum (corrigido na v3 do Flutter). */
export type SerialOptions = { dataBits: 8; parity: "none"; stopBits: 1 };

export type ScaleProtocol = {
  id: "generic" | "toledo" | "filizola" | "urano";
  label: string;
  /** Bytes que pedem uma pesagem (modo ativo). */
  request: number[];
  serial: SerialOptions;
  parse(frame: string): Omit<Frame, "raw"> | null;
};

/** "1.250" / "1,25" em kg → gramas, sem passar por ponto flutuante (meio para cima na 4ª casa). */
export function kgToGrams(text: string): number {
  const [int = "0", frac = ""] = text.replace(",", ".").split(".");
  const four = (frac + "0000").slice(0, 4);
  return Number(int) * 1000 + Math.floor((Number(four) + 5) / 10);
}

const NUMBER = /\d+(?:[.,]\d+)?/;
const hasSeparator = (s: string) => /[.,]/.test(s);
/** Dígitos sem separador = três casas implícitas (gramas). */
const implied = (digits: string) => (hasSeparator(digits) ? kgToGrams(digits) : Number(digits));
const unitValue = (digits: string, unit: string | undefined) =>
  unit?.toLowerCase() === "g" ? Math.round(Number(digits.replace(",", "."))) : kgToGrams(digits);

const SERIAL: SerialOptions = { dataBits: 8, parity: "none", stopBits: 1 };
const ENQ = 0x05;

/** Urano: abaixo de 100 g o campo chega mil vezes maior, sem avisar. Nenhuma balança de loja pesa mais de 1 t. */
const uranoScale = (grams: number) => (grams > 1_000_000 ? Math.floor((grams + 500) / 1000) : grams);

export const PROTOCOLS: Record<ScaleProtocol["id"], ScaleProtocol> = {
  generic: {
    id: "generic", label: "Genérico (numérico contínuo)", request: [ENQ], serial: SERIAL,
    parse(frame) {
      const last = [...frame.matchAll(/-?\d+(?:[.,]\d+)?/g)].at(-1)?.[0];
      if (!last) return null;
      const negative = last.startsWith("-");
      const digits = last.replace("-", "");
      // Sem separador e acima de 100: o equipamento transmite gramas (mesma heurística do Flutter).
      const grams = !hasSeparator(digits) && Number(digits) > 100 ? Number(digits) : kgToGrams(digits);
      return { grams, negative, stable: null };
    },
  },
  toledo: {
    id: "toledo", label: "Toledo (Prix / 9091 / PRT2)", request: [ENQ], serial: SERIAL,
    parse(frame) {
      const digits = NUMBER.exec(frame)?.[0];
      return digits ? { grams: implied(digits), negative: frame.trim().startsWith("-"), stable: !/[I?M]/.test(frame) } : null;
    },
  },
  filizola: {
    id: "filizola", label: "Filizola (CS / MF)", request: [ENQ], serial: SERIAL,
    parse(frame) {
      const digits = NUMBER.exec(frame)?.[0];
      const up = frame.toUpperCase();
      return digits ? { grams: implied(digits), negative: frame.includes("-"), stable: /[UM]/.test(up) ? false : up.includes("S") ? true : null } : null;
    },
  },
  urano: {
    id: "urano", label: "Urano (UDC / POP-S)", request: [ENQ], serial: SERIAL,
    parse(frame) {
      const up = frame.toUpperCase();
      const at = up.indexOf("PESO:");
      if (at >= 0) {
        const m = /(-?)(\d+(?:[.,]\d+)?)\s*(kg|g)?/i.exec(frame.slice(at + 5));
        // O "S" de "PESO" não conta como estável (no Flutter contava: todo quadro virava estável).
        const rest = up.slice(0, at) + up.slice(at + 5);
        return m ? { grams: uranoScale(unitValue(m[2]!, m[3])), negative: m[1] === "-", stable: rest.includes("*") ? true : null } : null;
      }
      const m = /([+-]?)\s*(\d+(?:[.,]\d+)?)\s*(kg|g)?/i.exec(frame);
      // Só dígitos, sem unidade, é o quadro contínuo da linha UDC: três casas implícitas (002845 = 2,845 kg).
      return m ? { grams: uranoScale(m[3] ? unitValue(m[2]!, m[3]) : implied(m[2]!)), negative: m[1] === "-", stable: /[IM]/.test(up) ? false : null } : null;
    },
  },
};

/** Aceita o valor do Flutter (`toledo`) e o do cadastro do backend (`toledo_prt2`). */
export function protocolFor(id: string | null | undefined): ScaleProtocol {
  const key = (id ?? "").trim().toLowerCase();
  if (key === "toledo_prt2" || key === "toledo_prix") return PROTOCOLS.toledo;
  return Object.hasOwn(PROTOCOLS, key) ? PROTOCOLS[key as ScaleProtocol["id"]] : PROTOCOLS.generic;
}

const STX = 0x02, ETX = 0x03, LF = 0x0a, CR = 0x0d, ESC = 0x1b, MAX_FRAME = 64;

/** Remonta quadros a partir de bytes fragmentados. */
export class FrameDecoder {
  private buffer = "";
  private readonly protocol: ScaleProtocol;
  constructor(protocol: ScaleProtocol) { this.protocol = protocol; }

  reset() { this.buffer = ""; }

  decode(bytes: Iterable<number>): Frame[] {
    const out: Frame[] = [];
    for (const b of bytes) {
      if (b === ETX || b === LF || b === CR || b === ESC) this.flush(out);
      else if (b === STX) this.buffer = ""; // início novo descarta o quadro parcial
      else if (b >= 32 && b <= 126) {
        if (this.buffer.length >= MAX_FRAME) this.buffer = "";
        else this.buffer += String.fromCharCode(b);
      }
    }
    return out;
  }

  private flush(out: Frame[]) {
    const raw = this.buffer;
    this.buffer = "";
    if (!raw.trim()) return;
    const parsed = this.protocol.parse(raw);
    if (parsed) { out.push({ ...parsed, raw }); return; }
    const up = raw.toUpperCase();
    if (/[*S]/.test(up)) out.push({ grams: null, negative: false, stable: true, raw });
    else if (/[IMU]/.test(up)) out.push({ grams: null, negative: false, stable: false, raw });
  }
}
