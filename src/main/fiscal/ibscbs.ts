/**
 * IBS e CBS (NT 2025.002-RTC), como o backend v3 (`apps/invoices/ibs_cbs.py` e `acbrlib/ini_ibs_cbs.py`). O perfil traz a
 * REGRA; a alíquota é do ano da EMISSÃO; o valor é por item, arredondado, e o total é a soma dos itens. Tudo em inteiros.
 */
import { FiscalDocumentError } from "./error.ts";

/** Percentuais com 4 casas: 0,9% = 9000; 60% = 600000. */
export type IbsCbsRule = { cst: string; cclass: string; reduction: number; deferral: number };

/** Ano que falta RECUSA a nota: inventar alíquota daria um documento aceito e errado. Mesma tabela do backend. */
const RATES: Record<number, { uf: number; mun: number; cbs: number }> = { 2026: { uf: 1000, mun: 0, cbs: 9000 } };
const CST = new Set(["000", "200", "410", "510", "515"]);
const NO_VALUE = new Set(["410"]), REDUCED = new Set(["200", "515"]), DEFERRED = new Set(["510", "515"]);
const FULL = 1_000_000;

const tax = (base: number, rate: number) => Math.floor((base * rate + FULL / 2) / FULL);
const money = (c: number) => `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
const pct = (r: number) => `${Math.floor(r / 10_000)}.${String(r % 10_000).padStart(4, "0")}`;

export function ratesOf(year: number) {
  const r = RATES[year];
  if (!r) throw new FiscalDocumentError(`As alíquotas de IBS/CBS de ${year} não estão nesta versão do StarChef Desktop. Atualize o aplicativo.`);
  return r;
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

type Section = [string, Record<string, string>];
const GROUPS = [["gIBSUF", "uf", "pIBSUF", "vIBSUF"], ["gIBSMun", "mun", "pIBSMun", "vIBSMun"], ["gCBS", "cbs", "pCBS", "vCBS"]] as const;

/** Seções soltas, numeradas pelo item: é assim que a ACBrLib lê. `gIBSUF`… só são lidas se `gIBSCBS` existir. */
export function ibsCbsSections(lines: { base: number; ibsCbs?: IbsCbsRule | null }[], year: number): { items: Section[][]; totals: Section[] } {
  const items: Section[][] = [], sum = { base: 0, uf: 0, mun: 0, cbs: 0, dUf: 0, dMun: 0, dCbs: 0 };
  let any = false;
  lines.forEach((l, idx) => {
    const r = l.ibsCbs, n = String(idx + 1).padStart(3, "0"), out: Section[] = [];
    items.push(out);
    if (!r) return;
    any = true;
    out.push([`IBSCBS${n}`, { CST: r.cst, cClassTrib: r.cclass }]);
    if (NO_VALUE.has(r.cst)) return;
    const rates = ratesOf(year), v = { uf: share(l.base, rates.uf, r), mun: share(l.base, rates.mun, r), cbs: share(l.base, rates.cbs, r) };
    out.push([`gIBSCBS${n}`, { vBC: money(l.base), vIBS: money(v.uf.value + v.mun.value) }]);
    for (const [name, key, p, val] of GROUPS) {
      out.push([`${name}${n}`, { [p]: pct(v[key].rate), [val]: money(v[key].value), ...(r.deferral ? { pDif: pct(r.deferral), vDif: money(v[key].deferred) } : {}), ...(r.reduction ? { pRedAliq: pct(r.reduction), pAliqEfet: pct(v[key].effective) } : {}) }]);
    }
    sum.base += l.base;
    sum.uf += v.uf.value; sum.mun += v.mun.value; sum.cbs += v.cbs.value;
    sum.dUf += v.uf.deferred; sum.dMun += v.mun.deferred; sum.dCbs += v.cbs.deferred;
  });
  if (!any) return { items, totals: [] };
  const zero = "0.00"; // vDif e vDevTrib são obrigatórios no total, mesmo zerados
  return { items, totals: [["IBSCBSTot", { vBCIBSCBS: money(sum.base) }], ["gIBS", { vIBS: money(sum.uf + sum.mun), vCredPres: zero, vCredPresCondSus: zero }],
    ["gIBSUFTot", { vDif: money(sum.dUf), vDevTrib: zero, vIBSUF: money(sum.uf) }], ["gIBSMunTot", { vDif: money(sum.dMun), vDevTrib: zero, vIBSMun: money(sum.mun) }],
    ["gCBSTot", { vDif: money(sum.dCbs), vDevTrib: zero, vCBS: money(sum.cbs), vCredPres: zero, vCredPresCondSus: zero }]] };
}
