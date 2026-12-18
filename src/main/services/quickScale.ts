/**
 * Balança Rápida: a pesagem entra na comanda pela MESMA fila dos lançamentos (`command.items`), com o id da pesagem como
 * id do item. Assim cancelar, mandar à cozinha, a F9 e a cópia da comanda sem rede funcionam como para qualquer item; só
 * o envio muda: vai a `POST /scales/{id}/checkout-command/` (histórico da balança no StarChef), ver `sync/commercial.ts`.
 * A etiqueta com o número da comanda sai aqui, na hora: é ela que impede o prato de cair na comanda de outro cliente.
 */
import type { QuickScaleInfo } from "../../shared/ipc.ts";
import { brl, formatQty, lineTotal } from "../../shared/money.ts";
import { getProduct } from "../backend/catalog.ts";
import { loadReference } from "../backend/reference.ts";
import type { Handle } from "../database/index.ts";
import { type Ctx, findCommand } from "./commands.ts";
import { audit, DomainError, enqueue, nowIso, type Q } from "./common.ts";

/** O que vai junto do item na fila: para onde a pesagem é registrada no StarChef. */
export type WeighingPayload = { scale: string | null; code: string; grams: number; tareGrams: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Acima disto não é prato (balança de bancada de self-service vai a 15 kg ou 30 kg). */
const MAX_GRAMS = 30_000;

/** A estação: balança deste PC, produto por quilo, tempos da loja e os produtos por quilo para escolher. */
export function quickScaleInfo(h: Handle, scaleId: string | null): QuickScaleInfo {
  const ref = loadReference(h), scale = scaleId ? ref.scales.find((s) => s.id === scaleId) : undefined;
  const kg = h.raw.prepare("SELECT id, name, unit_cents c FROM products WHERE unit='KG' ORDER BY name LIMIT 200").all() as { id: string; name: string; c: number }[];
  const products = kg.map((p) => ({ id: p.id, description: p.name, unitCents: p.c }));
  return { scaleId: scale?.id ?? null, scaleName: scale?.name ?? "", productId: scale?.productId && products.some((p) => p.id === scale.productId) ? scale.productId : null, products,
    commandTimeoutS: ref.quickScale?.commandTimeoutS ?? 45, stabilityS: ref.quickScale?.stabilityS ?? 3 };
}

export type WeighInput = { weighingId: unknown; code: unknown; grams: unknown; tareGrams?: unknown; productId: unknown };
export type Weighed = { command: string; label: string; duplicate: boolean };

/** Lança a pesagem na comanda lida. A mesma pesagem de novo não cria outro item. */
export async function weighInto(c: Ctx, input: WeighInput, scaleId: string | null): Promise<Weighed> {
  const weighingId = typeof input.weighingId === "string" && UUID.test(input.weighingId) ? input.weighingId : null;
  if (!weighingId) throw new DomainError("Pesagem sem identificação. Pese de novo.");
  const grams = input.grams, tare = Number.isSafeInteger(input.tareGrams) ? (input.tareGrams as number) : 0;
  if (!Number.isSafeInteger(grams) || (grams as number) <= 0 || (grams as number) > MAX_GRAMS) throw new DomainError("Peso inválido. Pese de novo.");
  const p = getProduct(c.h, typeof input.productId === "string" ? input.productId : "");
  if (!p || p.unit !== "KG") throw new DomainError("Escolha o produto por quilo desta pesagem.");
  const cmd = await findCommand(c, input.code);
  const label = cmd.number || cmd.code;
  const had = c.h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='command.items' AND json_extract(payload,'$.item.id')=?").get(weighingId);
  if (had) return { command: label, label: "", duplicate: true };
  const item = { id: weighingId, productId: p.id, description: p.description, unit: "KG" as const, qtyMilli: grams as number, unitCents: p.unitCents, note: "", options: null };
  const weighing: WeighingPayload = { scale: scaleId, code: cmd.code || cmd.number, grams: grams as number, tareGrams: tare };
  c.h.db.transaction((tx) => {
    enqueue(tx as unknown as Q, { eventType: "command.items", entityType: "command", entityId: cmd.id, operatorId: c.operatorId, payload: { item, weighing } });
    audit(tx as unknown as Q, "scale.weighing", "command_item", weighingId, `${label} · ${formatQty(grams as number, "KG")} kg · ${p.description}`.slice(0, 200), c.operatorId);
  });
  return { command: label, label: weighingLabel({ command: label, description: p.description, grams: grams as number, unitCents: p.unitCents, at: new Date(nowIso()) }), duplicate: false };
}

/** A etiqueta que o cliente leva ao caixa: o número da comanda em destaque, peso, preço do kg e total. */
export function weighingLabel(o: { command: string; description: string; grams: number; unitCents: number; at: Date }): string {
  const when = `${o.at.toLocaleDateString("pt-BR")} ${o.at.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
  return [
    "             PESAGEM",
    "-".repeat(32),
    `COMANDA ${o.command}`,
    o.description,
    `Peso                 ${formatQty(o.grams, "KG")} kg`,
    `Preco do kg          ${brl(o.unitCents)}`,
    `TOTAL                ${brl(lineTotal(o.unitCents, o.grams))}`,
    "-".repeat(32),
    when,
    "Apresente no caixa com a comanda.",
  ].join("\n");
}

/** Corpo do `checkout-command` (o StarChef refaz o preço pelo cadastro dele e grava a leitura da balança). */
export function checkoutBody(item: { id: string; productId: string }, w: WeighingPayload) {
  return { command_code: w.code, weight_kg: (w.grams / 1000).toFixed(3), tare_kg: (w.tareGrams / 1000).toFixed(3), id: item.id, weighed_product: item.productId,
    // A etiqueta já saiu aqui: o StarChef não cria outra (e não recusa a pesagem por falta de impressora lá).
    print: false };
}
