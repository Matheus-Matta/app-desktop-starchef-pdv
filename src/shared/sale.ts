/**
 * Domínio da venda do PDV: funções puras e imutáveis (sem React, sem Electron).
 * A tela e o processo principal usam a mesma conta; o principal refaz tudo antes de gravar.
 */
import { brl, type Cents, lineTotal, type Milli, percentOf } from "./money.ts";

export type Unit = "UN" | "KG";
export type PayMethod = "cash" | "pix" | "credit" | "debit" | "voucher";

export type ItemOptions = { variationIds: string[]; addonIds: string[]; note: string };
export const NO_OPTIONS: ItemOptions = { variationIds: [], addonIds: [], note: "" };
type Configurable = { description: string; unitCents: Cents; variations: { id: string; name: string; deltaCents: Cents }[]; addons: { id: string; name: string; priceCents: Cents }[] };

/** Preço e descrição com as escolhas. Mesma conta do StarChef: preço + variações + adicionais, por unidade. */
export function configure<T extends Configurable>(product: T, o: ItemOptions): { description: string; unitCents: Cents } {
  const v = product.variations.filter((x) => o.variationIds.includes(x.id)), a = product.addons.filter((x) => o.addonIds.includes(x.id));
  const extra = [...v.map((x) => x.name), ...a.map((x) => `+${x.name}`)].join(", ");
  return { description: `${product.description}${extra ? ` (${extra})` : ""}`.slice(0, 180),
    unitCents: product.unitCents + v.reduce((s, x) => s + x.deltaCents, 0) + a.reduce((s, x) => s + x.priceCents, 0) };
}

export type SaleItem = {
  id: string;
  /** id do produto no backend. null só em rascunho antigo, de antes do catálogo. */
  productId: string | null;
  seq: number;
  code: string;
  description: string;
  unit: Unit;
  qtyMilli: Milli;
  unitCents: Cents;
  discountCents: Cents;
  surchargeCents: Cents;
  cancelled: boolean;
  /** Por que o item foi cancelado (obrigatório ao cancelar na tela). */
  cancelReason?: string;
  options: ItemOptions | null;
  /** Anotação de comanda sendo cobrada: quantidade e opções são as do StarChef. */
  command?: { id: string; itemId: string; label: string };
};

/** Cliente da venda: no balcão, retirada ou entrega. Sem isto é balcão sem cliente. */
/** Endereço do cliente por partes (para a nota fiscal da entrega). */
export type Address = { street: string; number: string; complement: string; district: string; city: string; state: string; zip: string; reference: string };
export type Service = { kind: "counter" | "takeaway" | "delivery"; customerId: string; customerName: string; addressId: string | null; addressText: string; phone?: string; address?: Address };

/**
 * O cliente escolhido vira o cliente da venda. Entrega: o endereço escolhido. Balcão e retirada: o endereço principal
 * vai junto só para a nota fiscal (a venda continua presencial e sem endereço de entrega).
 */
export function customerService(kind: Service["kind"], c: { id: string; name: string; phone: string; addresses: ({ id: string; text: string; parts?: Address } & Partial<Address>)[] }, chosen?: { id: string; text: string; parts?: Address } & Partial<Address>): Service {
  const a = chosen ?? c.addresses[0];
  const parts: Address | undefined = a?.parts ?? (a?.street ? { street: a.street, number: a.number ?? "", complement: a.complement ?? "", district: a.district ?? "", city: a.city ?? "", state: (a.state ?? "").toUpperCase(), zip: a.zip ?? "", reference: a.reference ?? "" } : undefined);
  const delivery = kind === "delivery" && !!a;
  return { kind, customerId: c.id, customerName: c.name.trim().slice(0, 180) || c.phone || "Cliente", addressId: delivery ? a.id : null, addressText: delivery ? a.text : "", ...(c.phone ? { phone: c.phone } : {}), ...(parts ? { address: parts } : {}) };
}

export type Payment = { id: string; method: PayMethod; amountCents: Cents; /** NSU ou referência. */ reference?: string; /** Cobrança TEF (src/main/tef). */ tefId?: string };

