/** Impressão do terminal: um trabalho por vez, na ordem. Falha nunca interfere na venda: avisa e permite reimprimir. */
import type { Handle } from "../../database/index.ts";
import type { DocRow } from "../../fiscal/documents.ts";
import type { Snapshot } from "../../fiscal/ini.ts";
import { loadReference, methodFor, nfceMode } from "../../backend/reference.ts";
import { loadKit } from "../../fiscal/kit.ts";
import { DomainError, nowIso } from "../../services/common.ts";
import { loadSale } from "../../services/sales.ts";
import type { PrinterSettings } from "../../../shared/printer.ts";
import type { DanfeQuestion } from "../../../shared/ipc.ts";
import type { PayMethod } from "../../../shared/sale.ts";
import { drawerPulse, ticket } from "./escpos.ts";
import { cashPaper, type CashPaper, danfe, saleReceipt, type StoreInfo, testTicket } from "./receipts.ts";

export type PrintDeps = {
  send: (p: PrinterSettings, bytes: Uint8Array) => Promise<void>; store: () => StoreInfo; onError: (message: string) => void;
  /** Loja com "Perguntar antes de imprimir a NFC-e": a tela pergunta e responde por `asked`. */
  ask?: (q: DanfeQuestion) => void;
};

/** A emissão deste terminal, para a loja que emite ao confirmar a impressão (ligada depois: o fiscal sobe à parte). */
export type PrintFiscal = {
  /** Este terminal emite a NFC-e das vendas dele? (senão é a nuvem, que segue o modo da loja por conta própria) */
  here: (h: Handle) => boolean;
  /** Cria a nota da venda agora e devolve o id (o "sim" da pergunta). */
  issue: (h: Handle, saleId: string) => string;
  /** Registra a resposta da pergunta (auditoria). */
  answered: (h: Handle, saleId: string, yes: boolean) => void;
};

/** DANFE que ficou para trás (impressora desligada) não sai sozinho horas depois, no meio de outro atendimento. */
const FRESH_MS = 10 * 60_000;
/** Nota que não vira DANFE (recusada, bloqueada, cancelada). */
const UNPRINTABLE = new Set(["blocked", "rejected", "cancelled"]);

/**
 * Texto montado pelo StarChef em 48 colunas, na largura DESTA impressora: o centralizado é recentrado, "descrição  valor"
 * fica com o valor na direita, o tracejado acompanha, e o resto é cortado em linhas (a térmica quebraria no meio).
 */
export function fit(text: string, columns: number): string {
  return text.split("\n").flatMap((raw) => {
    const line = raw.trimEnd(), body = line.trim();
    if (!body) return [""];
    if (/^-+$/.test(body)) return ["-".repeat(columns)];
    // centralizado lá (começa com espaço): centraliza de novo nesta largura
    if (/^\s/.test(line) && body.length <= columns) return [" ".repeat(Math.floor((columns - body.length) / 2)) + body];
    if (line.length <= columns) return [line];
    const pair = /^(\S.*?)\s{2,}((?:R\$ ?)?\S+)$/.exec(line); // "R$ 10.00" é um valor só
    if (pair) {
      const [, left, value] = pair as unknown as [string, string, string];
      const room = columns - value.length - 1;
      return room >= 8 ? [`${left.slice(0, room).padEnd(room)} ${value}`] : [left.slice(0, columns), value.padStart(columns)];
    }
    const out: string[] = [];
    for (let rest = body; rest; rest = rest.slice(columns)) out.push(rest.slice(0, columns));
    return out;
  }).join("\n");
}

export class PrintService {
  private settings: PrinterSettings | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Resposta ao "Imprimir a NFC-e?", perguntado ao concluir a venda (antes de a nota sair): sim = o DANFE sai sozinho
   * assim que a nota ficar pronta; não = não sai. Sem resposta ainda, a nota pronta espera.
   */
  private readonly wanted = new Map<string, boolean>();
  private readonly d: PrintDeps;
  private fiscal: PrintFiscal | null = null;
  constructor(d: PrintDeps) { this.d = d; }

  useFiscal(f: PrintFiscal) { this.fiscal = f; }

  /** A venda espera o "Imprimir a NFC-e?" para ter nota: loja que emite ao confirmar a impressão, por este terminal. */
  private issuesOnPrint(h: Handle, saleId: string) {
    return !!this.d.ask && !!this.fiscal?.here(h) && nfceMode(h) === "on_print" && !h.raw.prepare("SELECT 1 FROM fiscal_documents WHERE sale_id=?").get(saleId);
  }

  configure(s: PrinterSettings | null) { this.settings = s; }

