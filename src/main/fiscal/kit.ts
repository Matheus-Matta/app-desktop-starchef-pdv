/**
 * Dados fiscais da loja, buscados no backend v3 e guardados para emitir sem rede. Sem segredo nenhum aqui: o certificado
 * e a senha são digitados no Comunicador Fiscal; o CSC vem do StarChef por uma rota própria (`fetchCsc`) e fica cifrado.
 */
import { createHash } from "node:crypto";

import { type IbsCbsRule, type IbsOptions, optionsOf } from "./ibscbs.ts";
import type { Handle } from "../database/index.ts";
import { nowIso } from "../services/common.ts";
import { type ApiClient, ApiError } from "../backend/api.ts";

export type Issuer = { cnpj: string; ie: string; legalName: string; tradeName: string; street: string; number: string; district: string; city: string; cityIbge: string; uf: string; zip: string };
export type TaxProfile = {
  id: string; name: string; ncm: string; cest: string; cfop: string; origin: string; csosn: string; cst: string;
  /** Alíquotas em milésimos de milésimo de ponto (4 casas): 1,65% = 16500. */
  icms: number; pisCst: string; pis: number; cofinsCst: string; cofins: number; approx: number;
  ibsCbs?: IbsCbsRule | null;
};
export type FiscalKit = {
  restaurantId: string; environment: "1" | "2"; crt: string; issuer: Issuer; cscId: string; offlineContingency: boolean; ibsCbs: boolean; /** Perfil incompleto bloqueia a nota (cadastro do StarChef). */ strict?: boolean;
  /** Séries que o backend usa (loja e nuvem): o desktop não pode emitir em nenhuma delas. */
  backendSeries: number[];
  /** Opções de IBS/CBS da loja (Configuração fiscal › Reforma tributária), com o padrão por baixo. Ausente: kit anterior (o padrão). */
  ibsOptions?: IbsOptions;
  /** Provedor do cadastro. Só "manual" não transmite: com outro, o StarChef emite sozinho quando a venda chega paga. */
  provider: string;
  /**
   * "Usar o Comunicador neste terminal" do cadastro fiscal. Só informativo: quem emite é decidido em cada PDV (`emissionFor`).
   */
  local?: { enabled: boolean; contingencyOnly: boolean; url: string };
  /** Id da configuração fiscal no StarChef (para buscar o CSC). */
  configId?: string; portalUrl: string; defaultProfile: string | null; profiles: Record<string, TaxProfile>; fetchedAt: string;
  /** `updated_at` da configuração fiscal baixada (relatório do terminal). */ updatedAt?: string;
};

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const digits = (v: unknown) => text(v).replace(/\D/g, "");
/** CNPJ: 12 posições alfanuméricas + 2 dígitos (formato de 2026). */
export const cleanCnpj = (v: unknown) => text(v).toUpperCase().replace(/[^0-9A-Z]/g, "");

/** "1.65" → 16500 (4 casas). Inválido ou fora de 0–100 → null. */
export function rate4(v: unknown): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(typeof v === "number" ? String(v) : text(v));
  if (!m) return null;
  const n = Number(m[1]) * 10_000 + Number(`${m[2] ?? ""}0000`.slice(0, 4));
  return n <= 1_000_000 ? n : null;
}

function profileOf(raw: Record<string, unknown>): TaxProfile | null {
  const rates = [raw.icms_rate, raw.pis_rate, raw.cofins_rate, raw.approx_tax_rate, raw.ibs_cbs_reducao, raw.ibs_cbs_diferimento].map((x) => rate4(x ?? "0"));
  if (!text(raw.id) || rates.some((r) => r === null)) return null;
  return { id: text(raw.id), name: text(raw.name), ncm: digits(raw.ncm), cest: digits(raw.cest), cfop: digits(raw.cfop), origin: text(raw.origem) || "0", csosn: text(raw.csosn),
    cst: text(raw.cst_icms), icms: rates[0]!, pisCst: text(raw.pis_cst), pis: rates[1]!, cofinsCst: text(raw.cofins_cst), cofins: rates[2]!, approx: rates[3]!,
    ibsCbs: text(raw.ibs_cbs_cst) || text(raw.ibs_cbs_cclass_trib) ? { cst: text(raw.ibs_cbs_cst), cclass: text(raw.ibs_cbs_cclass_trib), reduction: rates[4]!, deferral: rates[5]! } : null };
}

const rows = (d: unknown) => {
  const r = (d as { results?: unknown } | null)?.results;
  return (Array.isArray(r) ? r : []) as Record<string, unknown>[];
};

