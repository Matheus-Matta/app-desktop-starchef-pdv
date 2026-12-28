/**
 * Balança Rápida: a pesagem entra na comanda pela MESMA fila dos lançamentos (`command.items`). O id do item é o MESMO
 * que o StarChef dá à anotação da pesagem (`pesagem_por_uuid.id_da_anotacao`, uuid5 do id da pesagem): a venda que cobra
 * o prato, o cancelamento e a rodada da cozinha citam o item que existe lá. Assim cancelar, mandar à cozinha, a F9 e a cópia da comanda sem rede funcionam como para qualquer item; só
 * o envio muda: vai a `POST /scales/{id}/checkout-command/` (histórico da balança no StarChef), ver `sync/commercial.ts`.
 * A etiqueta com o número da comanda sai aqui, na hora: é ela que impede o prato de cair na comanda de outro cliente.
 */
import { createHash } from "node:crypto";

import type { QuickScaleInfo } from "../../shared/ipc.ts";
import { brl, formatQty, lineTotal } from "../../shared/money.ts";
import { configure, type ItemOptions, parseOptions } from "../../shared/sale.ts";
import { ApiError, type ApiClient, OfflineError, SessionExpired } from "../backend/api.ts";
import { getProduct } from "../backend/catalog.ts";
import { loadReference } from "../backend/reference.ts";
import type { Handle } from "../database/index.ts";
import { assertOpenForLaunch, type Ctx, findCommand } from "./commands.ts";
import { audit, DomainError, enqueue, nowIso, type Q } from "./common.ts";

/** O que vai junto do item na fila: para onde a pesagem é registrada no StarChef. `id`: o da pesagem (o da leitura lá). */
export type WeighingPayload = { id: string; scale: string | null; code: string; grams: number; tareGrams: number };

/** Espaço dos ids calculados da pesagem no StarChef (`apps/printers/pesagem_por_uuid.py`). Não muda nunca. */
const PESAGEM_NS = "8c3e5a17-2b9d-4f61-a0c4-7d1e9b3f5a62";

/** UUID versão 5 (RFC 4122), igual ao `uuid.uuid5` do Python. */
export function uuid5(namespace: string, name: string): string {
  const b = createHash("sha1").update(Buffer.from(namespace.replace(/-/g, ""), "hex")).update(name, "utf8").digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** O id da anotação que a pesagem vira no StarChef. */
export const weighingItemId = (weighingId: string) => uuid5(PESAGEM_NS, `pesagem:${weighingId.toLowerCase()}`);

/** Espaço dos ids dos extras (bebida, sobremesa...) lançados com o prato: calculados da pesagem, como o dela. */
const EXTRAS_NS = "3f6b2c1e-9a47-4d0b-8e25-c71f4a9d6b08";
/** O id do extra `n` da pesagem: lançar de novo a mesma pesagem (resposta perdida) não duplica os extras. */
export const extraItemId = (weighingId: string, n: number) => uuid5(EXTRAS_NS, `extra:${weighingId.toLowerCase()}:${n}`);
/** Extras por prato: mais do que isto não é um cliente do self-service. */
const MAX_EXTRAS = 30;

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

/** Um extra tocado no cardápio da estação: produto por unidade, quantidade e as escolhas (variação, adicionais, observação). */
export type ExtraInput = { productId?: unknown; quantity?: unknown; options?: unknown };
/** `auto`: comanda automática (sem cartão): o StarChef escolhe a comanda; `code` é ignorado. */
export type WeighInput = { weighingId: unknown; code: unknown; grams: unknown; tareGrams?: unknown; productId: unknown; extras?: unknown; auto?: unknown };
type Extra = { id: string; productId: string; description: string; unit: "UN"; qtyMilli: number; unitCents: number; note: string; options: ItemOptions | null };

/** Os extras como itens de comanda. Preço e descrição saem do catálogo daqui (nunca da tela), como em `commands.launch`. */
function extrasOf(h: Handle, weighingId: string, raw: unknown): Extra[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_EXTRAS) throw new DomainError(`No máximo ${MAX_EXTRAS} extras por prato.`);
  return (raw as ExtraInput[]).map((x, n) => {
    const p = getProduct(h, typeof x?.productId === "string" ? x.productId : "");
    if (!p) throw new DomainError("Um dos extras não está mais no catálogo. Sincronize e escolha de novo.");
    if (p.unit !== "UN") throw new DomainError(`${p.description} é vendido por quilo: não entra como extra.`);
    const quantity = x.quantity;
    if (!Number.isSafeInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 99) throw new DomainError(`Quantidade inválida de ${p.description}.`);
    const o = x.options == null ? null : parseOptions(x.options);
    if (p.requiresVariation && !o?.variationIds.length) throw new DomainError(`${p.description} exige variação.`);
    const chosen = o ? configure(p, o) : { description: p.description, unitCents: p.unitCents };
    if (chosen.unitCents < 0) throw new DomainError(`O preço de ${p.description} ficaria negativo.`);
    return { id: extraItemId(weighingId, n), productId: p.id, description: chosen.description, unit: "UN", qtyMilli: (quantity as number) * 1000, unitCents: chosen.unitCents, note: o?.note ?? "", options: o };
  });
}
export type Weighed = { command: string; label: string; duplicate: boolean };