  private job(bytes: Uint8Array, p: PrinterSettings): Promise<void> {
    const run = this.queue.then(() => this.d.send(p, bytes));
    this.queue = run.catch(() => undefined);
    return run;
  }
  private auto(run: Promise<void>) { run.catch((e: unknown) => this.d.onError(e instanceof Error ? e.message : "Falha na impressora.")); }
  private need(): PrinterSettings {
    if (!this.settings) throw new DomainError("Nenhuma impressora configurada (F8 › Equipamentos).");
    return this.settings;
  }

  /** Depois da venda gravada: gaveta (se entrou dinheiro) e cupom (se não houver NFC-e). */
  afterSale(h: Handle, saleId: string) {
    const p = this.settings, sale = p ? loadSale(h, saleId) : null;
    if (!p || !sale) return;
    const open = p.drawer && sale.payments.some((x) => x.method === "cash");
    const fiscal = h.raw.prepare("SELECT status FROM fiscal_documents WHERE sale_id=?").get(saleId) as { status: string } | undefined;
    // "Imprimir recibo automaticamente" da loja (StarChef) e a impressora deste terminal precisam estar ligados.
    const auto = p.autoReceipt && loadReference(h).printing?.autoReceipt !== false;
    // Emite ao confirmar a impressão: a pergunta vem sempre (é ela que emite); o recibo só se a resposta for não.
    if (this.issuesOnPrint(h, saleId)) {
      if (open) this.auto(this.job(Uint8Array.from(drawerPulse(p)), p));
      this.d.ask!({ docId: "", saleId, number: null, contingency: false, issue: true });
      return;
    }
    // Com nota a caminho o DANFE é o comprovante; nota bloqueada não deixa o cliente sem papel.
    if (auto && (!fiscal || fiscal.status === "blocked")) this.auto(this.job(this.receiptBytes(h, saleId, p, open, false), p));
    else if (open) this.auto(this.job(Uint8Array.from(drawerPulse(p)), p));
    // "Perguntar antes de imprimir a NFC-e": pergunta já, enquanto a nota é emitida, para o papel sair assim que ela ficar pronta.
    const doc = h.raw.prepare("SELECT id, number, status, message FROM fiscal_documents WHERE sale_id=?").get(saleId) as { id: string; number: number | null; status: string; message: string } | undefined;
    if (!doc || !this.asking(h)) return;
    if (!UNPRINTABLE.has(doc.status)) this.d.ask!({ docId: doc.id, saleId, number: doc.number, contingency: doc.status === "contingency" });
    // Bloqueada já na venda (cadastro fiscal): não há nota nem contingência possível. Sem o cupom automático, a pergunta
    // aparece com o motivo e o "sim" imprime o cupom não fiscal — o cliente não sai sem papel e o caixa fica sabendo.
    else if (doc.status === "blocked" && !auto) this.d.ask!({ docId: doc.id, saleId, number: null, contingency: false, problem: doc.message || "Nota bloqueada." });
  }

  private asking(h: Handle) { return !!this.settings?.autoDanfe && !!this.d.ask && loadReference(h).printing?.askDanfe === true; }

  private receiptBytes(h: Handle, saleId: string, p: PrinterSettings, openDrawer: boolean, copy: boolean) {
    const sale = loadSale(h, saleId), row = h.raw.prepare("SELECT number, remote_number, completed_at FROM sales WHERE id=?").get(saleId) as { number: number; remote_number: string | null; completed_at: string } | undefined;
    if (!sale || !row) throw new DomainError("Venda não encontrada.");
    const ref = loadReference(h), name = (m: PayMethod) => ref.methods.find((x) => x.id === methodFor(ref, m))?.name ?? "";
    // O número do pedido no StarChef, quando a venda já chegou lá; antes disso, o desta venda aqui.
    return ticket(saleReceipt(sale, { store: this.d.store(), number: row.remote_number ?? row.number, at: row.completed_at, columns: p.columns, copy, establishment: ref.establishment, method: name }), p, { openDrawer });
  }

  private danfeBytes(h: Handle, doc: DocRow, p: PrinterSettings, copy?: string) {
    if (!doc.access_key || !doc.issued_at) throw new DomainError("Nota ainda sem chave de acesso.");
    return ticket(danfe({ snapshot: JSON.parse(doc.snapshot) as Snapshot, series: doc.series, number: doc.number, accessKey: doc.access_key, protocol: doc.protocol, issuedAt: doc.issued_at,
      contingency: doc.status === "contingency", portalUrl: loadKit(h)?.portalUrl ?? "", hasQr: !!doc.qrcode, copy }, p.columns), p, { qr: doc.qrcode });
  }