/** Busca o kit. null = a loja não tem configuração fiscal de NFC-e ativa no backend. */
export async function fetchKit(api: ApiClient, restaurantId: string): Promise<FiscalKit | null> {
  // `restaurant`: o administrador de uma conta com várias lojas recebia as de todas (e só as 100 primeiras). Os perfis
  // continuam da conta inteira: filtrados, viriam só os vinculados a esta loja, e um produto antigo podia usar outro.
  const only = `restaurant=${encodeURIComponent(restaurantId)}`;
  const configs = rows(await api.request("GET", `/fiscal/config/?${only}&is_active=true&page_size=100`));
  const c = configs.find((x) => x.restaurant === restaurantId && x.document_model === "65");
  if (!c) return null;
  if (c.environment !== "1" && c.environment !== "2") throw new ApiError(0, "Configuração fiscal sem ambiente.");
  const profiles: Record<string, TaxProfile> = {};
  for (let page = 1; page <= 20; page++) {
    const d = (await api.request("GET", `/fiscal/profiles/?is_active=true&page_size=100&ordering=created_at&page=${page}`)) as { next?: unknown };
    for (const raw of rows(d)) {
      const p = profileOf(raw);
      if (p) profiles[p.id] = p;
    }
    if (!d.next) break;
  }
  // Como no backend (acbrlib/emitente.py): o que a página fiscal tem vale; o que está em branco vem do restaurante.
  const r = (await api.request("GET", `/restaurants/${restaurantId}/`).catch((e: unknown) => {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) return {};
    throw e;
  })) as Record<string, unknown>;
  const pick = (a: unknown, b: unknown) => text(a) || text(b);
  const series = [c.series, c.cloud_series].filter((s): s is number => Number.isSafeInteger(s));
  return {
    restaurantId, environment: c.environment, crt: text(c.crt), cscId: text(c.csc_id), offlineContingency: c.offline_contingency === true, ibsCbs: c.ibs_cbs_enabled === true, strict: c.strict_fiscal_profile === true, ibsOptions: optionsOf(c.ibs_cbs_opcoes),
    issuer: { cnpj: cleanCnpj(pick(c.cnpj, r.cnpj)), ie: digits(pick(c.ie, r.state_registration)), legalName: pick(c.corporate_name, r.legal_name), tradeName: pick(c.trade_name, r.trade_name),
      street: pick(c.address_line, r.address), number: text(c.address_number) || "SN", district: pick(c.district, r.district), city: pick(c.city, r.city), cityIbge: digits(c.city_ibge),
      uf: pick(c.uf, r.state).toUpperCase(), zip: digits(pick(c.zip_code, r.zip_code)) },
    backendSeries: series, provider: text(c.provider), local: { enabled: c.local_fiscal_enabled === true, contingencyOnly: c.local_fiscal_contingency === true, url: text(c.local_fiscal_url) },
    configId: text(c.id), portalUrl: text(c.portal_url), defaultProfile: text(c.default_profile) || null, profiles, fetchedAt: nowIso(),
    // a revisão desta configuração no StarChef (vai no relatório do terminal: a tela de terminais diz se está em dia)
    ...(text(c.updated_at) ? { updatedAt: text(c.updated_at) } : {}),
  };
}

export type Csc = { id: string; token: string };
/**
 * O CSC do cadastro fiscal (`GET /fiscal/config/{id}/desktop-csc/`). undefined = este StarChef ainda não entrega
 * (versão anterior) ou sem permissão: vale o guardado, e o comunicador usa o dele, se tiver.
 */
export async function fetchCsc(api: ApiClient, configId: string): Promise<Csc | null | undefined> {
  const r = await fetchTerminalFiscal(api, configId);
  return r === undefined ? undefined : r.csc;
}

/**
 * O CSC e a SÉRIE deste terminal, no mesmo pedido. A série é o StarChef que distribui (3.2.6): uma por instalação,
 * diferente das da loja e dos outros PDVs — dois na mesma série emitiam os mesmos números (rejeição 613). `current`
 * é a que este já usa: estando livre lá, continua com ela. `series` null = StarChef anterior (vale a digitada).
 */
export async function fetchTerminalFiscal(api: ApiClient, configId: string, current?: number): Promise<{ csc: Csc | null; series: number | null } | undefined> {
  if (!configId) return undefined;
  try {
    const d = (await api.request("GET", `/fiscal/config/${configId}/desktop-csc/${current ? `?serie=${current}` : ""}`)) as Record<string, unknown>;
    const id = digits(d.csc_id), token = text(d.csc_token), s = d.serie;
    return { csc: id && token ? { id, token } : null, series: Number.isSafeInteger(s) && (s as number) >= 1 && (s as number) <= 889 ? (s as number) : null };
  } catch (e) {
    if (e instanceof ApiError && [400, 403, 404, 405].includes(e.status)) return undefined;
    throw e;
  }
}

/**
 * Adota a série que o StarChef deu a este terminal: grava na configuração dele e abre a numeração dela (do 1, se nunca
 * usada aqui). Guarda que veio do StarChef: a F8 a mostra sem deixar digitar.
 */
