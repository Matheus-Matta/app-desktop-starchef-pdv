/**
 * Cobranças TEF. Regras que não podem quebrar:
 * - a cobrança é gravada ANTES de ir ao pinpad: queda no meio vira consulta, nunca dinheiro perdido;
 * - só é confirmada DEPOIS da venda gravada; sem venda, é desfeita;
 * - a tela não diz o que foi pago: a venda só aceita cobrança aprovada aqui, com a mesma forma e o mesmo valor.
 */
import { randomUUID } from "node:crypto";

import { type Sale, parseSale, totals } from "../../shared/sale.ts";
import type { TefInfo, TefPayment } from "../../shared/ipc.ts";
import type { Handle } from "../database/index.ts";
import { audit, DomainError, nowIso, type Q } from "../services/common.ts";
import type { TefApproval, TefMethod, TefProvider } from "./provider.ts";

type Row = { id: string; sale_id: string; method: TefMethod; amount_cents: number; status: string; nsu: string; message: string };
const ELECTRONIC = ["pix", "credit", "debit", "voucher"];

/** Dentro da transação da venda: confere as cobranças usadas e as marca para confirmar. */
export function claimTef(h: Handle, sale: Sale) {
  const used = sale.payments.filter((p) => p.tefId);
  if (new Set(used.map((p) => p.tefId)).size !== used.length) throw new DomainError("Cobrança TEF repetida na venda.");
  for (const p of used) {
    const t = h.raw.prepare("SELECT * FROM tef_transactions WHERE id=?").get(p.tefId) as Row | undefined;
    if (!t || t.sale_id !== sale.id || t.status !== "approved" || t.method !== p.method || t.amount_cents !== p.amountCents) throw new DomainError("Pagamento TEF não confere com a cobrança aprovada. Remova o pagamento e cobre de novo.");
    h.raw.prepare("UPDATE tef_transactions SET status='confirming', updated_at=? WHERE id=?").run(nowIso(), t.id);
  }
  // Aprovada e fora da venda: o cliente pagaria sem a venda contar.
  const left = h.raw.prepare("SELECT count(*) n FROM tef_transactions WHERE sale_id=? AND status IN ('started','approved','undoing')").get(sale.id) as { n: number };
  if (left.n > 0) throw new DomainError("Há uma cobrança TEF desta venda sem conclusão. Aguarde ou desfaça antes de finalizar.");
}

/** Dados do cartão para a nota, por pagamento TEF. */
export function tefApproval(h: Handle, id: string): TefApproval | null {
  const r = h.raw.prepare("SELECT approval FROM tef_transactions WHERE id=?").get(id) as { approval: string | null } | undefined;
  return r?.approval ? (JSON.parse(r.approval) as TefApproval) : null;
}

export class TefService {
  private active: { id: string; abort: AbortController } | null = null;
  private settling = false;
  private readonly d: { provider: () => TefProvider | null; onMessage: (text: string) => void };
  constructor(d: { provider: () => TefProvider | null; onMessage: (text: string) => void }) { this.d = d; }

  info(h: Handle): TefInfo {
    const p = this.d.provider();
    const pending = (h.raw.prepare("SELECT count(*) n FROM tef_transactions WHERE status IN ('started','confirming','undoing')").get() as { n: number }).n;
    return { provider: p?.name ?? null, methods: p ? [...p.methods] : [], pending };
  }

