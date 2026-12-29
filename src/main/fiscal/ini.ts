/**
 * A venda no leiaute INI da ACBrLib, campo a campo como o backend v3 (`apps/invoices/acbrlib/ini.py`, `ini_impostos.py`).
 * Tudo em inteiros. O que ainda não é suportado é RECUSADO com motivo, nunca emitido pela metade.
 */
import { lineTotal } from "../../shared/money.ts";
import { type Address, grossOf, type Sale, totals } from "../../shared/sale.ts";
import { FiscalDocumentError } from "./error.ts";
import { brasiliaDay, chargeProblem, DEFAULT_OPTIONS, defaultRule, groupOn, ibsCbsSections, type IbsCbsRule, type IbsOptions, ratesOf, ruleProblem } from "./ibscbs.ts";
import { type FiscalKit, missing, type TaxProfile } from "./kit.ts";

export { FiscalDocumentError } from "./error.ts";

export type DocLine = {
  code: string; description: string; unit: string; qtyMilli: number; unitCents: number; vProd: number; vDesc: number; vOutro: number;
  ncm: string; cest: string; cfop: string; origin: string; icmsCode: string; icmsRate: number; icmsValue: number;
  pisCst: string; pisRate: number; pisValue: number; cofinsCst: string; cofinsRate: number; cofinsValue: number; approx: number; base: number;
  ibsCbs?: IbsCbsRule | null;
  /** Taxa de serviço repassada aos funcionários: sai da base do IBS/CBS (LC 214/2025, art. 274). */
  tip?: number;
};
type Customer = { name: string; phone: string; address: Address | null; text: string };
/** Retrato fiscal da venda: mudança posterior de cadastro não altera a nota. */
export type Snapshot = {
  environment: "1" | "2"; crt: string; issuer: FiscalKit["issuer"]; lines: DocLine[]; document: string | null;
  /** Venda de entrega: cliente e endereço. Com CPF/CNPJ vão na identificação do consumidor; sem, no texto da nota. */
  delivery?: Customer;
  /** Cliente no balcão ou na retirada: mesma regra da entrega, mas a venda continua presencial. */
  customer?: Customer;
  /** Perfil com problema que foi trocado (pelo padrão da loja, ou sem IBS/CBS) para a nota não ficar bloqueada. */
  warnings?: string[];
  /** Opções de IBS/CBS da loja na hora da venda. Ausente: nota anterior a elas (vale o padrão). */
  ibsOptions?: IbsOptions;
  payments: { tPag: string; cents: number; /** Só pagamento integrado (TEF). */ card?: { acquirerCnpj: string; brand: string; authorization: string } }[]; change: number; total: number;
};

const TPAG = { cash: "01", credit: "03", debit: "04", pix: "17", voucher: "10" } as const;
const ITEM_HOMOLOG = "NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL";
const DEST_HOMOLOG = "NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL";
const CFOP_ST = new Set(["5405", "5656", "5667"]), CFOP_COMUM = new Set(["5101", "5102", "5103", "5104", "5115"]);
const CSOSN_COMUM = new Set(["101", "102", "103", "300", "400", "900"]);
/**
 * Regime Normal (CRT 3: Lucro Presumido e Lucro Real), como no StarChef (`acbrlib/ini_impostos.py`): vale o CST do
 * perfil, e só estes levam vBC/pICMS/vICMS no grupo — alíquota sobrando em outro dá 532. Redução de base e ST ficam
 * de fora como lá (o cadastro não as tem): confira com o contador antes de usar 10, 20, 51 ou 70.
 */
const WITH_ICMS = new Set(["00", "10", "20", "51", "70", "90"]);