  /** Marca antes de imprimir: falha no papel se resolve reimprimindo, nunca repetindo sozinho. Falso = outra chamada já levou. */
  private claim(h: Handle, docId: string) {
    return h.raw.prepare("UPDATE fiscal_documents SET printed_at=? WHERE id=? AND printed_at IS NULL").run(nowIso(), docId).changes === 1;
  }

  /** Chamado quando a fila fiscal anda. Cada nota sai uma vez; contingência sai em duas vias. */
  afterFiscal(h: Handle, now = Date.now()) {
    const p = this.settings;
    if (!p || !h.raw.open) return;
    // DANFE automático desligado aqui: só sai o que o operador pediu na pergunta que emite
    if (!p.autoDanfe && ![...this.wanted.values()].some(Boolean)) return;
    const ask = this.asking(h);
    // Pediram o DANFE e a nota não saiu: avisa uma vez (o cliente está esperando o papel).
    for (const [id, yes] of this.wanted) {
      const d = h.raw.prepare("SELECT number, status, message, created_at, printed_at FROM fiscal_documents WHERE id=?").get(id) as { number: number; status: string; message: string; created_at: string; printed_at: string | null } | undefined;
      if (!d || d.printed_at) { this.wanted.delete(id); continue; }
      if (UNPRINTABLE.has(d.status)) {
        this.wanted.delete(id);
        if (yes) this.d.onError(`NFC-e nº ${d.number} não saiu${d.message ? `: ${d.message}` : "."} O DANFE não foi impresso.`);
      } else if ((d.status === "authorized" || d.status === "contingency") && Date.parse(d.created_at) < now - FRESH_MS) {
        // Ficou pronta tarde demais para sair sozinha (o cliente pode já ter ido): quem pediu fica sabendo.
        this.wanted.delete(id);
        if (yes) this.d.onError(`NFC-e nº ${d.number} demorou mais de 10 minutos e o DANFE não saiu sozinho. Se o cliente ainda quiser, imprima pela tela Pedidos.`);
      }
    }
    const rows = h.raw.prepare("SELECT * FROM fiscal_documents WHERE status IN ('authorized','contingency') AND printed_at IS NULL AND created_at >= ? ORDER BY created_at").all(new Date(now - FRESH_MS).toISOString()) as DocRow[];
    for (const doc of rows) {
      const answer = this.wanted.get(doc.id);
      if (!p.autoDanfe && answer !== true) continue;
      if (ask && answer === undefined) continue; // ainda sem resposta: sai quando o operador disser sim
      this.wanted.delete(doc.id);
      if (!this.claim(h, doc.id) || answer === false) continue;
      this.auto(this.printCopies(h, doc, p));
    }
  }

  private printCopies(h: Handle, doc: DocRow, p: PrinterSettings) {
    const copies = doc.status === "contingency" ? ["Via Consumidor", "Via Estabelecimento"] : ["Via Consumidor"];
    const runs = copies.map((copy) => this.job(this.danfeBytes(h, doc, p, copy), p));
    return Promise.all(runs).then(() => undefined);
  }

  /**
   * "Sim" ao "Imprimir a NFC-e?": as mesmas vias que sairiam sozinhas. Nota pronta sai agora (devolve true);
   * ainda sendo emitida, sai sozinha quando ficar pronta (false).
   */
  async asked(h: Handle, docId: string, saleId = ""): Promise<boolean> {
    if (!docId && saleId) { // a pergunta que emite: a nota nasce agora (mesmo que a impressora tenha sumido) e o DANFE sai quando ela ficar pronta
      if (!this.fiscal) throw new DomainError("A emissão deste terminal não está pronta. Tente pelo botão Nota fiscal do pedido.");
      try {
        docId = this.fiscal.issue(h, saleId);
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        // A pergunta tomou o lugar do recibo: sem nota, o cliente ainda sai com o cupom não fiscal.
        const p = this.settings;
        if (p) await this.job(this.receiptBytes(h, saleId, p, false, false), p).catch(() => undefined);
        throw new DomainError(`NFC-e não emitida: ${e.message}${p ? " O cupom não fiscal foi impresso." : ""}`);
      }
      this.fiscal.answered(h, saleId, true);
    }
    const p = this.need();
    const doc = h.raw.prepare("SELECT * FROM fiscal_documents WHERE id=?").get(docId) as DocRow | undefined;
    if (doc?.status === "blocked") { // sem nota: o cupom não fiscal
      this.soldHere(h, doc.sale_id);
      await this.job(this.receiptBytes(h, doc.sale_id, p, false, false), p);
      return true;
    }
    if (!doc || UNPRINTABLE.has(doc.status)) throw new DomainError(doc?.message ? `Esta nota não saiu: ${doc.message}` : "Esta nota não está mais disponível para imprimir.");
    this.soldHere(h, doc.sale_id);
    if (doc.status !== "authorized" && doc.status !== "contingency") {
      this.wanted.set(docId, true);
      return false;
    }
    this.wanted.delete(docId);
    this.claim(h, docId);
    await this.printCopies(h, doc, p);
    return true;
  }