/** Lança a pesagem na comanda lida. A mesma pesagem de novo não cria outro item. */
/** `online`: o StarChef de verdade (a fila usa `c`, que pode ser só local); a comanda automática pergunta a ele. */
export async function weighInto(c: Ctx, input: WeighInput, scaleId: string | null, online: ApiClient = c.api): Promise<Weighed> {
  const weighingId = typeof input.weighingId === "string" && UUID.test(input.weighingId) ? input.weighingId.toLowerCase() : null;
  if (!weighingId) throw new DomainError("Pesagem sem identificação. Pese de novo.");
  const grams = input.grams, tare = Number.isSafeInteger(input.tareGrams) ? Math.min(Math.max(input.tareGrams as number, 0), MAX_GRAMS) : 0; // leitura estranha da balança não vai ao StarChef
  if (!Number.isSafeInteger(grams) || (grams as number) <= 0 || (grams as number) > MAX_GRAMS) throw new DomainError("Peso inválido. Pese de novo.");
  const p = getProduct(c.h, typeof input.productId === "string" ? input.productId : "");
  if (!p || p.unit !== "KG") throw new DomainError("Escolha o produto por quilo desta pesagem.");
  const extras = extrasOf(c.h, weighingId, input.extras);
  const itemId = weighingItemId(weighingId);
  const auto = input.auto === true;
  if (auto) {
    // A mesma pesagem de novo (resposta perdida): já está na fila, com a comanda que o StarChef escolheu.
    const queued = c.h.raw.prepare("SELECT json_extract(payload,'$.weighing.code') code FROM sync_outbox WHERE event_type='command.items' AND created_at >= ? AND json_extract(payload,'$.item.id')=?")
      .get(new Date(Date.now() - 86_400_000).toISOString(), itemId) as { code: string | null } | undefined;
    if (queued) return { command: queued.code ?? "", label: "", duplicate: true };
  }
  const cmd = auto ? await autoCommand(online, scaleId, { id: weighingId, grams: grams as number, tareGrams: tare, productId: p.id }) : await findCommand(c, input.code);
  const label = cmd.number || cmd.code;
  // Em qualquer comanda (o mesmo prato não entra em duas), mas só no último dia: a mesma pesagem volta dentro do prazo do
  // cartão (10 min no máximo). Sem o recorte, cada prato lia todos os lançamentos de comanda da fila (300 ms com um ano
  // de loja neste PC, perto de 1 s num PC de caixa, com o caixa parado).
  const had = c.h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='command.items' AND created_at >= ? AND json_extract(payload,'$.item.id')=?")
    .get(new Date(Date.now() - 86_400_000).toISOString(), itemId);
  if (had) return { command: label, label: "", duplicate: true }; // reenvio do que já entrou: responde já lançado
  if (!auto) assertOpenForLaunch(c.h, cmd.id); // o cliente desta comanda está pagando: um prato NOVO não entra na conta dele agora (a automática é uma livre)
  const item = { id: itemId, productId: p.id, description: p.description, unit: "KG" as const, qtyMilli: grams as number, unitCents: p.unitCents, note: "", options: null };
  const weighing: WeighingPayload = { id: weighingId, scale: scaleId, code: cmd.code || cmd.number, grams: grams as number, tareGrams: tare };
  c.h.db.transaction((tx) => {
    enqueue(tx as unknown as Q, { eventType: "command.items", entityType: "command", entityId: cmd.id, operatorId: c.operatorId, payload: { item, weighing } });
    // Os extras logo depois do prato, na mesma transação: entram todos ou nenhum, e vão ao StarChef como qualquer lançamento.
    for (const x of extras) enqueue(tx as unknown as Q, { eventType: "command.items", entityType: "command", entityId: cmd.id, operatorId: c.operatorId, payload: { item: x } });
    const more = extras.length ? ` · + ${extras.length} ${extras.length === 1 ? "extra" : "extras"}` : "";
    audit(tx as unknown as Q, "scale.weighing", "command_item", itemId, `${label} · ${formatQty(grams as number, "KG")} kg · ${p.description}${more}`.slice(0, 200), c.operatorId);
  });
  return { command: label, label: weighingLabel({ command: label, description: p.description, grams: grams as number, unitCents: p.unitCents, at: new Date(nowIso()), extras, marks: markTitles(c.h) }), duplicate: false };
}