/** centavos × alíquota (4 casas, em %) → centavos, meio para cima. */
export const taxOf = (base: number, rate: number) => Math.floor((base * rate + 500_000) / 1_000_000);
const isSimple = (crt: string) => crt === "1" || crt === "2" || crt === "4";
const money = (c: number) => `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
const pct = (r: number) => `${Math.floor(r / 10_000)}.${String(r % 10_000).padStart(4, "0")}`;
const clean = (v: string) => v.replace(/[\r\n]+/g, " ").trim();
/** CST 04–09 de PIS/COFINS não têm valor no leiaute. */
const hasValue = (cst: string) => !/^0[4-9]$/.test(cst);

/** CFOP que a SEFAZ aceita com o CSOSN na NFC-e (rejeição 386); mesma regra do backend. */
export function cfopFor(cfop: string, csosn: string) {
  if (csosn === "500" && !CFOP_ST.has(cfop)) return "5405";
  if (CSOSN_COMUM.has(csosn) && !CFOP_COMUM.has(cfop)) return "5102";
  return cfop;
}

/** Reparte `total` na proporção de `room`, sem passar do que cabe em cada um; a sobra vai para quem ainda tem espaço. */
export function spread(total: number, room: number[]): number[] {
  const sum = room.reduce((a, r) => a + r, 0);
  if (total <= 0 || sum <= 0) return room.map(() => 0);
  const cap = Math.min(total, sum), out = room.map((r) => Math.floor((cap * r) / sum));
  let left = cap - out.reduce((a, v) => a + v, 0);
  for (let i = room.length - 1; left > 0 && i >= 0; i--) { const add = Math.min(left, room[i]! - out[i]!); out[i] = out[i]! + add; left -= add; }
  return out;
}

/** O que impede o perfil de ir na nota: NCM e CST/CSOSN (sem eles não há XML). null: serve. */
function coreProblem(p: TaxProfile, simple: boolean): string | null {
  if (!/^\d{8}$/.test(p.ncm)) return `NCM inválido no perfil ${p.name}`;
  const icmsCode = simple ? p.csosn : p.cst;
  if (!icmsCode) return `perfil ${p.name} sem ${simple ? "CSOSN" : "CST de ICMS"}`;
  if (!simple && !/^\d{2}$/.test(icmsCode)) return `CST ${icmsCode} inválido no perfil ${p.name}`;
  return null;
}

/**
 * IBS/CBS do perfil: a regra, null (sem o grupo) ou o problema. Perfil sem CST leva o código padrão da loja (como o
 * `retrato` do StarChef); só com "exigir" vira pendência. Pendência só conta se o grupo vai na nota deste dia.
 */
function ibsCbsOf(kit: FiscalKit, p: TaxProfile, day: string): { rule: IbsCbsRule | null; problem: string | null } {
  if (!kit.ibsCbs) return { rule: null, problem: null };
  const o = kit.ibsOptions ?? DEFAULT_OPTIONS, active = groupOn(o, kit.crt, day);
  const rule = p.ibsCbs ?? defaultRule(o);
  if (!rule) return { rule: null, problem: active && kit.strict ? `perfil ${p.name} sem CST e cClassTrib de IBS/CBS` : null };
  const problem = ruleProblem(rule);
  if (problem) return { rule: null, problem: active ? `perfil ${p.name}: ${problem}` : null };
  if (active && rule.cst !== "410") ratesOf(Number(day.slice(0, 4)), o); // ano sem alíquota: avisa já na venda, e não só na emissão
  return { rule, problem: null };
}

/**
 * O perfil do produto; com problema, o padrão da loja; sem nenhum perfeito, o que tiver NCM e CST, sem o IBS/CBS.
 * Com a loja SEM o modo estrito, perfil errado não segura a nota (o DANFE na mão): a troca fica em `warnings` e na mensagem da nota, e
 * se a SEFAZ recusar, ela sai em contingência. Sem nenhum perfil com NCM e CST não há como montar a nota.
 */
function pickProfile(kit: FiscalKit, item: string, own: string | null, simple: boolean, day: string, warnings: string[]): { p: TaxProfile; ibsCbs: IbsCbsRule | null } {
  // "Recusar a emissão com perfil incompleto" (strict_fiscal_profile), a configuração da loja no StarChef: vale o perfil
  // do produto (o padrão só para produto sem perfil) e nada é trocado; com problema, a nota não sai. Desligado: abaixo.
  if (kit.strict) {
    const p = kit.profiles[own ?? ""] ?? (own ? undefined : kit.profiles[kit.defaultProfile ?? ""]);
    if (!p) throw new FiscalDocumentError(own ? `Perfil fiscal do produto não está neste terminal: ${item}. Use Sincronizar (Ctrl + R).` : `Sem perfil fiscal: ${item} (e a loja não tem perfil padrão).`);
    const why = coreProblem(p, simple) ?? ibsCbsOf(kit, p, day).problem;
    if (why) throw new FiscalDocumentError(`${why}: ${item}. A loja recusa nota com perfil incompleto (StarChef › Fiscal).`);
    return { p, ibsCbs: ibsCbsOf(kit, p, day).rule };
  }
  const candidates = [own, kit.defaultProfile].filter((id, n, a): id is string => !!id && a.indexOf(id) === n).map((id) => kit.profiles[id]).filter((p): p is TaxProfile => !!p);
  if (candidates.length === 0) throw new FiscalDocumentError(`Sem perfil fiscal: ${item} (e a loja não tem perfil padrão).`);
  const usable = candidates.filter((p) => !coreProblem(p, simple));
  if (usable.length === 0) throw new FiscalDocumentError(`${coreProblem(candidates[0]!, simple)}: ${item}.`);
  const perfect = usable.find((p) => !ibsCbsOf(kit, p, day).problem);
  const p = perfect ?? usable[0]!;
  const first = candidates[0]!;
  if (p !== first) warnings.push(`${item}: ${coreProblem(first, simple) ?? ibsCbsOf(kit, first, day).problem}; usado o perfil padrão ${p.name}`);
  else if (!perfect) warnings.push(`${item}: ${ibsCbsOf(kit, p, day).problem}; nota sem IBS/CBS`);
  return { p, ibsCbs: perfect ? ibsCbsOf(kit, p, day).rule : null };
}

export function snapshot(sale: Sale, kit: FiscalKit, profileIdOf: (productId: string) => string | null, now = new Date()): Snapshot {
  const lack = missing(kit);
  if (lack.length) throw new FiscalDocumentError(`Cadastro fiscal incompleto no StarChef: ${lack.join(", ")}.`);
  if (kit.ibsCbs && kit.strict === undefined) throw new FiscalDocumentError("O cadastro fiscal guardado é anterior ao IBS/CBS. Conecte ao StarChef para atualizá-lo e refaça a nota.");
  const day = brasiliaDay(now), options = kit.ibsOptions ?? DEFAULT_OPTIONS;
  const simple = isSimple(kit.crt);
  const items = sale.items.filter((i) => !i.cancelled);
  const t = totals(sale);
  if (items.length === 0 || t.total <= 0) throw new FiscalDocumentError("Venda sem valor não gera NFC-e.");
  // A taxa vai rateada em vOutro, como no StarChef; a sobra do arredondamento fica no último item.
  const gross = items.reduce((a, i) => a + grossOf(i), 0);
  let left = t.fee;
  const couponOf = spread(t.coupon, items.map((i) => grossOf(i) - i.discountCents));
  // Taxa de serviço repassada aos funcionários sai da base do IBS/CBS, mas só até 15% do consumo: acima, ela INTEIRA fica
  // (LC 214/2025, art. 274; `gorjeta_fora_da_base` do StarChef).
  const tipOut = kit.ibsCbs && !options.feeInBase && t.fee > 0 && t.fee * 100 <= gross * 15;
  const warnings: string[] = [];
  const lines = items.map((i, idx): DocLine => {
    const feePart = idx === items.length - 1 ? left : Math.min(left, gross ? Math.floor((t.fee * grossOf(i) * 2 + gross) / (gross * 2)) : 0);
    left -= feePart;
    const { p, ibsCbs } = pickProfile(kit, i.description, (i.productId && profileIdOf(i.productId)) || null, simple, day, warnings);
    const icmsCode = (simple ? p.csosn : p.cst)!;
    const vOutro = i.surchargeCents + feePart;
    const vDesc = i.discountCents + couponOf[idx]!, vProd = grossOf(i), base = vProd - vDesc + vOutro;
    const icmsRate = (simple ? icmsCode === "900" : WITH_ICMS.has(icmsCode)) ? p.icms : 0;
    const pisRate = hasValue(p.pisCst) ? p.pis : 0, cofinsRate = hasValue(p.cofinsCst) ? p.cofins : 0;
    return { code: i.code.slice(0, 60), description: clean(i.description).slice(0, 120), unit: i.unit, qtyMilli: i.qtyMilli, unitCents: i.unitCents, vProd, vDesc, vOutro,
      ncm: p.ncm, cest: p.cest, cfop: simple ? cfopFor(p.cfop, icmsCode) : p.cfop, origin: p.origin, icmsCode, icmsRate, icmsValue: taxOf(base, icmsRate),
      pisCst: p.pisCst, pisRate, pisValue: taxOf(base, pisRate), cofinsCst: p.cofinsCst, cofinsRate, cofinsValue: taxOf(base, cofinsRate), approx: taxOf(base, p.approx), base, ...(ibsCbs ? { ibsCbs, ...(tipOut && feePart ? { tip: feePart } : {}) } : {}) };
  });
  // Data de cobrança "por fora" passada e a loja recusa: a nota não nasce (nem gasta número), com o motivo.
  if (kit.ibsCbs && lines.some((l) => l.ibsCbs) && groupOn(options, kit.crt, day)) {
    const refuse = chargeProblem(options, day);
    if (refuse) throw new FiscalDocumentError(refuse);
  }
  const sv = sale.service;
  const who: Customer | null = sv ? { name: clean(sv.customerName).slice(0, 60), phone: (sv.phone ?? "").replace(/\D/g, "").slice(-14), address: sv.address ?? null, text: clean(sv.addressText) } : null;
  return { environment: kit.environment, crt: kit.crt, issuer: kit.issuer, lines, document: sale.document, ...(who ? sv!.kind === "delivery" ? { delivery: who } : { customer: who } : {}), ...(warnings.length ? { warnings } : {}), ...(kit.ibsCbs ? { ibsOptions: options } : {}),
    payments: sale.payments.map((p) => ({ tPag: TPAG[p.method], cents: p.amountCents })), change: t.change, total: t.total };
}

const two = (n: number) => String(n).padStart(2, "0");
export const iniDate = (d: Date) => `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
export function tzOffset(d: Date) {
  const m = -d.getTimezoneOffset(), a = Math.abs(m);
  return `${m >= 0 ? "+" : "-"}${two(Math.floor(a / 60))}:${two(a % 60)}`;
}