export type Sale = {
  id: string;
  items: SaleItem[];
  payments: Payment[];
  /** CPF/CNPJ na nota (sem máscara) ou null. */
  document: string | null;
  customerName: string | null;
  lastItemId: string | null;
  service?: Service;
  /** Taxa de serviço da loja (centésimos de %: 10% = 1000). `on` = o cliente aceitou pagar. */
  fee?: { bp: number; on: boolean };
  /** Liberação da senha do restaurante para o desconto (o processo principal confere ao concluir). */
  approval?: string;
  /** Cupom conferido no StarChef. `key` = a venda que ele conferiu (couponKey): mudou, confere de novo. */
  coupon?: Coupon;
  /** Quanto de cada item já saiu nas impressoras dos setores ("Enviar para os setores"), em milésimos, pelo id do item. */
  kitchen?: Record<string, number>;
  /** Quando foi guardada (suspensa ou enviada aos setores): é o rascunho na lista de pedidos (F2). */
  parkedAt?: string;
  /** Pedido de mesa (sem comanda): o id da venda é o do pedido no StarChef; `guests` = pessoas sentadas. */
  table?: TableRef;
};
export type TableRef = { id: string; number: string; guests: number };

/** Item do pedido de mesa que já foi à cozinha: o StarChef já o conhece, então quantidade e escolhas não mudam mais. */
export const sentToTable = (s: Sale, id: string) => !!s.table && (s.kitchen?.[id] ?? 0) > 0;

/**
 * O que falta mandar aos setores: o que entrou ou aumentou desde o último envio (`add`) e o que, já enviado, foi
 * cancelado ou diminuiu (`remove`, cupom de cancelamento). Item de comanda vai pela rodada da comanda.
 */
export function kitchenPending(s: Sale): { add: { item: SaleItem; qtyMilli: number }[]; remove: { item: SaleItem; qtyMilli: number }[] } {
  const sent = s.kitchen ?? {}, add: { item: SaleItem; qtyMilli: number }[] = [], remove: { item: SaleItem; qtyMilli: number }[] = [];
  for (const item of s.items) {
    if (item.command || !item.productId) continue;
    const now = item.cancelled ? 0 : item.qtyMilli, before = sent[item.id] ?? 0;
    if (now > before) add.push({ item, qtyMilli: now - before });
    else if (now < before) remove.push({ item, qtyMilli: before - now });
  }
  return { add, remove };
}
/** Depois de mandar: tudo o que está na venda conta como enviado. */
export function markKitchen(s: Sale): Sale {
  const kitchen: Record<string, number> = {};
  for (const i of s.items) if (!i.command && i.productId && !i.cancelled) kitchen[i.id] = i.qtyMilli;
  return { ...s, kitchen };
}

export type Coupon = { code: string; cents: Cents; name: string; key: string };

export type Totals = {
  count: number;
  subtotal: Cents;
  discounts: Cents;
  /** Desconto do cupom (à parte: não pede senha; o StarChef refaz a conta ao receber). */
  coupon: Cents;
  /** Acréscimos dos itens MAIS a taxa de serviço. */
  surcharges: Cents;
  fee: Cents;
  total: Cents;
  paid: Cents;
  remaining: Cents;
  change: Cents;
};

export const newSale = (id: string): Sale => ({ id, items: [], payments: [], document: null, customerName: null, lastItemId: null });

export const grossOf = (item: SaleItem): Cents => lineTotal(item.unitCents, item.qtyMilli);
export const netOf = (item: SaleItem): Cents => Math.max(0, grossOf(item) - item.discountCents + item.surchargeCents);

