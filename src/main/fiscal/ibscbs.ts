/**
 * IBS e CBS (NT 2025.002-RTC), como o backend v3 (`apps/invoices/ibs_cbs.py`, `ibs_cbs_vigencia.py`, `ibs_cbs_opcoes.py`
 * e `acbrlib/ini_ibs_cbs.py`). O perfil traz a REGRA; a alíquota é do DIA da emissão (horário de Brasília); o valor é por
 * item, arredondado, e o total é a soma dos itens. Tudo em inteiros.
 *
 * Calendário padrão (comunicado conjunto RFB/CGIBS de 24/12/2026, NT 2025.002 v1.62):
 * - até 31/12/2026: alíquotas de teste (CBS 0,9%, IBS 0,1% estadual);
 * - 01/01 a 28/02/2027: alíquotas reais (CBS 10,4%, IBS 0,05% estadual + 0,05% municipal), só destaque: o cliente paga
 *   o mesmo preço e PIS/COFINS seguem iguais; Simples e MEI sem o grupo;
 * - a partir de 01/03/2027: cobrança "por fora" do preço, que esta versão ainda não monta: a nota é recusada com o
 *   motivo (ou sai sem o grupo, se a loja escolher), como no StarChef.
 * A loja pode mudar cada ponto em StarChef › Configuração fiscal › Reforma tributária (`ibs_cbs_opcoes`).
 */
import { FiscalDocumentError } from "./error.ts";

/** Percentuais com 4 casas: 0,9% = 9000; 60% = 600000. */
export type IbsCbsRule = { cst: string; cclass: string; reduction: number; deferral: number };
export type Rates = { uf: number; mun: number; cbs: number };
export type DefaultCode = "integral" | "restaurante" | "exigir";
/** As opções da loja, já com o padrão por baixo. */
export type IbsOptions = {
  /** Por ano ("2027"). */ rates: Record<string, Rates>;
  /** AAAA-MM-DD: a partir deste dia o IBS/CBS é cobrado por fora do preço. */ chargeFrom: string;
  afterCharge: "recusar" | "sem_grupo";
  /** Simples e MEI mandam o grupo a partir de 2027 (o padrão é não mandar). */ simple: boolean;
  /** A partir de 2027 a base sai sem o ICMS, o PIS e a COFINS destacados (LC 214/2025, art. 12, § 2º, V). */ baseWithoutTaxes: boolean;
  /** A taxa de serviço fica na base. Desligado: sai (repassada aos funcionários; art. 274, só até 15% do consumo). */ feeInBase: boolean;
  /** O código do perfil sem CST de IBS/CBS. */ defaultCode: DefaultCode;
};

/**
 * Ano que falta RECUSA a nota: inventar alíquota daria um documento aceito e errado. Mesma tabela do backend: 2027 é a
 * referência de 10,5% (Resolução do Senado 61/2026) menos 0,1 ponto (LC 214/2025, art. 347), que vira o IBS, metade
 * estadual e metade municipal (art. 344). 2028 depende de nova resolução: chega pelo StarChef ou numa versão nova.
 */
const RATES: Record<string, Rates> = { 2026: { uf: 1000, mun: 0, cbs: 9000 }, 2027: { uf: 500, mun: 500, cbs: 104000 } };
const CODES: Record<DefaultCode, IbsCbsRule | null> = {
  integral: { cst: "000", cclass: "000001", reduction: 0, deferral: 0 },
  restaurante: { cst: "200", cclass: "200047", reduction: 400_000, deferral: 0 }, // LC 214/2025, art. 275
  exigir: null,
};
export const DEFAULT_OPTIONS: IbsOptions = { rates: RATES, chargeFrom: "2027-03-01", afterCharge: "recusar", simple: false, baseWithoutTaxes: true, feeInBase: true, defaultCode: "integral" };
const CST = new Set(["000", "200", "410", "510", "515"]);
const NO_VALUE = new Set(["410"]), REDUCED = new Set(["200", "515"]), DEFERRED = new Set(["510", "515"]);
/** Regime normal: só estes CST de ICMS têm vICMS no grupo (como `ini_impostos.CST_COM_ICMS`). */
const CST_WITH_ICMS = new Set(["00", "10", "20", "51", "70", "90"]);
const FULL = 1_000_000;