/** Chave de 44 posições: cUF AAMM CNPJ mod série nNF tpEmis cNF DV (módulo 11; letra vale ASCII − 48). */
export function accessKey(o: { cityIbge: string; issuedAt: Date; cnpj: string; series: number; number: number; tpEmis: "1" | "9"; cNF: string }) {
  const body = `${o.cityIbge.slice(0, 2)}${two(o.issuedAt.getFullYear() % 100)}${two(o.issuedAt.getMonth() + 1)}${o.cnpj}65${String(o.series).padStart(3, "0")}${String(o.number).padStart(9, "0")}${o.tpEmis}${o.cNF}`;
  let sum = 0;
  for (let i = body.length - 1, w = 2; i >= 0; i--, w = w === 9 ? 2 : w + 1) sum += (body.charCodeAt(i) - 48) * w;
  const r = sum % 11;
  return `${body}${r < 2 ? 0 : 11 - r}`;
}

export function buildIni(s: Snapshot, o: { series: number; number: number; cNF: string; issuedAt: Date; tpEmis: "1" | "9"; contingency?: { at: Date; reason: string } }): string {
  const out: string[] = [];
  const section = (name: string, fields: Record<string, string | number | undefined>) => {
    out.push(`[${name}]`);
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== "") out.push(`${k}=${clean(String(v))}`);
    out.push("");
  };
  const simple = isSimple(s.crt), homolog = s.environment === "2", e = s.issuer;
  const sum = (k: "vProd" | "vDesc" | "vOutro" | "approx" | "icmsValue" | "pisValue" | "cofinsValue") => s.lines.reduce((a, l) => a + l[k], 0);
  const ibs = ibsCbsSections(s.lines, o.issuedAt, { options: s.ibsOptions ?? null, crt: s.crt });
  section("infNFe", { versao: "4.00" });
  section("Identificacao", { cNF: o.cNF, natOp: "VENDA DE MERCADORIA", mod: "65", serie: o.series, nNF: o.number, dhEmi: iniDate(o.issuedAt), tpNF: "1", idDest: "1", tpImp: "4", tpEmis: o.tpEmis,
    tpAmb: s.environment, finNFe: "1", indFinal: "1", indPres: s.delivery ? "4" : "1", procEmi: "0", verProc: "StarChef Desktop",
    ...(o.contingency ? { dhCont: iniDate(o.contingency.at), xJust: o.contingency.reason } : {}) });
  section("Emitente", { CNPJCPF: e.cnpj, xNome: e.legalName, xFant: e.tradeName, IE: e.ie, CRT: s.crt, xLgr: e.street, nro: e.number, xBairro: e.district, cMun: e.cityIbge, xMun: e.city, UF: e.uf, CEP: e.zip });
  const dest = destination(s);
  if (s.document) section("Destinatario", { CNPJCPF: s.document, xNome: homolog ? DEST_HOMOLOG : dest.name || "CONSUMIDOR", indIEDest: "9", ...dest.address });
  s.lines.forEach((l, idx) => {
    const n = String(idx + 1).padStart(3, "0");
    const qty = `${Math.floor(l.qtyMilli / 1000)}.${String(l.qtyMilli % 1000).padStart(3, "0")}0`, unit = `${money(l.unitCents)}00`;
    section(`Produto${n}`, { cProd: l.code, cEAN: "SEM GTIN", xProd: homolog && idx === 0 ? ITEM_HOMOLOG : l.description, NCM: l.ncm, CEST: l.cest, CFOP: l.cfop, uCom: l.unit, qCom: qty, vUnCom: unit,
      vProd: money(l.vProd), cEANTrib: "SEM GTIN", uTrib: l.unit, qTrib: qty, vUnTrib: unit, vDesc: l.vDesc ? money(l.vDesc) : "", vOutro: l.vOutro ? money(l.vOutro) : "", indTot: "1", vTotTrib: money(l.approx) });
    section(`ICMS${n}`, { orig: l.origin, [simple ? "CSOSN" : "CST"]: l.icmsCode, ...(l.icmsRate ? { modBC: "3", vBC: money(l.base), pICMS: pct(l.icmsRate), vICMS: money(l.icmsValue) } : {}) });
    for (const [name, cst, rate, value, pKey, vKey] of [["PIS", l.pisCst, l.pisRate, l.pisValue, "pPIS", "vPIS"], ["COFINS", l.cofinsCst, l.cofinsRate, l.cofinsValue, "pCOFINS", "vCOFINS"]] as const) {
      section(`${name}${n}`, { CST: cst, ...(hasValue(cst) ? { [vKey]: money(value) } : {}), ...(rate ? { vBC: money(l.base), [pKey]: pct(rate) } : {}) });
    }
    for (const [name, fields] of ibs.items[idx]!) section(name, fields);
  });
  section("Total", { vProd: money(sum("vProd")), vDesc: money(sum("vDesc")), vOutro: money(sum("vOutro")), vNF: money(s.total), vTotTrib: money(sum("approx")),
    vBC: money(s.lines.reduce((a, l) => a + (l.icmsRate ? l.base : 0), 0)), vICMS: money(sum("icmsValue")), vPIS: money(sum("pisValue")), vCOFINS: money(sum("cofinsValue")) });
  for (const [name, fields] of ibs.totals) section(name, fields);
  section("Transportador", { modFrete: "9" });
  s.payments.forEach((p, idx) => section(`pag${String(idx + 1).padStart(3, "0")}`, { tPag: p.tPag, vPag: money(p.cents), ...(["03", "04", "17"].includes(p.tPag) ? /* sem o grupo do cartão: rejeição 391 */ (p.card ? { tpIntegra: "1", CNPJ: p.card.acquirerCnpj, tBand: p.card.brand, cAut: p.card.authorization } : { tpIntegra: "2" }) : {}),
    // o troco vai dentro da seção do último pagamento (a lib atual lê ali; senão 866)…
    ...(idx === s.payments.length - 1 && s.change ? { vTroco: money(s.change) } : {}) }));
  if (s.change) section("pag", { vTroco: money(s.change) }); // …e repetido na [pag], que versões antigas leem
  if (dest.note) section("DadosAdicionais", { infCpl: dest.note });
  return out.join("\n");
}

