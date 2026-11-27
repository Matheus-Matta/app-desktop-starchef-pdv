/** Cupom → bytes ESC/POS, com as mesmas convenções da v3 (`pdv_desktop/.../escpos_codec.dart`). Puro. */
import type { PrinterSettings } from "../../../shared/printer.ts";

const EXTRA: Record<string, string> = { "Æ": "AE", "æ": "ae", "ß": "ss", "ª": "a", "º": "o", " ": " ", "·": "-", "×": "x", "–": "-", "—": "-", "‘": "'", "’": "'", "“": '"', "”": '"', "…": "...", "€": "EUR" };

/** Só ASCII: as térmicas em uso não renderizam acento. Controle (ESC, GS…) vindo de cadastro é descartado. */
export function ascii(text: string): number[] {
  const out: number[] = [];
  for (const ch of text.normalize("NFD")) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x20 && c <= 0x7e) out.push(c);
    else if (c >= 0x0300 && c <= 0x036f) continue;
    else if (EXTRA[ch]) out.push(...[...EXTRA[ch]!].map((x) => x.charCodeAt(0)));
    else if (c > 0x9f) out.push(0x3f);
  }
  return out;
}

export function drawerPulse(p: Pick<PrinterSettings, "drawerPin" | "drawerOnMs" | "drawerOffMs">): number[] {
  const steps = (ms: number) => Math.min(255, Math.max(1, Math.floor(ms / 2)));
  return [0x1b, 0x70, p.drawerPin === 5 ? 1 : 0, steps(p.drawerOnMs), steps(p.drawerOffMs)];
}

export function qrCode(data: string): number[] {
  const bytes = [...Buffer.from(data.trim(), "utf8")];
  if (bytes.length === 0 || bytes.length > 700) return [];
  const n = bytes.length + 3;
  return [0x0a, 0x1b, 0x61, 1, 0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0, 0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, 6, 0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31,
    0x1d, 0x28, 0x6b, n & 0xff, n >> 8, 0x31, 0x50, 0x30, ...bytes, 0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30, 0x0a, 0x1b, 0x61, 0];
}

/** `qr` sai depois do texto; a gaveta, depois do corte e no mesmo trabalho. */
export function ticket(text: string, p: PrinterSettings, o: { qr?: string | null; openDrawer?: boolean } = {}): Uint8Array {
  const out: number[] = [0x1b, 0x40, 0x1b, 0x74, 2, 0x1b, 0x32, 0x1d, 0x4c, 8, 0];
  let first = true;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    out.push(0x1b, 0x21, first || /^TOTAL/i.test(trimmed) ? 0x10 : 0, ...ascii(line), 0x0a);
    if (trimmed) first = false;
  }
  out.push(0x1b, 0x21, 0);
  if (o.qr) out.push(...qrCode(o.qr));
  out.push(0x0a, 0x0a, 0x1b, 0x32, 0x1b, 0x64, 7);
  if (p.cut) out.push(0x1d, 0x56, 0);
  if (o.openDrawer) out.push(...drawerPulse(p));
  return Uint8Array.from(out);
}