const tax = (base: number, rate: number) => Math.floor((base * rate + FULL / 2) / FULL);
const money = (c: number) => `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
const pct = (r: number) => `${Math.floor(r / 10_000)}.${String(r % 10_000).padStart(4, "0")}`;
const isSimple = (crt: string) => crt === "1" || crt === "2" || crt === "4";

/** "10.40" → 104000 (4 casas). Inválido ou fora de 0–100 → null. */
function rate4(v: unknown): number | null {
  const m = /^(\d{1,3})(?:[.,](\d{1,6}))?$/.exec(typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "");
  if (!m) return null;
  const n = Number(m[1]) * 10_000 + Number(`${m[2] ?? ""}0000`.slice(0, 4));
  return n <= FULL ? n : null;
}

/**
 * `ibs_cbs_opcoes` da configuração fiscal (o StarChef manda o conjunto pronto). Faltando (StarChef anterior) ou com
 * valor estranho, vale o padrão daquele ponto. As alíquotas do StarChef vêm por cima das desta versão, ano a ano.
 */
export function optionsOf(raw: unknown): IbsOptions {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>, d = DEFAULT_OPTIONS;
  const rates: Record<string, Rates> = { ...d.rates };
  const table = o.aliquotas && typeof o.aliquotas === "object" ? (o.aliquotas as Record<string, unknown>) : {};
  for (const [year, row] of Object.entries(table)) {
    const r = (row ?? {}) as Record<string, unknown>, uf = rate4(r.ibs_uf), mun = rate4(r.ibs_mun), cbs = rate4(r.cbs);
    if (/^\d{4}$/.test(year) && uf !== null && mun !== null && cbs !== null) rates[year] = { uf, mun, cbs };
  }
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  return {
    rates,
    chargeFrom: typeof o.cobranca_desde === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.cobranca_desde) ? o.cobranca_desde : d.chargeFrom,
    afterCharge: o.apos_cobranca === "sem_grupo" || o.apos_cobranca === "recusar" ? o.apos_cobranca : d.afterCharge,
    simple: bool(o.enviar_no_simples, d.simple), baseWithoutTaxes: bool(o.base_sem_tributos, d.baseWithoutTaxes), feeInBase: bool(o.taxa_servico_na_base, d.feeInBase),
    defaultCode: typeof o.codigo_padrao === "string" && o.codigo_padrao in CODES ? (o.codigo_padrao as DefaultCode) : d.defaultCode,
  };
}

/**
 * O dia (AAAA-MM-DD) no horário de Brasília, como o StarChef (`dia_da_emissao`): é ele que decide a alíquota. Em loja
 * com outro fuso, a venda das 23h de 31/12 em Manaus já é 01/01 em Brasília.
 */
export function brasiliaDay(d: Date): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10); // sem fuso no ICU: Brasília é UTC−3 o ano todo
  }
}
const yearOf = (day: string) => Number(day.slice(0, 4));
const fmt = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;

export function ratesOf(year: number, o: IbsOptions = DEFAULT_OPTIONS): Rates {
  const r = o.rates[String(year)];
  if (!r) throw new FiscalDocumentError(`As alíquotas de IBS/CBS de ${year} não estão cadastradas. Informe-as no StarChef (Configuração fiscal › Reforma tributária) e sincronize, ou atualize o aplicativo.`);
  return r;
}

/** O código do perfil em branco, ou null se a loja exige o preenchimento. */
export const defaultRule = (o: IbsOptions): IbsCbsRule | null => CODES[o.defaultCode];

/** A loja (com o grupo ligado) manda o grupo numa nota deste dia? (`leva_grupo`) */
export function groupOn(o: IbsOptions, crt: string, day: string): boolean {
  if (yearOf(day) >= 2027 && isSimple(crt) && !o.simple) return false;
  return !(day >= o.chargeFrom && o.afterCharge === "sem_grupo");
}

/** A partir de `chargeFrom`, com "recusar": o motivo da recusa. */
export function chargeProblem(o: IbsOptions, day: string): string | null {
  if (day < o.chargeFrom || o.afterCharge !== "recusar") return null;
  return `Desde ${fmt(o.chargeFrom)} o IBS e a CBS são cobrados por fora do preço, e esta versão do StarChef Desktop ainda não monta essa nota. Atualize o aplicativo e refaça a nota, ou mude a opção no StarChef (Configuração fiscal › Reforma tributária).`;
}

/** O que torna a regra impossível de montar, ou null. */
export function ruleProblem(r: IbsCbsRule): string | null {
  if (!CST.has(r.cst)) return `CST ${r.cst || "(vazio)"} de IBS/CBS não é suportado`;
  if (!/^\d{6}$/.test(r.cclass) || !r.cclass.startsWith(r.cst)) return `cClassTrib ${r.cclass || "(vazio)"} não pertence ao CST ${r.cst}`;
  if (r.reduction && !REDUCED.has(r.cst)) return "redução de IBS/CBS só vale nos CST 200 e 515";
  if (r.deferral && !DEFERRED.has(r.cst)) return "diferimento de IBS/CBS só vale nos CST 510 e 515";
  return null;
}

function share(base: number, rate: number, r: IbsCbsRule) {
  const effective = Math.floor((rate * (FULL - r.reduction) + FULL / 2) / FULL);
  const gross = tax(base, effective), deferred = tax(gross, r.deferral);
  return { rate, effective, value: gross - deferred, deferred };
}

/** O item como a nota já o tem: base dos outros tributos e o que eles destacam. */
export type IbsLine = { base: number; ibsCbs?: IbsCbsRule | null; icmsCode?: string; icmsValue?: number; pisValue?: number; cofinsValue?: number; /** Taxa de serviço que sai da base. */ tip?: number };
/** A loja como a nota a viu: as opções (null = notas anteriores às opções: o padrão) e o regime. */
export type IbsContext = { options?: IbsOptions | null; crt: string };

/** Base do IBS/CBS (`base_de_calculo`): a de 2026 é a homologada; de 2027 em diante, sem os tributos destacados. */
function baseOf(l: IbsLine, year: number, o: IbsOptions, crt: string) {
  let v = l.base - (l.tip ?? 0);
  if (year >= 2027 && o.baseWithoutTaxes) {
    if (!isSimple(crt) && CST_WITH_ICMS.has(l.icmsCode ?? "")) v -= l.icmsValue ?? 0;
    v -= (l.pisValue ?? 0) + (l.cofinsValue ?? 0); // CST sem valor (04–09) já vem com zero
  }
  return Math.max(v, 0);
}

type Section = [string, Record<string, string>];
const GROUPS = [["gIBSUF", "uf", "pIBSUF", "vIBSUF"], ["gIBSMun", "mun", "pIBSMun", "vIBSMun"], ["gCBS", "cbs", "pCBS", "vCBS"]] as const;

/**
 * Seções soltas, numeradas pelo item: é assim que a ACBrLib lê. `gIBSUF`… só são lidas se `gIBSCBS` existir. `at` é a
 * emissão: decide alíquota, se o grupo vai e a base. Depois da data de cobrança, com "recusar", recusa.
 */
export function ibsCbsSections(lines: IbsLine[], at: Date, ctx: IbsContext): { items: Section[][]; totals: Section[] } {
  const o = ctx.options ?? DEFAULT_OPTIONS, day = brasiliaDay(at), year = yearOf(day);
  const items: Section[][] = lines.map(() => []), sum = { base: 0, uf: 0, mun: 0, cbs: 0, dUf: 0, dMun: 0, dCbs: 0 };
  if (!lines.some((l) => l.ibsCbs) || !groupOn(o, ctx.crt, day)) return { items, totals: [] };
  const refuse = chargeProblem(o, day);
  if (refuse) throw new FiscalDocumentError(refuse);
  lines.forEach((l, idx) => {
    const r = l.ibsCbs, n = String(idx + 1).padStart(3, "0"), out = items[idx]!;
    if (!r) return;
    out.push([`IBSCBS${n}`, { CST: r.cst, cClassTrib: r.cclass }]);
    if (NO_VALUE.has(r.cst)) return;
    const rates = ratesOf(year, o), base = baseOf(l, year, o, ctx.crt);
    const v = { uf: share(base, rates.uf, r), mun: share(base, rates.mun, r), cbs: share(base, rates.cbs, r) };
    out.push([`gIBSCBS${n}`, { vBC: money(base), vIBS: money(v.uf.value + v.mun.value) }]);
    for (const [name, key, p, val] of GROUPS) {
      out.push([`${name}${n}`, { [p]: pct(v[key].rate), [val]: money(v[key].value), ...(r.deferral ? { pDif: pct(r.deferral), vDif: money(v[key].deferred) } : {}), ...(r.reduction ? { pRedAliq: pct(r.reduction), pAliqEfet: pct(v[key].effective) } : {}) }]);
    }
    sum.base += base;
    sum.uf += v.uf.value; sum.mun += v.mun.value; sum.cbs += v.cbs.value;
    sum.dUf += v.uf.deferred; sum.dMun += v.mun.deferred; sum.dCbs += v.cbs.deferred;
  });
  const zero = "0.00"; // vDif e vDevTrib são obrigatórios no total, mesmo zerados
  return { items, totals: [["IBSCBSTot", { vBCIBSCBS: money(sum.base) }], ["gIBS", { vIBS: money(sum.uf + sum.mun), vCredPres: zero, vCredPresCondSus: zero }],
    ["gIBSUFTot", { vDif: money(sum.dUf), vDevTrib: zero, vIBSUF: money(sum.uf) }], ["gIBSMunTot", { vDif: money(sum.dMun), vDevTrib: zero, vIBSMun: money(sum.mun) }],
    ["gCBSTot", { vDif: money(sum.dCbs), vDevTrib: zero, vCBS: money(sum.cbs), vCredPres: zero, vCredPresCondSus: zero }]] };
}
