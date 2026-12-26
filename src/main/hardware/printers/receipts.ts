/** Textos dos cupons. Puro: recebe os dados, devolve linhas na largura da impressora. */
import { destination, type Snapshot } from "../../fiscal/ini.ts";
import { formatQty } from "../../../shared/money.ts";
import type { Establishment } from "../../../shared/ipc.ts";
import { grossOf, type PayMethod, type Sale, totals } from "../../../shared/sale.ts";

const money = (c: number) => `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)},${String(Math.abs(c) % 100).padStart(2, "0")}`;
const PAY = { cash: "DINHEIRO", pix: "PIX", credit: "CARTAO CREDITO", debit: "CARTAO DEBITO", voucher: "VALE ALIMENTACAO" } as const;
const TPAG: Record<string, string> = { "01": "DINHEIRO", "03": "CARTAO DE CREDITO", "04": "CARTAO DE DEBITO", "17": "PIX", "10": "VALE ALIMENTACAO" };
const two = (n: number) => String(n).padStart(2, "0");
const when = (iso: string) => { const d = new Date(iso); return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };

export function wrap(text: string, w: number): string[] {
  const out: string[] = [];
  let line = "";
  for (let word of text.replace(/[\r\n\t]+/g, " ").split(" ").filter(Boolean)) {
    while (word.length > w) { // palavra maior que o papel (chave, URL): quebra seca
      if (line) { out.push(line); line = ""; }
      out.push(word.slice(0, w));
      word = word.slice(w);
    }
    if (!word) continue;
    if (line && line.length + 1 + word.length > w) { out.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}
const center = (text: string, w: number) => wrap(text, w).map((l) => " ".repeat(Math.floor((w - l.length) / 2)) + l);
function pair(left: string, right: string, w: number) {
  const max = w - right.length - 1;
  return `${left.slice(0, max).padEnd(max)} ${right}`;
}

export type StoreInfo = { name: string; operator: string };

/** Valor como o StarChef imprime no recibo (Decimal: ponto e 2 casas). */
const decimal = (c: number) => `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
/** Quantidade sem zeros sobrando: 2, 0.45. */
const quantity = (milli: number) => String(Number((milli / 1000).toFixed(3)));
const short = (iso: string) => { const d = new Date(iso); return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`; };

/**
 * Cupom de venda no modelo do StarChef (`printers/services.py`, `_customer_receipt_text` = `receipt.html` em texto):
 * cabeçalho da loja, pedido e atendimento, itens com o valor à direita (14 colunas), Subtotal/Serviço/Desconto/Entrega/TOTAL
 * e as formas de pagamento com o nome do cadastro. Montado aqui para sair também sem rede.
 */
export function saleReceipt(sale: Sale, o: { store: StoreInfo; number: number | string; at: string; columns: number; copy?: boolean; establishment?: Establishment; method?: (m: PayMethod) => string }): string {
  const w = o.columns, t = totals(sale), rule = "-".repeat(w), e = o.establishment, L: string[] = [];
  const value = (label: string, cents: number) => { const v = `R$ ${decimal(cents)}`, lw = w - 14; return `${label.slice(0, lw).padEnd(lw)}${v.padStart(14)}`; };
  const cut = (s: string) => s.slice(0, w);
  const name = e?.tradeName || o.store.name;
  L.push(...center(name.toUpperCase(), w), ...center("RECIBO DE VENDA - NAO E DOCUMENTO FISCAL", w));
  if (o.copy) L.push(...center("2a VIA", w));
  if (e) {
    L.push(cut(`CNPJ: ${e.cnpj || "-"}${e.ie ? ` - IE: ${e.ie}` : ""}`));
    let address = `${e.address} ${e.city}`.trim();
    if (e.state) address += `/${e.state}`;
    if (e.zip) address += ` - CEP ${e.zip}`;
    if (address) L.push(cut(address));
    if (e.phone) L.push(cut(`Telefone: ${e.phone}`));
  }
  L.push(rule, `Pedido nº ${o.number}`);
  const s = sale.service, commands = [...new Set(sale.items.filter((i) => !i.cancelled && i.command).map((i) => i.command!.label))];
  if (s?.kind === "delivery") {
    L.push("DELIVERY", cut(`Cliente: ${s.customerName}`));
    if (s.addressText) L.push(...wrap(s.addressText, w));
  } else if (s?.kind === "takeaway") L.push("RETIRADA", cut(`Cliente: ${s.customerName}`));
  else if (commands.length) {
    L.push("CONTA DE COMANDAS", ...commands.map((c) => cut(`Comanda: ${c}`)));
    if (s) L.push(cut(`Cliente: ${s.customerName}`));
  } else {
    L.push(sale.table ? cut(`Mesa: ${sale.table.number}`) : "BALCAO");
    if (s) L.push(cut(`Cliente: ${s.customerName}`));
  }
  if (o.store.operator) L.push(cut(`Operador: ${o.store.operator}`));
  L.push(`Data: ${short(o.at)}`, rule);
  for (const i of sale.items) {
    if (i.cancelled) continue;
    const label = i.unit === "KG" ? `${quantity(i.qtyMilli)} x ${i.description} ${decimal(i.unitCents)}/kg` : `${quantity(i.qtyMilli)} x ${i.description}`;
    L.push(value(label, grossOf(i)));
    if (i.options?.note) L.push(cut(`  OBS: ${i.options.note}`));
  }
  L.push(rule, value("Subtotal", t.subtotal), value("Serviço", t.surcharges), value("Desconto", t.discounts), ...(t.coupon > 0 ? [value(`Cupom ${sale.coupon?.code ?? ""}`.trim(), t.coupon)] : []), value("Entrega", 0), value("TOTAL", t.total));
  if (sale.payments.length) {
    L.push(rule, "FORMA(S) DE PAGAMENTO");
    // Troco depois do dinheiro; sem dinheiro (loja que dá troco de quem pagou a mais no cartão), depois da última forma.
    const at = sale.payments.findIndex((p) => p.method === "cash"), after = at >= 0 ? at : sale.payments.length - 1;
    sale.payments.forEach((p, n) => {
      L.push(value(o.method?.(p.method) || PAY[p.method], p.amountCents));
      if (n === after && t.change > 0) L.push(value("Troco", t.change));
    });
  }
  L.push(rule, ...center("Obrigado pela preferência!", w), "");
  return L.join("\n");
}

export type DanfeData = {
  snapshot: Snapshot; series: number; number: number; accessKey: string; protocol: string | null; issuedAt: string; contingency: boolean; portalUrl: string; hasQr: boolean; copy?: string;
};

export function danfe(d: DanfeData, columns: number): string {
  const w = columns, s = d.snapshot, e = s.issuer, rule = "-".repeat(w), L: string[] = [];
  const cnpj = /^\d{14}$/.test(e.cnpj) ? e.cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5") : e.cnpj;
  L.push(...center(e.tradeName || e.legalName, w), ...center(e.legalName, w), ...center(`CNPJ: ${cnpj} IE: ${e.ie}`, w), ...center(`${e.street}, ${e.number} - ${e.district} - ${e.city}/${e.uf}`, w), rule);
  L.push(...center("DOCUMENTO AUXILIAR DA NOTA FISCAL DE CONSUMIDOR ELETRONICA", w));
  if (s.environment === "2") L.push(rule, ...center("EMITIDA EM AMBIENTE DE HOMOLOGACAO", w), ...center("SEM VALOR FISCAL", w));
  if (d.contingency) L.push(rule, ...center("EMITIDA EM CONTINGENCIA", w), ...center("Pendente de autorizacao", w));
  L.push(rule, "COD DESCRICAO  QTD UN x VL UNIT  VL TOTAL");
  for (const l of s.lines) L.push(...wrap(`${l.code} ${l.description}`, w), pair(`  ${formatQty(l.qtyMilli, l.unit === "KG" ? "KG" : "UN")} ${l.unit} x ${money(l.unitCents)}`, money(l.vProd), w));
  const sum = (k: "vProd" | "vDesc" | "vOutro" | "approx") => s.lines.reduce((a, l) => a + l[k], 0);
  L.push(rule, pair("QTD. TOTAL DE ITENS", String(s.lines.length), w), pair("VALOR TOTAL R$", money(sum("vProd")), w));
  if (sum("vDesc")) L.push(pair("DESCONTO R$", money(-sum("vDesc")), w));
  if (sum("vOutro")) L.push(pair("ACRESCIMO R$", money(sum("vOutro")), w));
  L.push(pair("TOTAL A PAGAR R$", money(s.total), w), rule, pair("FORMA DE PAGAMENTO", "VALOR PAGO", w));
  for (const p of s.payments) L.push(pair(TPAG[p.tPag] ?? "OUTROS", money(p.cents), w));
  if (s.change) L.push(pair("TROCO", money(s.change), w));
  // Lei 12.741: sempre, mesmo zerado.
  L.push(rule, pair("TRIBUTOS TOTAIS INCIDENTES R$", money(sum("approx")), w), "(LEI FEDERAL 12.741/2012)", rule);
  L.push(...center("Consulte pela Chave de Acesso em", w), ...center(d.portalUrl || "(portal da SEFAZ da UF)", w), ...center(d.accessKey.replace(/(.{4})(?=.)/g, "$1 "), w), rule);
  L.push(...center(s.document ? `CONSUMIDOR - ${s.document.length === 11 ? "CPF" : "CNPJ"}: ${s.document}` : "CONSUMIDOR NAO IDENTIFICADO", w));
  const dest = destination(s);
  if (dest.name) L.push(...center(dest.name, w));
  if (dest.address.xLgr) {
    const x = dest.address;
    L.push(...center([`${x.xLgr}, ${x.nro}`, x.xCpl, x.xBairro, `${x.xMun}/${x.UF}`].filter(Boolean).join(" - "), w));
    if (x.Fone) L.push(...center(`Fone: ${x.Fone}`, w));
  }
  L.push(...center(`NFC-e n. ${d.number} Serie ${d.series}`, w), ...center(`Emissao: ${when(d.issuedAt)}`, w));
  if (!d.hasQr) L.push(...center("QR CODE INDISPONIVEL: CONSULTE PELA CHAVE", w));
  if (d.copy) L.push(...center(d.copy, w));
  if (d.protocol) L.push(...center(`PROTOCOLO DE AUTORIZACAO: ${d.protocol}`, w));
  if (dest.note) L.push(rule, ...wrap(dest.note, w));
  return L.join("\n");
}

export function testTicket(columns: number, name: string): string {
  return ["TESTE DE IMPRESSAO", "-".repeat(columns), ...wrap(`Impressora: ${name}`, columns), `Colunas: ${columns}`, "1234567890".repeat(5).slice(0, columns), "Acentos: acao, cafe, pao", "-".repeat(columns), "StarChef Desktop"].join("\n");
}

/** Comprovantes do caixa, no conteúdo do StarChef (`printers/cash_documents.py`), montados aqui para saírem e reimprimirem sem rede. */
export type CashPaper =
  | { doc: "opening"; at: string; station: string; operator: string; openingCents: number; approval: string | null }
  | { doc: "withdrawal" | "supply"; at: string; station: string; operator: string; amountCents: number; reason: string; approval: string | null }
  | { doc: "closing"; openedAt: string; at: string; station: string; operator: string; countedCents: number; differenceCents: number; approval: string | null; sales: number; cancelled: number; withinTolerance?: boolean;
      summary: { openingCents: number; cashSalesCents: number; suppliesCents: number; withdrawalsCents: number; expectedCents: number }; methods: { method: string; cents: number }[] };

export function cashPaper(d: CashPaper, o: { store: string; terminal: string; columns: number; copy?: boolean; now?: Date }): string {
  const w = o.columns, rule = "-".repeat(w), sign = "_".repeat(Math.min(30, w));
  const TITLE = { opening: "COMPROVANTE DE ABERTURA DE CAIXA", withdrawal: "COMPROVANTE DE SANGRIA DE CAIXA", supply: "COMPROVANTE DE SUPRIMENTO DE CAIXA", closing: "RELATORIO DE FECHAMENTO DE CAIXA" } as const;
  const note = (label: string, text: string | null) => (text?.trim() ? wrap(`${label}: ${text.trim()}`, w) : []);
  const who = [d.station && `Caixa: ${d.station}`, d.operator && `Operador: ${d.operator}`, o.terminal && `Terminal: ${o.terminal}`].filter(Boolean).map((x) => String(x).slice(0, w));
  const L: string[] = [...center(o.store, w), rule, ...center(TITLE[d.doc], w)];
  if (o.copy) L.push(...center("2a VIA", w));
  L.push(rule);
  if (d.doc === "opening") {
    L.push(`Data: ${when(d.at)}`, ...who, rule, pair("Valor inserido (troco)", money(d.openingCents), w), "Motivo: Fundo de troco inicial");
    if (d.approval) L.push(rule, ...center("DIVERGENCIA AUTORIZADA NA ABERTURA", w), "Autorizado por: senha do restaurante", ...note("Justificativa", d.approval));
    L.push(rule, `Assinatura: ${sign}`.slice(0, w));
  } else if (d.doc === "withdrawal" || d.doc === "supply") {
    L.push(`Data: ${when(d.at)}`, ...who, d.approval ? "Autorizado por: senha do restaurante" : "Autorizacao: aguardando gerente", rule,
      pair(d.doc === "withdrawal" ? "Valor retirado" : "Valor inserido", money(d.amountCents), w), ...note("Motivo", d.reason || "Sem motivo"), ...note("Justificativa", d.approval),
      rule, "Assinatura do operador:", "", sign, "", "Assinatura do responsavel:", "", sign);
  } else if (d.doc === "closing") {
    const s = d.summary;
    L.push(`Abertura: ${when(d.openedAt)}`, `Fechamento: ${when(d.at)}`, ...who, rule,
      pair("Fundo de troco", money(s.openingCents), w), pair("(+) Vendas em dinheiro", money(s.cashSalesCents), w), pair("(+) Suprimentos", money(s.suppliesCents), w),
      pair("(-) Sangrias", money(s.withdrawalsCents), w), pair("(=) Esperado em caixa", money(s.expectedCents), w), pair("Valor contado", money(d.countedCents), w), pair("Diferenca", money(d.differenceCents), w),
      rule, ...center("VENDAS POR FORMA DE PAGAMENTO", w), ...d.methods.map((m) => pair(PAY[m.method as keyof typeof PAY] ?? m.method.toUpperCase(), money(m.cents), w)),
      pair("Total de vendas", money(d.methods.reduce((a, m) => a + m.cents, 0)), w), `Vendas: ${d.sales}${d.cancelled ? ` (${d.cancelled} cancelada${d.cancelled > 1 ? "s" : ""})` : ""}`, rule,
      // diferença dentro da margem da loja não pede autorização: não fica "aguardando" para sempre no papel
      `Status: ${d.differenceCents === 0 || (d.withinTolerance && !d.approval) ? "FECHADO" : d.approval ? "FECHADO COM DIVERGENCIA" : "AGUARDANDO APROVACAO GERENCIAL"}`);
    if (d.approval) L.push("Autorizado por: senha do restaurante", ...note("Justificativa", d.approval));
    L.push("Assinatura do gerente:", "", sign);
  }
  L.push(rule, `Impresso em ${when((o.now ?? new Date()).toISOString())}`, "");
  return L.join("\n");
}