export function totals(sale: Sale): Totals {
  let subtotal = 0, discounts = 0, surcharges = 0, count = 0;
  for (const item of sale.items) {
    if (item.cancelled) continue;
    count += 1;
    subtotal += grossOf(item);
    discounts += item.discountCents;
    surcharges += item.surchargeCents;
  }
  // Como no StarChef: percentual sobre o subtotal, sem descontar o desconto.
  const fee = sale.fee?.on ? percentOf(subtotal, sale.fee.bp) : 0;
  surcharges += fee;
  const coupon = sale.coupon ? Math.min(sale.coupon.cents, Math.max(0, subtotal - discounts)) : 0;
  const total = Math.max(0, subtotal - discounts - coupon + surcharges);
  const paid = sale.payments.reduce((sum, p) => sum + p.amountCents, 0);
  const cash = sale.payments.filter((p) => p.method === "cash").reduce((sum, p) => sum + p.amountCents, 0);
  const remaining = Math.max(0, total - paid);
  // O que passou do total volta como troco (da gaveta). Só de outra forma que não dinheiro se a loja deixar: `addPayment`.
  const change = paid > total ? paid - total : 0;
  return { count, subtotal, discounts, coupon, surcharges, fee, total, paid, remaining, change };
}

/** O que o cupom conferiu: subtotal, desconto, CPF, atendimento e produtos. Mudou, o valor dele pode ser outro. */
export function couponKey(sale: Sale): string {
  const live = sale.items.filter((i) => !i.cancelled);
  const sum = (f: (i: SaleItem) => number) => live.reduce((a, i) => a + f(i), 0);
  return [sum(grossOf), sum((i) => i.discountCents), sale.document ?? "", sale.service?.kind ?? "counter", [...new Set(live.map((i) => i.productId ?? ""))].sort().join(",")].join("|");
}

export function setCoupon(sale: Sale, coupon: Omit<Coupon, "key"> | null): Sale {
  const { coupon: _old, ...rest } = sale;
  return coupon ? { ...rest, coupon: { ...coupon, key: couponKey(sale) } } : rest;
}

export type NewItem = Pick<SaleItem, "productId" | "code" | "description" | "unit" | "unitCents"> & { qtyMilli?: Milli; options?: ItemOptions | null; command?: SaleItem["command"] };

const sameOptions = (a: ItemOptions | null, b: ItemOptions | null) => JSON.stringify(a ?? NO_OPTIONS) === JSON.stringify(b ?? NO_OPTIONS);

/**
 * O mesmo produto de novo soma na linha que já existe (mesmo preço, mesmas escolhas, por unidade, sem desconto nem acréscimo).
 * Ficam em linhas próprias: produto por peso (cada pesagem é uma), item de comanda, linha com desconto/acréscimo e a linha da mesa que já foi à cozinha.
 * `lastItemId` aponta a linha que recebeu a quantidade.
 */
export function addItem(sale: Sale, input: NewItem, id: string): Sale {
  if (!Number.isInteger(input.unitCents) || input.unitCents < 0) throw new RangeError("Preço inválido.");
  const qtyMilli = input.qtyMilli ?? 1000;
  if (!Number.isInteger(qtyMilli) || qtyMilli <= 0) throw new RangeError("Quantidade inválida.");
  if (sale.payments.length > 0) throw new Error("Venda com pagamento lançado: remova os pagamentos para alterar itens.");
  if (input.command && sale.items.some((i) => !i.cancelled && i.command?.itemId === input.command!.itemId)) throw new Error("Este item da comanda já está na venda.");
  const same = input.unit === "UN" && !input.command && input.productId
    ? sale.items.find((i) => !i.cancelled && !i.command && i.unit === "UN" && i.productId === input.productId && i.unitCents === input.unitCents && i.description === input.description
      && i.discountCents === 0 && i.surchargeCents === 0 && sameOptions(i.options, input.options ?? null) && !sentToTable(sale, i.id))
    : undefined;
  if (same) return { ...sale, items: sale.items.map((i) => (i === same ? { ...i, qtyMilli: i.qtyMilli + qtyMilli } : i)), lastItemId: same.id };
  const seq = sale.items.reduce((max, i) => Math.max(max, i.seq), 0) + 1;
  const item: SaleItem = { id, productId: input.productId, seq, code: input.code, description: input.description, unit: input.unit, qtyMilli,
    unitCents: input.unitCents, discountCents: 0, surchargeCents: 0, cancelled: false, options: input.options ?? null, ...(input.command ? { command: input.command } : {}) };
  return { ...sale, items: [...sale.items, item], lastItemId: id };
}