  async charge(h: Handle, input: { sale: unknown; method: unknown; amountCents: unknown }, operatorId: string | null): Promise<TefPayment> {
    const p = this.d.provider();
    if (!p) throw new DomainError("Nenhum TEF instalado neste terminal.");
    if (this.active) throw new DomainError("Já há uma cobrança em andamento.");
    const sale = parseSale(input.sale), method = input.method as TefMethod, amount = input.amountCents as number;
    if (!ELECTRONIC.includes(method) || !p.methods.includes(method)) throw new DomainError("Esta forma de pagamento não é integrada.");
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > totals(sale).remaining) throw new DomainError("Valor inválido para a cobrança.");
    if (h.raw.prepare("SELECT 1 FROM sales WHERE id=?").get(sale.id)) throw new DomainError("Esta venda já foi concluída.");
    if (h.raw.prepare("SELECT 1 FROM tef_transactions WHERE sale_id=? AND status IN ('started','undoing')").get(sale.id)) throw new DomainError("A cobrança anterior desta venda ainda não tem resultado. Aguarde.");
    const id = randomUUID(), c = { id, method, amountCents: amount }, at = nowIso();
    h.raw.prepare("INSERT INTO tef_transactions (id,sale_id,provider,method,amount_cents,status,nsu,message,operator_id,created_at,updated_at) VALUES (?,?,?,?,?,'started','','',?,?,?)").run(id, sale.id, p.name, method, amount, operatorId, at, at);
    const abort = new AbortController();
    this.active = { id, abort };
    try {
      const r = await p.charge(c, this.d.onMessage, abort.signal).catch(() => ({ status: "unknown" as const, message: "Sem resposta do TEF." }));
      if (!h.raw.open) throw new DomainError("A sessão mudou durante a cobrança."); // fica "started": a recuperação consulta
      if (r.status === "unknown") throw new DomainError(`${r.message} A situação será consultada; não cobre de novo ainda.`);
      if (r.status === "declined") {
        this.set(h, id, "declined", r.message);
        throw new DomainError(r.message || "Pagamento não aprovado.");
      }
      h.raw.transaction(() => {
        h.raw.prepare("UPDATE tef_transactions SET status='approved', nsu=?, approval=?, updated_at=? WHERE id=?").run(r.approval.nsu, JSON.stringify(r.approval), nowIso(), id);
        audit(h.db as unknown as Q, "tef.approved", "tef_transaction", id, `${method} ${amount}`, operatorId);
      })();
      return { tefId: id, reference: r.approval.nsu };
    } finally {
      this.active = null;
    }
  }

  /** O operador desistiu: o resultado ainda vem pela própria cobrança. */
  abort() { this.active?.abort.abort(); }

  /** Pagamento removido da venda. A remoção na tela só acontece depois do desfazimento aceito. */
  async undo(h: Handle, id: string, operatorId: string | null): Promise<void> {
    const t = h.raw.prepare("SELECT * FROM tef_transactions WHERE id=?").get(id) as Row | undefined;
    if (!t) throw new DomainError("Cobrança não encontrada.");
    if (t.status === "undone" || t.status === "declined") return;
    if (t.status !== "approved" && t.status !== "undoing") throw new DomainError("Esta cobrança não pode mais ser desfeita aqui.");
    this.set(h, id, "undoing", "");
    audit(h.db as unknown as Q, "tef.undo", "tef_transaction", id, "", operatorId);
    if (!(await this.settleOne(h, { ...t, status: "undoing" }))) throw new DomainError("O TEF ainda não desfez a cobrança. Tente de novo em instantes.");
  }

  /** Ao abrir a loja: aprovada que não está em nenhuma venda guardada é desfeita. */
  async recover(h: Handle): Promise<void> {
    const kept = new Set<string>();
    for (const r of h.raw.prepare("SELECT payload FROM sale_drafts").all() as { payload: string }[]) {
      try { for (const p of parseSale(JSON.parse(r.payload)).payments) if (p.tefId) kept.add(p.tefId); } catch { /* rascunho ilegível é tratado ao carregar */ }
    }
    for (const t of h.raw.prepare("SELECT id FROM tef_transactions WHERE status='approved'").all() as { id: string }[]) if (!kept.has(t.id)) this.set(h, t.id, "undoing", "");
    await this.settle(h);
  }

  /** Conclui o que ficou pela metade: confirma, desfaz ou consulta. */
  async settle(h: Handle): Promise<void> {
    if (this.settling) return;
    this.settling = true;
    try {
      for (const t of h.raw.prepare("SELECT * FROM tef_transactions WHERE status IN ('started','confirming','undoing') ORDER BY created_at").all() as Row[]) {
        if (!h.raw.open) return;
        if (t.id !== this.active?.id) await this.settleOne(h, t);
      }
    } finally {
      this.settling = false;
    }
  }

  private async settleOne(h: Handle, t: Row): Promise<boolean> {
    const p = this.d.provider();
    if (!p) return false;
    const c = { id: t.id, method: t.method, amountCents: t.amount_cents };
    try {
      if (t.status === "started") {
        const r = await p.query(c);
        if (!h.raw.open || r.status === "unknown") return false;
        if (r.status === "declined") return this.set(h, t.id, "declined", r.message);
        this.set(h, t.id, "undoing", ""); // aprovada sem a venda saber: o cliente cobraria de novo
        t = { ...t, status: "undoing" };
      }
      if (t.status === "confirming") await p.confirm(c);
      else await p.undo(c);
      return h.raw.open && this.set(h, t.id, t.status === "confirming" ? "confirmed" : "undone", "");
    } catch (e) {
      if (h.raw.open) h.raw.prepare("UPDATE tef_transactions SET message=?, updated_at=? WHERE id=?").run((e instanceof Error ? e.message : "erro").slice(0, 200), nowIso(), t.id);
      return false;
    }
  }

  private set(h: Handle, id: string, status: string, message: string): true {
    h.raw.prepare("UPDATE tef_transactions SET status=?, message=?, updated_at=? WHERE id=?").run(status, message.slice(0, 200), nowIso(), id);
    return true;
  }
}