  /** "Não imprimir": a nota segue normalmente, só o papel não sai. */
  declined(h: Handle, docId: string, saleId = "") {
    if (!docId && saleId) { // sem nota, por escolha: o recibo da loja sai, como numa venda sem NFC-e
      this.fiscal?.answered(h, saleId, false);
      const p = this.settings;
      if (p?.autoReceipt && loadReference(h).printing?.autoReceipt !== false) this.auto(this.job(this.receiptBytes(h, saleId, p, false, false), p));
      return;
    }
    this.wanted.set(docId, false);
    this.afterFiscal(h);
  }

  /** Última venda deste terminal: DANFE se a nota existir, senão o cupom (2ª via). */
  async reprint(h: Handle, saleId?: string): Promise<void> {
    const p = this.need();
    const sale = h.raw.prepare(saleId ? "SELECT id FROM sales WHERE id=?" : "SELECT id FROM sales ORDER BY number DESC LIMIT 1").get(...(saleId ? [saleId] : [])) as { id: string } | undefined;
    if (!sale) throw new DomainError("Nenhuma venda para reimprimir.");
    if ((h.raw.prepare("SELECT status s FROM sales WHERE id=?").get(sale.id) as { s: string }).s === "cancelled") throw new DomainError("Venda cancelada não é reimpressa.");
    const doc = h.raw.prepare("SELECT * FROM fiscal_documents WHERE sale_id=? AND status IN ('authorized','contingency')").get(sale.id) as DocRow | undefined;
    await this.job(doc ? this.danfeBytes(h, doc, p, "Via Consumidor") : this.receiptBytes(h, sale.id, p, false, true), p);
  }

  private soldHere(h: Handle, saleId: string) {
    const s = h.raw.prepare("SELECT status FROM sales WHERE id=?").get(saleId) as { status: string } | undefined;
    if (!s) throw new DomainError("Esta venda não foi feita neste terminal: imprima pelo StarChef.");
    if (s.status === "cancelled") throw new DomainError("Venda cancelada não é reimpressa.");
  }

  /** Cupom NÃO fiscal (2ª via), mesmo quando a venda tem nota. */
  async receipt(h: Handle, saleId: string): Promise<void> {
    const p = this.need();
    this.soldHere(h, saleId);
    await this.job(this.receiptBytes(h, saleId, p, false, true), p);
  }

  /** DANFE NFC-e da venda. */
  async note(h: Handle, saleId: string): Promise<void> {
    const p = this.need();
    this.soldHere(h, saleId);
    const doc = h.raw.prepare("SELECT * FROM fiscal_documents WHERE sale_id=? AND status IN ('authorized','contingency')").get(saleId) as DocRow | undefined;
    if (!doc) throw new DomainError("Esta venda não tem NFC-e autorizada para imprimir.");
    await this.job(this.danfeBytes(h, doc, p, "Via Consumidor"), p);
  }

  /** Comprovante do caixa. A via original abre a gaveta (se configurada); reimpressão sai como 2ª via. */
  async cash(paper: CashPaper, terminal: string, copy: boolean): Promise<void> {
    const p = this.need();
    await this.job(ticket(cashPaper(paper, { store: this.d.store().name, terminal, columns: p.columns, copy }), p, { openDrawer: !copy && p.drawer }), p);
  }
  /** Logo depois da operação: sem impressora não imprime; falha vira aviso na tela. */
  autoCash(paper: CashPaper, terminal: string) { if (this.settings) this.auto(this.cash(paper, terminal, false)); }

  /** Texto pronto (etiqueta da pesagem) na impressora do cupom, esperando sair: a falha volta para quem pediu. */
  text(text: string) { const p = this.need(); return this.job(ticket(fit(text, p.columns), p), p); }

  /** Texto pronto do StarChef (comprovante de cancelamento): na impressora do cupom; falha vira aviso na tela. */
  autoText(text: string) { const p = this.settings; if (p && text.trim()) this.auto(this.job(ticket(fit(text, p.columns), p), p)); }

  /** Outro serviço imprimindo na MESMA impressora do cupom: entra na fila dela. */
  raw(p: PrinterSettings, bytes: Uint8Array) { return this.settings && this.settings.connection === p.connection && this.settings.target === p.target ? this.job(bytes, p) : this.d.send(p, bytes); }

  test(p: PrinterSettings) { return this.job(ticket(testTicket(p.columns, p.target), p), p); }
  drawer(p: PrinterSettings) { return this.job(Uint8Array.from(drawerPulse(p)), p); }
}