export function adoptSeries(h: Handle, environment: string, series: number) {
  const row = h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.terminal'").get() as { value: string } | undefined;
  const t = row ? (JSON.parse(row.value) as { enabled: boolean; series: number; cscId: string }) : { enabled: false, series: 0, cscId: "" };
  const set = h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at");
  h.raw.transaction(() => {
    if (t.series !== series) set.run("fiscal.terminal", JSON.stringify({ ...t, series }), nowIso());
    h.raw.prepare("INSERT OR IGNORE INTO fiscal_sequences (environment,series,next_number) VALUES (?,?,1)").run(environment, series);
    set.run("fiscal.series.server", String(series), nowIso());
  })();
}

/** A série que o StarChef deu a este terminal (0 = nenhuma: StarChef anterior, vale a digitada). */
export function serverSeries(h: Handle): number {
  const row = h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.series.server'").get() as { value: string } | undefined;
  return Number(row?.value) || 0;
}

/** Quem emite a nota desta venda: o terminal, a nuvem (StarChef) ou ninguém (loja sem NFC-e no StarChef). */
export type Emission = "terminal" | "cloud" | "none";
/**
 * Decidido em CADA PDV (F8 › Nota fiscal › "Emitir pelo Comunicador local"), não no restaurante: a venda online segue
 * com a nuvem (decisão da loja, 28/11/2026). Ligado = este terminal emite tudo, contingência inclusive; o envio leva
 * `nota_no_terminal` e a nuvem não emite outra. Desligado = a nuvem, como sempre; com provedor Manual (que não
 * transmite), ninguém. As opções "Usar o Comunicador neste terminal" do cadastro fiscal não valem mais aqui.
 */
export function emissionFor(kit: FiscalKit | null, terminalEnabled: boolean): Emission {
  if (!kit) return "none";
  if (terminalEnabled) return "terminal";
  return kit.provider === "manual" ? "none" : "cloud";
}

/**
 * As NFC-e das vendas desta loja são deste terminal (F8 › "Emitir pelo Comunicador local")? Mesmo a venda que ainda não
 * tem nota (loja que emite ao confirmar a impressão, ou nunca sozinha) é dele: a nuvem não pode emitir outra.
 */
export function terminalEmits(h: Handle): boolean {
  const row = h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.terminal'").get() as { value: string } | undefined;
  let enabled = false;
  try { enabled = row ? (JSON.parse(row.value) as { enabled?: unknown }).enabled === true : false; } catch { /* ilegível: não emite */ }
  return emissionFor(loadKit(h), enabled) === "terminal";
}

/** O que falta para emitir, com o nome que o operador conhece. */
export function missing(kit: FiscalKit): string[] {
  const i = kit.issuer, out: string[] = [];
  if (!/^[0-9A-Z]{12}\d{2}$/.test(i.cnpj)) out.push("CNPJ");
  for (const [value, label] of [[i.ie, "Inscrição Estadual"], [i.legalName, "Razão social"], [i.street, "Logradouro"], [i.district, "Bairro"], [i.city, "Município"]] as const) if (!value) out.push(label);
  if (!/^\d{7}$/.test(i.cityIbge)) out.push("Código IBGE do município");
  if (!/^[A-Z]{2}$/.test(i.uf)) out.push("UF");
  if (!/^\d{8}$/.test(i.zip)) out.push("CEP");
  if (!["1", "2", "3", "4"].includes(kit.crt)) out.push("Regime tributário (CRT)");
  return out;
}

export function saveKit(h: Handle, kit: FiscalKit | null) {
  const set = h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.kit',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at");
  h.raw.transaction(() => {
    set.run(JSON.stringify(kit), nowIso());
    if (kit) recordVersion(h, kit);
  })();
}

/** Cada conteúdo diferente vira uma versão. O que já foi emitido guarda a versão e o retrato usados: nada é retroativo. */
function recordVersion(h: Handle, kit: FiscalKit) {
  const { fetchedAt: _at, ...content } = kit, sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v);
  const text = JSON.stringify(sorted(content)), hash = createHash("sha256").update(text).digest("hex");
  const last = h.raw.prepare("SELECT version, hash, content FROM fiscal_kit_versions ORDER BY version DESC LIMIT 1").get() as { version: number; hash: string; content: string } | undefined;
  if (last?.hash === hash) return;
  const before = (last ? JSON.parse(last.content) : {}) as Record<string, unknown>, now = JSON.parse(text) as Record<string, unknown>;
  const changed = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(now[k]));
  h.raw.prepare("INSERT INTO fiscal_kit_versions (version,hash,content,changed,created_at) VALUES (?,?,?,?,?)").run((last?.version ?? 0) + 1, hash, text, last ? changed.join(",") : "", nowIso());
}

export function kitVersion(h: Handle): { version: number; at: string } | null {
  return (h.raw.prepare("SELECT version, created_at AS at FROM fiscal_kit_versions ORDER BY version DESC LIMIT 1").get() as { version: number; at: string } | undefined) ?? null;
}

export function loadKit(h: Handle): FiscalKit | null {
  const row = h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.kit'").get() as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as FiscalKit | null) : null;
}