function mapItem(sale: Sale, id: string, fn: (item: SaleItem) => SaleItem): Sale {
  if (sale.payments.length > 0) throw new Error("Venda com pagamento lançado: remova os pagamentos para alterar itens.");
  const found = sale.items.find((i) => i.id === id);
  if (!found || found.cancelled) throw new Error("Item inexistente ou já cancelado.");
  return { ...sale, items: sale.items.map((i) => (i.id === id ? fn(i) : i)) };
}

/** Tira a linha da venda (desfazer o item que acabou de passar, Esc). Não é cancelamento: a linha nunca foi cobrada. */
export function removeItem(sale: Sale, id: string): Sale {
  if (sale.payments.length > 0) throw new Error("Venda com pagamento lançado: remova os pagamentos para alterar itens.");
  const items = sale.items.filter((i) => i.id !== id);
  const live = items.filter((i) => !i.cancelled);
  return { ...sale, items, lastItemId: sale.lastItemId === id ? live[live.length - 1]?.id ?? null : sale.lastItemId };
}

export function cancelItem(sale: Sale, id: string, reason?: string): Sale {
  const next = mapItem(sale, id, (i) => ({ ...i, cancelled: true, ...(reason?.trim() ? { cancelReason: reason.trim().slice(0, 200) } : {}) }));
  return next.table || next.items.some((i) => i.command && !i.cancelled) ? next : setFee(next, null); // sem comanda nem mesa não há taxa
}

export function setFee(sale: Sale, fee: Sale["fee"] | null): Sale {
  if (sale.payments.length > 0) throw new Error("Venda com pagamento lançado: remova os pagamentos para mudar a taxa.");
  const { fee: _old, ...rest } = sale;
  return fee && fee.bp > 0 ? { ...rest, fee } : rest;
}

export function setQuantity(sale: Sale, id: string, qtyMilli: Milli): Sale {
  if (!Number.isInteger(qtyMilli) || qtyMilli <= 0) throw new RangeError("Quantidade inválida.");
  if (sentToTable(sale, id)) throw new Error("Este item da mesa já foi para a cozinha: cancele e lance de novo.");
  return mapItem(sale, id, (i) => {
    if (i.command) throw new Error("Item de comanda: altere na própria comanda.");
    const next = { ...i, qtyMilli };
    return { ...next, discountCents: Math.min(next.discountCents, grossOf(next)) };
  });
}

/** Troca as escolhas de um item já lançado (preço e descrição vêm de `configure`). */
export function setOptions(sale: Sale, id: string, o: { options: ItemOptions; description: string; unitCents: Cents }): Sale {
  if (!Number.isInteger(o.unitCents) || o.unitCents < 0) throw new RangeError("Preço inválido.");
  if (sentToTable(sale, id)) throw new Error("Este item da mesa já foi para a cozinha: cancele e lance de novo.");
  // Na venda do balcão vale o mesmo: o cupom já impresso não muda, e a cozinha faria o sabor (ou a observação) antigo.
  if ((sale.kitchen?.[id] ?? 0) > 0) throw new Error("Este item já foi para a cozinha: cancele e lance de novo.");
  return mapItem(sale, id, (i) => {
    if (i.command) throw new Error("Item de comanda: altere na própria comanda.");
    const next = { ...i, ...o };
    return { ...next, discountCents: Math.min(next.discountCents, grossOf(next)) };
  });
}

/** O que o cadastro de agora diz do produto de um item: null = saiu do cadastro (desativado, apagado). */
export type CatalogEntry = (Configurable & { unit: Unit }) | null;

/**
 * Cadastro mudou no StarChef com a venda aberta: o item fica com o preço de agora (o StarChef recalcula ao receber e
 * recusaria a venda pelo total velho). O que não dá para trocar sozinho (unidade virou peso, produto saiu) só é avisado.
 * Com pagamento lançado nada muda: só o aviso. Item de comanda segue o StarChef. Devolve a venda e as mensagens.
 */