/**
 * Cliente da venda na nota (entrega, balcão ou retirada). Com CPF/CNPJ: nome, endereço e telefone na identificação do
 * consumidor. O endereço ali pede o código IBGE da cidade, e o cadastro do cliente não tem: só vai quando a cidade é a
 * da loja (quase sempre é). Sem CPF/CNPJ, ou de outra cidade: "Entrega: nome - endereço - Fone" (ou "Cliente: …" no
 * balcão e na retirada) nas informações complementares. O ponto de referência só vai na entrega.
 */
export function destination(s: Snapshot): { name: string; address: Record<string, string>; note: string } {
  const d = s.delivery ?? s.customer, entrega = !!s.delivery;
  if (!d) return { name: "", address: {}, note: "" };
  const a = d.address, e = s.issuer, plain = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase();
  const local = !!a && !!a.street && plain(a.city) === plain(e.city) && plain(a.state) === plain(e.uf);
  if (s.document && local) {
    const zip = a!.zip.replace(/\D/g, "");
    return { name: d.name, note: entrega && a!.reference ? `Entrega - Ref: ${clean(a!.reference)}`.slice(0, 500) : "",
      address: { xLgr: clean(a!.street).slice(0, 60), nro: clean(a!.number).slice(0, 60) || "S/N", xCpl: clean(a!.complement).slice(0, 60), xBairro: clean(a!.district).slice(0, 60) || "NAO INFORMADO",
        cMun: e.cityIbge, xMun: e.city, UF: e.uf, ...(zip.length === 8 ? { CEP: zip } : {}), ...(d.phone.length >= 8 ? { Fone: d.phone } : {}) } };
  }
  const where = a && a.street
    ? [[a.street, a.number].filter(Boolean).join(", "), a.complement, a.district, [a.city, a.state].filter(Boolean).join("/"), a.zip && `CEP ${a.zip}`, entrega && a.reference && `Ref: ${a.reference}`].filter(Boolean).join(" - ")
    : d.text;
  const note = [(entrega ? "Entrega: " : "Cliente: ") + d.name, where, d.phone && `Fone: ${d.phone}`].filter(Boolean).map((x) => clean(String(x))).join(" - ");
  return { name: s.document ? d.name : "", address: {}, note: note.slice(0, 500) };
}

/** Confere o retrato antes de gastar uma ida à SEFAZ. */
export function checkTotals(s: Snapshot) {
  const net = s.lines.reduce((a, l) => a + l.vProd - l.vDesc + l.vOutro, 0);
  const paid = s.payments.reduce((a, p) => a + p.cents, 0);
  if (net !== s.total || paid - s.change !== s.total || s.lines.some((l) => l.vProd !== lineTotal(l.unitCents, l.qtyMilli))) throw new FiscalDocumentError("Totais da nota não conferem com a venda.");
}
