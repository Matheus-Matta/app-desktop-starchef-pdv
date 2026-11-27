/** O que o cliente vê. A tela manda números; os textos são montados aqui. */
import { brl, formatQty } from "./money.ts";
import type { Unit } from "./sale.ts";

export type DisplayState = {
  store: string; item: { description: string; qtyMilli: number; unit: Unit; totalCents: number } | null;
  totalCents: number; remainingCents: number; changeCents: number; phase: "idle" | "sale" | "payment" | "done";
};
export type DisplayText = { store: string; item: string; detail: string; label: string; value: string; extra: string };

export function parseDisplay(raw: unknown): DisplayState {
  const v = (raw ?? {}) as Record<string, unknown>;
  const text = (x: unknown) => (typeof x === "string" ? x.slice(0, 120) : ""), int = (x: unknown) => (Number.isSafeInteger(x) && (x as number) >= 0 ? (x as number) : 0);
  const i = v.item as Record<string, unknown> | null | undefined;
  return { store: text(v.store), totalCents: int(v.totalCents), remainingCents: int(v.remainingCents), changeCents: int(v.changeCents),
    phase: v.phase === "sale" || v.phase === "payment" || v.phase === "done" ? v.phase : "idle",
    item: i && typeof i === "object" ? { description: text(i.description), qtyMilli: int(i.qtyMilli), unit: i.unit === "KG" ? "KG" : "UN", totalCents: int(i.totalCents) } : null };
}

export function displayText(s: DisplayState): DisplayText {
  const blank = { store: s.store, item: "", detail: "", label: "", value: "", extra: "" };
  if (s.phase === "idle") return { ...blank, item: "Seja bem-vindo" };
  if (s.phase === "done") return { ...blank, item: "Obrigado pela preferência", label: s.changeCents ? "Troco" : "Total pago", value: brl(s.changeCents || s.totalCents) };
  if (s.phase === "payment") return { ...blank, label: s.changeCents ? "Troco" : s.remainingCents ? "A pagar" : "Total", value: brl(s.changeCents || s.remainingCents || s.totalCents), extra: `Total ${brl(s.totalCents)}` };
  const item = s.item ? { item: s.item.description, detail: `${formatQty(s.item.qtyMilli, s.item.unit)} ${s.item.unit} — ${brl(s.item.totalCents)}` } : {};
  return { ...blank, ...item, label: "Total", value: brl(s.totalCents) };
}