export function reprice(sale: Sale, lookup: (productId: string) => CatalogEntry | undefined): { sale: Sale; changes: string[] } {
  const changes: string[] = [];
  const brl = (c: Cents) => `R$ ${(c / 100).toFixed(2).replace(".", ",")}`;
  const locked = sale.payments.length > 0;
  const items = sale.items.map((i) => {
    if (i.cancelled || i.command || !i.productId) return i;
    const p = lookup(i.productId);
    if (p === undefined) return i; // não consultado
    if (p === null) { changes.push(`${i.description} saiu do cadastro: cancele o item.`); return i; }
    if (p.unit !== i.unit) { changes.push(`${i.description} agora é vendido ${p.unit === "KG" ? "por peso" : "por unidade"}: cancele e lance de novo.`); return i; }
    const unitCents = configure(p, i.options ?? NO_OPTIONS).unitCents;
    if (unitCents === i.unitCents) return i;
    changes.push(`${i.description}: ${brl(i.unitCents)} → ${brl(unitCents)}${locked ? " (remova os pagamentos para atualizar)" : ""}.`);
    if (locked) return i;
    const next = { ...i, unitCents };
    return { ...next, discountCents: Math.min(next.discountCents, grossOf(next)) };
  });
  return { sale: locked ? sale : { ...sale, items }, changes };
}

export function setDiscount(sale: Sale, id: string, discountCents: Cents): Sale {
  return mapItem(sale, id, (i) => {
    if (!Number.isInteger(discountCents) || discountCents < 0 || discountCents > grossOf(i)) throw new RangeError("Desconto inválido.");
    return { ...i, discountCents };
  });
}

export function setSurcharge(sale: Sale, id: string, surchargeCents: Cents): Sale {
  return mapItem(sale, id, (i) => {
    if (!Number.isInteger(surchargeCents) || surchargeCents < 0) throw new RangeError("Acréscimo inválido.");
    return { ...i, surchargeCents };
  });
}

/**
 * `nonCashChange`: "Permitir troco em cartão, PIX e voucher" da loja — o excedente sai da gaveta como troco. Cobrança
 * integrada (TEF) nunca passa do restante: o cartão é cobrado do valor digitado.
 */
export function addPayment(sale: Sale, method: PayMethod, amountCents: Cents, id: string, reference = "", tefId?: string, nonCashChange = false): Sale {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new RangeError("Valor de pagamento inválido.");
  const t = totals(sale);
  if (t.count === 0) throw new Error("Venda sem itens.");
  if (t.remaining === 0 && sale.payments.length > 0) throw new RangeError("A venda já está paga.");
  if (method !== "cash" && amountCents > t.remaining) {
    if (tefId) throw new RangeError("Pagamento integrado não pode exceder o valor restante.");
    if (!nonCashChange) throw new RangeError(`Este restaurante dá troco só em dinheiro: receba no máximo ${brl(t.remaining)}.`);
  }
  return { ...sale, payments: [...sale.payments, { id, method, amountCents, ...(method !== "cash" && reference.trim() ? { reference: reference.trim().slice(0, 60) } : {}), ...(tefId ? { tefId } : {}) }] };
}

export const removePayment = (sale: Sale, id: string): Sale => ({ ...sale, payments: sale.payments.filter((p) => p.id !== id) });

export const setDocument = (sale: Sale, digits: string | null): Sale => ({ ...sale, document: digits });

export const setService = (sale: Sale, service: Service | null): Sale => {
  if (sale.table && service) throw new Error("Conta de mesa não leva cliente de entrega ou retirada.");
  const { service: _old, ...rest } = sale;
  return service ? { ...rest, service, customerName: service.customerName } : { ...rest, customerName: null };
};

export const canFinalize = (sale: Sale): boolean => {
  const t = totals(sale);
  return t.count > 0 && t.remaining === 0 && sale.payments.length > 0;
};

/** Só o que identifica: CPF com 11 dígitos ou CNPJ com 14 posições (desde 2026, as 12 primeiras podem ser letras). */
export const cleanDocument = (raw: string): string => raw.toUpperCase().replace(/[^0-9A-Z]/g, "");