/**
 * Comanda automática (como no PDV antigo): o StarChef escolhe a PRÓXIMA comanda livre numa fila única de todas as
 * balanças da loja (`fila_da_comanda.py`: nunca duas pesagens no mesmo número) e já lança o prato nela. Precisa do
 * StarChef na hora: sem ele, esta passagem pede o cartão. Depois o prato entra na fila daqui como qualquer pesagem, com
 * o número escolhido: o envio dela repete o mesmo id da pesagem, que o StarChef reconhece (não lança de novo).
 */
async function autoCommand(api: ApiClient, scaleId: string | null, w: { id: string; grams: number; tareGrams: number; productId: string }): Promise<{ id: string; number: string; code: string }> {
  if (!scaleId) throw new DomainError("A comanda automática precisa da balança cadastrada no StarChef (F8 › Equipamentos). Passe o cartão da comanda.");
  let r: unknown;
  try {
    r = await api.request("POST", `/scales/${scaleId}/checkout-command/`, { comanda_automatica: true, id: w.id, weight_kg: (w.grams / 1000).toFixed(3), tare_kg: (w.tareGrams / 1000).toFixed(3),
      weighed_product: w.productId, print: false }, undefined);
  } catch (e) {
    if (e instanceof OfflineError || e instanceof SessionExpired) throw new DomainError("Sem conexão com o StarChef: a comanda automática precisa dele. Passe o cartão da comanda.");
    if (e instanceof ApiError && [403, 404, 405].includes(e.status)) throw new DomainError("Esta balança não está no StarChef (ou o perfil não opera balança): passe o cartão da comanda.");
    if (e instanceof ApiError) throw new DomainError(e.message);
    throw e;
  }
  const x = (r as { command?: { id?: unknown; number?: unknown; code?: unknown } } | null)?.command;
  const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
  if (!x || !s(x.id) || !(s(x.number) || s(x.code))) throw new DomainError("O StarChef não disse a comanda escolhida. Passe o cartão da comanda.");
  return { id: s(x.id), number: s(x.number), code: s(x.code) };
}

