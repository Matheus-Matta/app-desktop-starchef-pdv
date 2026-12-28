/** Cadastros da loja que o terminal usa sem rede: caixas, formas de pagamento, impressoras e balanças (backend v3). */
import type { CommandLine, NfceMode, Reference, StationBusy } from "../../shared/ipc.ts";
import type { Handle } from "../database/index.ts";
import { nowIso } from "../services/common.ts";
import { type ApiClient, ApiError } from "./api.ts";
import { decimalToCents } from "./catalog.ts";
import { quickScaleTimes } from "../../shared/quickScale.ts";

export const EMPTY_REFERENCE: Reference = { stations: [], methods: [], printers: [], scales: [] };

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const int = (v: unknown, fallback: number) => (Number.isSafeInteger(v) ? (v as number) : fallback);

async function list(api: ApiClient, path: string): Promise<Record<string, unknown>[]> {
  const d = (await api.request("GET", `${path}${path.includes("?") ? "&" : "?"}page_size=100&is_active=true`)) as { results?: unknown };
  return (Array.isArray(d.results) ? d.results : []) as Record<string, unknown>[];
}

/** O último turno FECHADO do caixa (como o StarChef confere a abertura: o contado no fechamento é o fundo esperado). */
function lastCloseOf(s: Record<string, unknown>): { at: string; cents: number } | null {
  const done = (Array.isArray(s.recent_sessions) ? s.recent_sessions : []) as Record<string, unknown>[];
  const last = done.filter((x) => x && (x.status === "closed" || x.status === "closed_with_difference") && text(x.closed_at) && decimalToCents(x.actual_amount) !== null)
    .sort((a, b) => Date.parse(text(b.closed_at)) - Date.parse(text(a.closed_at)))[0];
  return last ? { at: text(last.closed_at), cents: decimalToCents(last.actual_amount)! } : null;
}

/** O turno aberto no StarChef por outro terminal. O deste terminal (mesma instalação) não bloqueia. */
function busyOf(s: Record<string, unknown>, installationId: string): StationBusy | null {
  const c = s.current_session as Record<string, unknown> | null | undefined;
  if (!c || typeof c !== "object") return null;
  if (installationId && text(c.opened_terminal_installation_id) === installationId) return null;
  return { operator: text(c.operator), terminal: text(c.opened_terminal_label), openedAt: text(c.opened_at) };
}

export async function fetchReference(api: ApiClient, restaurantId: string, userId: string, installationId = ""): Promise<Reference> {
  const here = (r: Record<string, unknown>) => r.restaurant === restaurantId && text(r.id) !== "";
  // Só os do restaurante vinculado ao login, já no pedido (o StarChef filtra) e conferidos aqui. Os caixas também: o
  // administrador de uma conta com várias lojas via os de todas, e só a primeira página (100) — os desta podiam ficar fora.
  const only = `?restaurant=${encodeURIComponent(restaurantId)}`;
  const [stations, methods, printers, scales] = await Promise.all([`/cash-stations/${only}`, `/payments/methods/${only}`, `/printers/${only}`, `/scales/${only}`].map((p) => list(api, p)));
  const store = (await api.request("GET", `/restaurants/${restaurantId}/`).catch((e: unknown) => {
    if (e instanceof ApiError) return {}; // perfil sem acesso ao cadastro: sem taxa automática
    throw e;
  })) as Record<string, unknown>;
  // Sem o campo (StarChef antigo ou perfil sem acesso ao cadastro): sempre, como era.
  const nfce: NfceMode = store.nfce_emission_mode === "on_print" || store.nfce_emission_mode === "never" ? store.nfce_emission_mode : "always";
  return {
    // a revisão do cadastro do restaurante aplicada aqui (relatório do terminal)
    ...(text(store.updated_at) ? { revision: text(store.updated_at) } : {}),
    establishment: { tradeName: text(store.trade_name), legalName: text(store.legal_name), cnpj: text(store.cnpj), ie: text(store.state_registration), phone: text(store.phone),
      address: text(store.address), city: text(store.city), state: text(store.state), zip: text(store.zip_code) },
    feeBp: Math.min(10_000, decimalToCents(store.default_service_fee_percent) ?? 0),
    closingToleranceCents: decimalToCents(store.cash_closing_tolerance) ?? 0,
    // Sem o campo (StarChef antigo ou perfil sem acesso ao cadastro): troco só em dinheiro, como era — lá nunca é recusado.
    nonCashChange: store.allow_change_on_non_cash === true,
    // Sem o campo (StarChef antigo ou perfil sem acesso ao cadastro): sem limite aqui; o StarChef ainda confere.
    maxCommandsPerTable: int(store.max_commands_per_table, 0),
    // Mesmos padrões do StarChef: recibo automático ligado, pergunta do DANFE desligada.
    // "Emitir ao confirmar a impressão" liga a pergunta: é ela que emite (o StarChef também garante isso no cadastro).
    printing: { autoReceipt: store.auto_print_receipt !== false, askDanfe: store.ask_print_danfe === true || nfce === "on_print", nfce },
    // Restaurante é o padrão (também para StarChef sem o campo e perfil sem acesso ao cadastro).
    layout: store.pdv_layout === "market" ? "market" : "restaurant",
    // O backend só abre caixa em que o operador está vinculado.
    stations: stations!.filter((s) => here(s) && Array.isArray(s.operators) && s.operators.map(String).includes(userId)).map((s) => ({ id: text(s.id), name: text(s.name), busy: busyOf(s, installationId), lastClose: lastCloseOf(s) })),
    methods: toMethods(methods!, restaurantId),
    printers: printers!.filter(here).map((p) => ({ id: text(p.id), name: text(p.name), connection: text(p.connection_type), driver: text(p.driver_type), endpoint: text(p.endpoint), sectorId: text(p.sector) || null, autoPrint: p.auto_print === true, host: text(p.host), port: int(p.port, 9100),
      drawerPin: int(p.cash_drawer_pin, 2) === 5 ? 5 : 2, drawerOnMs: int(p.cash_drawer_on_ms, 50), drawerOffMs: int(p.cash_drawer_off_ms, 500), baudRate: int((p.settings as Record<string, unknown> | null)?.baudrate, 9600) })),
    // `productId`: o produto por quilo da balança (Balança Rápida); sem ele, a estação pede para escolher.
    scales: scales!.filter(here).map((s) => ({ id: text(s.id), name: text(s.name), port: text(s.port), protocol: text(s.protocol), baudRate: int((s.settings as Record<string, unknown> | null)?.baudrate, 9600), productId: text(s.product) || null })),
    // Os tempos da Balança Rápida são da loja (iguais em todas as estações); sem o campo, os padrões do StarChef.
    quickScale: quickScaleTimes(store.quick_scale_command_timeout_seconds, store.quick_scale_stability_seconds),
    commandLines: commandLinesOf(store.linhas_da_comanda),
  };
}