/** Dígitos verificadores. No CNPJ a letra vale ASCII − 48, como a Receita define; para números é a conta de sempre. */
export function validDocument(raw: string): boolean {
  const d = cleanDocument(raw);
  if (/^(.)\1+$/.test(d)) return false;
  const check = (len: number, weights: number[]) => {
    const sum = weights.reduce((s, w, i) => s + (d.charCodeAt(i) - 48) * w, 0);
    const r = sum % 11;
    return Number(d[len]) === (r < 2 ? 0 : 11 - r);
  };
  if (/^\d{11}$/.test(d)) return check(9, [10, 9, 8, 7, 6, 5, 4, 3, 2]) && check(10, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  if (/^[0-9A-Z]{12}\d{2}$/.test(d)) return check(12, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) && check(13, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return false;
}

export function parseOptions(raw: unknown): ItemOptions {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const ids = (v: unknown) => {
    if (!Array.isArray(v) || v.length > 30 || v.some((x) => typeof x !== "string" || x.length > 64)) throw new TypeError("Venda inválida: opções");
    return v as string[];
  };
  return { variationIds: ids(o.variationIds), addonIds: ids(o.addonIds), note: typeof o.note === "string" ? o.note.slice(0, 500) : "" };
}

/** Valida um valor desconhecido (vindo do renderer ou do disco) e devolve um `Sale` íntegro, ou lança. */
export function parseSale(input: unknown): Sale {
  const bad = (why: string): never => { throw new TypeError(`Venda inválida: ${why}`); };
  const o = (v: unknown, what: string): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(what));
  const str = (v: unknown, what: string, max = 200): string => (typeof v === "string" && v.length > 0 && v.length <= max ? v : bad(what));
  const int = (v: unknown, what: string, min = 0): number => (Number.isSafeInteger(v) && (v as number) >= min ? (v as number) : bad(what));
  const root = o(input, "formato");
  const rawItems: unknown[] = Array.isArray(root.items) ? root.items : bad("itens");
  const rawPayments: unknown[] = Array.isArray(root.payments) ? root.payments : bad("pagamentos");
  if (rawItems.length > 500 || rawPayments.length > 50) bad("tamanho");
  const seen = new Set<number>();
  const items: SaleItem[] = rawItems.map((raw) => {
    const i = o(raw, "item");
    const seq = int(i.seq, "seq", 1);
    if (seen.has(seq)) bad("seq repetido");
    seen.add(seq);
    if (i.unit !== "UN" && i.unit !== "KG") bad("unidade");
    if (typeof i.cancelled !== "boolean") bad("cancelled");
    const item: SaleItem = { id: str(i.id, "id"), productId: i.productId == null ? null : str(i.productId, "produto", 64), seq, code: str(i.code, "código", 60), description: str(i.description, "descrição", 180),
      unit: i.unit as Unit, qtyMilli: int(i.qtyMilli, "quantidade", 1), unitCents: int(i.unitCents, "preço"),
      discountCents: int(i.discountCents, "desconto"), surchargeCents: int(i.surchargeCents, "acréscimo"), cancelled: i.cancelled as boolean, options: i.options == null ? null : parseOptions(i.options) };
    if (typeof i.cancelReason === "string" && i.cancelReason) item.cancelReason = i.cancelReason.slice(0, 200);
    if (i.command != null) {
      const c = o(i.command, "comanda");
      item.command = { id: str(c.id, "comanda", 64), itemId: str(c.itemId, "comanda", 64), label: str(c.label, "comanda", 40) };
    }
    if (item.discountCents > grossOf(item)) bad("desconto maior que o item");
    return item;
  });
  const payments: Payment[] = rawPayments.map((raw) => {
    const p = o(raw, "pagamento");
    if (!["cash", "pix", "credit", "debit", "voucher"].includes(p.method as string)) bad("forma de pagamento");
    return { id: str(p.id, "id"), method: p.method as PayMethod, amountCents: int(p.amountCents, "valor", 1), ...(p.reference == null ? {} : { reference: str(p.reference, "referência", 60) }), ...(p.tefId == null ? {} : { tefId: str(p.tefId, "TEF", 64) }) };
  });
  const doc = root.document;
  if (doc !== null && !(typeof doc === "string" && /^\d{11}$|^[0-9A-Z]{12}\d{2}$/.test(doc))) bad("documento");
  const name = root.customerName;
  if (name !== null && typeof name !== "string") bad("cliente");
  const last = root.lastItemId;
  if (last !== null && typeof last !== "string") bad("lastItemId");
  const charged = items.filter((i) => !i.cancelled && i.command).map((i) => i.command!.itemId);
  if (new Set(charged).size !== charged.length) bad("item de comanda repetido");
  let service: Service | undefined;
  if (root.service != null) {
    const s = o(root.service, "atendimento");
    if (s.kind !== "counter" && s.kind !== "takeaway" && s.kind !== "delivery") bad("atendimento");
    service = { kind: s.kind as Service["kind"], customerId: str(s.customerId, "cliente", 64), customerName: str(s.customerName, "cliente", 180), addressId: s.addressId == null ? null : str(s.addressId, "endereço", 64), addressText: typeof s.addressText === "string" ? s.addressText.slice(0, 200) : "" };
    if (typeof s.phone === "string" && s.phone) service.phone = s.phone.slice(0, 32);
    if (s.address != null) {
      const a = o(s.address, "endereço"), t = (k: string, n: number) => (typeof a[k] === "string" ? (a[k] as string).slice(0, n) : "");
      service.address = { street: t("street", 180), number: t("number", 20), complement: t("complement", 120), district: t("district", 120), city: t("city", 120), state: t("state", 2), zip: t("zip", 16), reference: t("reference", 255) };
    }
    if (service.kind === "delivery" && !service.addressId) bad("entrega sem endereço");
  }
  let fee: Sale["fee"];
  if (root.fee != null) {
    const x = o(root.fee, "taxa");
    if (typeof x.on !== "boolean" || int(x.bp, "taxa", 1) > 10_000) bad("taxa");
    fee = { bp: x.bp as number, on: x.on === true };
  }
  const approval = typeof root.approval === "string" && /^[0-9a-f-]{36}$/.test(root.approval) ? root.approval : undefined;
  let coupon: Coupon | undefined;
  if (root.coupon != null) {
    const c = o(root.coupon, "cupom");
    coupon = { code: str(c.code, "cupom", 60), cents: int(c.cents, "cupom"), name: typeof c.name === "string" ? c.name.slice(0, 120) : "", key: typeof c.key === "string" ? c.key.slice(0, 4000) : "" };
  }
  let kitchen: Record<string, number> | undefined;
  if (root.kitchen != null) {
    const k = o(root.kitchen, "setores"), ids = new Set(items.map((i) => i.id));
    kitchen = {};
    for (const [itemId, q] of Object.entries(k)) if (ids.has(itemId)) kitchen[itemId] = int(q, "setores");
  }
  const parkedAt = typeof root.parkedAt === "string" && !Number.isNaN(Date.parse(root.parkedAt)) ? root.parkedAt.slice(0, 40) : undefined;
  let table: TableRef | undefined;
  if (root.table != null) {
    const t = o(root.table, "mesa");
    table = { id: str(t.id, "mesa", 64), number: str(t.number, "mesa", 40), guests: Number.isSafeInteger(t.guests) && (t.guests as number) >= 0 && (t.guests as number) <= 99 ? (t.guests as number) : bad("pessoas") };
    if (service) bad("mesa com entrega/retirada");
  }
  return { id: str(root.id, "id"), ...(parkedAt ? { parkedAt } : {}), ...(table ? { table } : {}), ...(service ? { service } : {}), ...(fee ? { fee } : {}), ...(approval ? { approval } : {}), ...(coupon ? { coupon } : {}), ...(kitchen ? { kitchen } : {}), items, payments, document: doc as string | null, customerName: (name as string | null) ?? null, lastItemId: (last as string | null) ?? null };
}