/** A etiqueta que o cliente leva ao caixa: o número da comanda em destaque, peso, preço do kg e total. */
/**
 * As "Linhas da comanda" da loja já resolvidas: o nome de cada produto (do catálogo daqui) ou título, na ordem do
 * cadastro, e null para cada linha em branco (essas saem no fim, como no StarChef). Produto que saiu do cardápio some
 * do papel em silêncio: a pesagem não falha por causa do cadastro de uma bebida.
 */
export function markTitles(h: Handle): (string | null)[] {
  const lines = loadReference(h).commandLines ?? [];
  if (!lines.length) return [];
  const ids = lines.flatMap((l) => (l.kind === "product" ? [l.productId] : []));
  const names = new Map(ids.length ? (h.raw.prepare(`SELECT id, name FROM products WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: string; name: string }[]).map((r) => [r.id, r.name]) : []);
  const titles = lines.flatMap((l) => (l.kind === "text" ? [l.name] : l.kind === "product" && names.has(l.productId) ? [names.get(l.productId)!] : []));
  return [...titles, ...lines.filter((l) => l.kind === "blank").map(() => null)];
}

/** A lista para marcar à mão, na largura da etiqueta (32): "Coca-Cola    ____ [  ] [  ] [  ]", com uma linha vazia entre elas. */
function markBlock(marks: (string | null)[]): string[] {
  const boxes = "[  ] [  ] [  ]", nameW = 12, write = "_".repeat(32 - nameW - boxes.length - 2);
  const cut = (t: string) => { const x = t.replace(/\s+/g, " ").trim(); return x.length <= nameW ? x : `${x.slice(0, nameW - 1).trimEnd()}.`; };
  const rows = marks.map((t) => (t === null ? `${"_".repeat(32 - boxes.length - 1)} ${boxes}` : `${cut(t).padEnd(nameW)} ${write} ${boxes}`));
  return rows.flatMap((r, i) => (i ? ["", r] : [r]));
}

export function weighingLabel(o: { command: string; description: string; grams: number; unitCents: number; at: Date; extras?: { description: string; qtyMilli: number; unitCents: number }[]; marks?: (string | null)[] }): string {
  const when = `${o.at.toLocaleDateString("pt-BR")} ${o.at.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
  const plate = lineTotal(o.unitCents, o.grams), extras = o.extras ?? [];
  const total = extras.reduce((t, x) => t + lineTotal(x.unitCents, x.qtyMilli), plate);
  // "2x Refrigerante lata     R$ 12,00": a descrição corta para o valor caber na linha de 32
  const line = (left: string, right: string) => `${left.slice(0, Math.max(1, 31 - right.length)).padEnd(32 - right.length)}${right}`;
  return [
    "             PESAGEM",
    "-".repeat(32),
    `COMANDA ${o.command}`,
    o.description,
    `Peso                 ${formatQty(o.grams, "KG")} kg`,
    `Preco do kg          ${brl(o.unitCents)}`,
    ...(extras.length ? [`Prato                ${brl(plate)}`, ...extras.map((x) => line(`${x.qtyMilli / 1000}x ${x.description}`, brl(lineTotal(x.unitCents, x.qtyMilli))))] : []),
    `TOTAL                ${brl(total)}`,
    "-".repeat(32),
    ...(o.marks?.length ? [...markBlock(o.marks), "-".repeat(32)] : []),
    when,
    "Apresente no caixa com a comanda.",
  ].join("\n");
}

/** Corpo do `checkout-command` (o StarChef refaz o preço pelo cadastro dele e grava a leitura da balança). */
export function checkoutBody(item: { id: string; productId: string }, w: WeighingPayload) {
  return { command_code: w.code, weight_kg: (w.grams / 1000).toFixed(3), tare_kg: (w.tareGrams / 1000).toFixed(3), id: w.id, weighed_product: item.productId,
    // A etiqueta já saiu aqui: o StarChef não cria outra (e não recusa a pesagem por falta de impressora lá).
    print: false };
}