/** `linhas_da_comanda` do StarChef (`apps/restaurants/linhas_da_comanda.py`): o que não for das três formas fica de fora. */
export function commandLinesOf(v: unknown): CommandLine[] {
  if (!Array.isArray(v)) return [];
  const out: CommandLine[] = [];
  for (const l of v.slice(0, 20) as Record<string, unknown>[]) {
    if (l?.tipo === "branco") out.push({ kind: "blank" });
    else if (l?.tipo === "texto" && text(l.nome)) out.push({ kind: "text", name: text(l.nome).replace(/\s+/g, " ").slice(0, 40) });
    else if (l?.tipo === "produto" && text(l.produto)) out.push({ kind: "product", productId: text(l.produto) });
  }
  return out;
}

const toMethods = (rows: Record<string, unknown>[], restaurantId: string): Reference["methods"] =>
  rows.filter((m) => m.restaurant === restaurantId && text(m.id) !== "").map((m) => ({ id: text(m.id), name: text(m.name), type: text(m.method_type), reference: m.requires_reference === true }));

/**
 * Só as formas de pagamento, de novo: a venda achou uma forma que não está no cadastro guardado (criada ou recriada no
 * StarChef depois do último login ou Sincronizar). Grava e devolve o cadastro atualizado.
 */
export async function refreshMethods(h: Handle, api: ApiClient, restaurantId: string): Promise<Reference> {
  const methods = toMethods(await list(api, `/payments/methods/?restaurant=${encodeURIComponent(restaurantId)}`), restaurantId);
  const r = { ...loadReference(h), methods };
  saveReference(h, r);
  return r;
}

export function saveReference(h: Handle, r: Reference) {
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('reference',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify(r), nowIso());
}

export function loadReference(h: Handle): Reference {
  const row = h.raw.prepare("SELECT value FROM settings WHERE key='reference'").get() as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as Reference) : EMPTY_REFERENCE;
}

/** Quando a NFC-e da venda nasce (`nfce_emission_mode` da loja). Sem o cadastro baixado ou StarChef antigo: sempre. */
export const nfceMode = (h: Handle): NfceMode => loadReference(h).printing?.nfce ?? "always";

const VOUCHER_NAME = /voucher|\bvale\b|ticket|refeicao|alimentacao|alelo|sodexo|pluxee|\bvr\b|\bva\b|ben\s*visa|\bflash\b|\bcaju\b|swile/;

/** Forma do StarChef para cada tecla do PDV. Prefere a que não exige referência (no PDV ela é opcional). */
export function methodFor(r: Reference, local: "cash" | "pix" | "credit" | "debit" | "voucher", strict = false): string | null {
  const type = local === "cash" ? "cash" : local === "pix" || local === "voucher" ? local : "card";
  const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  let same = r.methods.filter((m) => m.type === type);
  // Voucher cadastrado com outro tipo ("Outro", às vezes "Cartão"): vale o nome (Voucher, Vale refeição, Ticket, Alelo...).
  if (!same.length && local === "voucher") same = r.methods.filter((m) => m.type !== "cash" && m.type !== "pix" && VOUCHER_NAME.test(fold(m.name)));
  // Loja sem voucher nenhum: vai como "Outros" (tipo Outro), o lugar certo dele lá. A nota daqui continua tPag 10.
  if (!same.length && local === "voucher" && !strict) same = r.methods.filter((m) => m.type === "other" && /\boutr[oa]s?\b/.test(fold(m.name)));
  const named = local === "credit" ? same.filter((m) => fold(m.name).includes("credito")) : local === "debit" ? same.filter((m) => fold(m.name).includes("debito")) : same;
  // Cartão sem o nome do subtipo: serve qualquer um que não diga o contrário.
  const other = local === "credit" ? "debito" : "credito";
  const pool = named.length ? named : type === "card" ? same.filter((m) => !fold(m.name).includes(other)) : same;
  return (pool.find((m) => !m.reference) ?? pool[0])?.id ?? null;
}

const PAY = ["cash", "pix", "credit", "debit", "voucher"] as const;

/**
 * As teclas de pagamento que existem no StarChef deste restaurante (do cadastro guardado no login/Sincronizar: vale sem
 * rede). Voucher só com uma forma de voucher de verdade: o "Outros" é só a saída de venda antiga já feita com voucher.
 * Sem formas guardadas (nunca sincronizou): todas, para não parar o caixa; o envio confere depois.
 */
export function payable(r: Reference): (typeof PAY)[number][] {
  if (!r.methods.length) return [...PAY];
  return PAY.filter((m) => methodFor(r, m, true) !== null);
}
