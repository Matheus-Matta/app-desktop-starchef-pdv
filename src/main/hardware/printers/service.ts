/** Impressão do terminal: um trabalho por vez, na ordem. Falha nunca interfere na venda: avisa e permite reimprimir. */
import type { Handle } from "../../database/index.ts";
import type { DocRow } from "../../fiscal/documents.ts";
import type { Snapshot } from "../../fiscal/ini.ts";
import { loadReference, methodFor } from "../../backend/reference.ts";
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

/** DANFE que ficou para trás (impressora desligada) não sai sozinho horas depois, no meio de outro atendimento. */
const FRESH_MS = 10 * 60_000;

export class PrintService {
  private settings: PrinterSettings | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly d: PrintDeps;
  constructor(d: PrintDeps) { this.d = d; }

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
    // Com nota a caminho o DANFE é o comprovante; nota bloqueada não deixa o cliente sem papel.
    if (auto && (!fiscal || fiscal.status === "blocked")) this.auto(this.job(this.receiptBytes(h, saleId, p, open, false), p));
    else if (open) this.auto(this.job(Uint8Array.from(drawerPulse(p)), p));
  }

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

  /** Chamado quando a fila fiscal anda. Cada nota sai (ou é perguntada) uma vez; contingência sai em duas vias. */
  afterFiscal(h: Handle, now = Date.now()) {
    const p = this.settings;
    if (!p?.autoDanfe || !h.raw.open) return;
    const rows = h.raw.prepare("SELECT * FROM fiscal_documents WHERE status IN ('authorized','contingency') AND printed_at IS NULL AND created_at >= ? ORDER BY created_at").all(new Date(now - FRESH_MS).toISOString()) as DocRow[];
    const ask = this.d.ask && loadReference(h).printing?.askDanfe === true;
    for (const doc of rows) {
      // Marcado antes de imprimir: falha no papel se resolve reimprimindo, nunca repetindo sozinho.
      h.raw.prepare("UPDATE fiscal_documents SET printed_at=? WHERE id=?").run(nowIso(), doc.id);
      // "Perguntar antes de imprimir a NFC-e" da loja: a nota já existe; só o papel depende da resposta.
      if (ask) this.d.ask!({ docId: doc.id, saleId: doc.sale_id, number: doc.number, contingency: doc.status === "contingency" });
      else this.auto(this.printCopies(h, doc, p));
    }
  }

  private printCopies(h: Handle, doc: DocRow, p: PrinterSettings) {
    const copies = doc.status === "contingency" ? ["Via Consumidor", "Via Estabelecimento"] : ["Via Consumidor"];
    const runs = copies.map((copy) => this.job(this.danfeBytes(h, doc, p, copy), p));
    return Promise.all(runs).then(() => undefined);
  }

  /** "Sim" ao "Imprimir a NFC-e?": as mesmas vias que sairiam sozinhas. */
  async asked(h: Handle, docId: string): Promise<void> {
    const p = this.need();
    const doc = h.raw.prepare("SELECT * FROM fiscal_documents WHERE id=? AND status IN ('authorized','contingency')").get(docId) as DocRow | undefined;
    if (!doc) throw new DomainError("Esta nota não está mais disponível para imprimir.");
    this.soldHere(h, doc.sale_id);
    await this.printCopies(h, doc, p);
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

  /** Outro serviço imprimindo na MESMA impressora do cupom: entra na fila dela. */
  raw(p: PrinterSettings, bytes: Uint8Array) { return this.settings && this.settings.connection === p.connection && this.settings.target === p.target ? this.job(bytes, p) : this.d.send(p, bytes); }

  test(p: PrinterSettings) { return this.job(ticket(testTicket(p.columns, p.target), p), p); }
  drawer(p: PrinterSettings) { return this.job(Uint8Array.from(drawerPulse(p)), p); }
}
