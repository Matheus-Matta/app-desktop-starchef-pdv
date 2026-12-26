/**
 * Cancelamento de venda concluída. Só online: a senha do restaurante nunca entra em fila nem em disco.
 * Ordem: senha do restaurante (conferida aqui com o hash recém-baixado) → SEFAZ → registro da nota → pedido no StarChef → venda local. Cada passo feito fica gravado, e
 * repetir o cancelamento continua de onde parou (a nota já cancelada não é cancelada de novo).
 */
import { type ApiClient, ApiError, OfflineError, SessionExpired } from "../backend/api.ts";
import type { Handle } from "../database/index.ts";
import type { CancelInput, OrderDetail, SaleSummary } from "../../shared/ipc.ts";
import { formatQty } from "../../shared/money.ts";
import { audit, DomainError, nowIso, type Q, terminalId } from "./common.ts";
import { orderTypeOf } from "./coupons.ts";
import { loadSale } from "./sales.ts";

export type NoteCanceller = (h: Handle, documentId: string, reason: string) => Promise<void>;
export type CancelContext = { h: Handle; api: ApiClient; operatorId: string; simulated?: boolean };

type Doc = { id: string; status: string; access_key: string | null; cancel_protocol: string | null; cancel_reason: string | null };

export function recentSales(h: Handle): SaleSummary[] {
  const rows = h.raw.prepare(`SELECT s.id, s.number, s.total_cents, s.completed_at, s.status, c.status AS cash, d.status AS note, o.status AS sync
    FROM sales s JOIN cash_sessions c ON c.id = s.cash_session_id LEFT JOIN fiscal_documents d ON d.sale_id = s.id
    LEFT JOIN sync_outbox o ON o.entity_id = s.id AND o.event_type = 'sale.completed' ORDER BY s.completed_at DESC LIMIT 100`).all() as Record<string, unknown>[];
  return rows.map((r) => ({ id: String(r.id), number: Number(r.number), totalCents: Number(r.total_cents), at: String(r.completed_at), cancelled: r.status === "cancelled", cashOpen: r.cash === "open",
    sent: r.sync === "sent", note: (r.note as SaleSummary["note"]) ?? null }));
}

export function saleDetail(h: Handle, id: unknown): OrderDetail {
  const s = h.raw.prepare("SELECT * FROM sales WHERE id=?").get(String(id)) as Record<string, unknown> | undefined;
  if (!s) throw new DomainError("Venda não encontrada neste terminal.");
  const items = h.raw.prepare("SELECT * FROM sale_items WHERE sale_id=? AND cancelled=0 ORDER BY seq").all(String(id)) as Record<string, unknown>[];
  const note = h.raw.prepare("SELECT series, number, message FROM fiscal_documents WHERE sale_id=? ORDER BY created_at DESC LIMIT 1").get(String(id)) as { series: number; number: number | null; message: string } | undefined;
  const change = Number(s.change_cents), full = loadSale(h, String(id));
  const commands = [...new Set((full?.items ?? []).flatMap((i) => (i.command && !i.cancelled ? [i.command.label] : [])))].join(", ");
  return { id: String(s.id), number: s.remote_number ? String(s.remote_number) : `Venda ${String(s.number)}`, type: full ? orderTypeOf(full) : "counter", status: String(s.status), payment: s.status === "cancelled" ? "cancelled" : "paid", totalCents: Number(s.total_cents), customer: full?.service?.customerName ?? "", command: commands, table: full?.table?.number ?? "", at: String(s.completed_at), note: "",
    subtotalCents: Number(s.subtotal_cents), discountCents: Number(s.discount_cents), feeCents: Number(s.surcharge_cents), deliveryCents: 0, paidCents: Number(s.paid_cents) - change, changeCents: change, operator: "", document: String(s.document ?? ""), closedAt: String(s.completed_at), cancelledAt: String(s.cancelled_at ?? ""), cancelReason: String(s.cancel_reason ?? ""), notes: "",
    fiscalNumber: note?.number ? `${note.series}/${note.number}` : "", fiscalMessage: note?.message ?? "",
    items: items.map((i) => ({ description: String(i.description), quantity: `${formatQty(Number(i.qty_milli), i.unit as "UN" | "KG")}${i.unit === "KG" ? " kg" : ""}`, unitCents: Number(i.unit_cents), totalCents: Number(i.total_cents), cancelled: false, note: i.options ? String((JSON.parse(String(i.options)) as { note?: string }).note ?? "") : "" })),
    // a gaveta recebeu o dinheiro com o troco junto
    payments: (h.raw.prepare("SELECT method, amount_cents a, reference r FROM payments WHERE sale_id=?").all(String(id)) as { method: string; a: number; r: string | null }[]).map((p, n, all) => { const at = all.findIndex((x) => x.method === "cash"), c = n === (at >= 0 ? at : all.length - 1) ? change : 0; /* troco do dinheiro; sem dinheiro (loja que dá troco em cartão), da última forma */ return { method: METHOD[p.method] ?? p.method, amountCents: p.a - c, changeCents: c, reference: p.r ?? "", status: s.status === "cancelled" ? "refunded" : "approved" }; }) };
}
const METHOD: Record<string, string> = { cash: "Dinheiro", pix: "PIX", credit: "Crédito", debit: "Débito", voucher: "Voucher" };

const online = async <T>(what: Promise<T>): Promise<T> => {
  try {
    return await what;
  } catch (e) {
    if (e instanceof OfflineError || e instanceof SessionExpired) throw new DomainError("Cancelar venda exige conexão com o StarChef. Tente de novo quando voltar.");
    if (e instanceof ApiError) throw new DomainError(e.message);
    throw e;
  }
};

let running = false;

/** Devolve o comprovante de cancelamento que o StarChef mandou este terminal imprimir (loja com a opção ligada), ou null. */
export async function cancelSale(c: CancelContext, input: CancelInput, cancelNote: NoteCanceller): Promise<string | null> {
  if (running) throw new DomainError("Já há um cancelamento em andamento.");
  running = true;
  try {
    return await run(c, input, cancelNote);
  } finally {
    running = false;
  }
}

async function run({ h, api, operatorId, simulated }: CancelContext, input: CancelInput, cancelNote: NoteCanceller): Promise<string | null> {
  const reason = String(input.reason ?? "").replace(/\s+/g, " ").trim();
  if (reason.length < 15 || reason.length > 255) throw new DomainError("Escreva o motivo com 15 a 255 caracteres (exigência da SEFAZ).");
  // Senha do restaurante conferida pela sessão (com o hash recém-baixado) antes de chegar aqui; o StarChef confere de novo.
  // Sem senha: a loja cancela sem senha, e é o StarChef quem decide (recusa se a opção foi desligada lá).
  const sale = h.raw.prepare("SELECT s.number, s.status, s.terminal_id t, c.status cash FROM sales s JOIN cash_sessions c ON c.id = s.cash_session_id WHERE s.id=?").get(input.saleId) as { number: number; status: string; t: string; cash: string } | undefined;
  if (!sale || sale.t !== terminalId(h.db as unknown as Q)) throw new DomainError("Venda não encontrada neste terminal.");
  if (sale.status === "cancelled") throw new DomainError("Esta venda já está cancelada.");
  if (sale.cash !== "open") throw new DomainError("O caixa desta venda já foi fechado: cancele pelo StarChef.");
  const sent = h.raw.prepare("SELECT status s FROM sync_outbox WHERE event_type='sale.completed' AND entity_id=?").get(input.saleId) as { s: string } | undefined;
  if (sent?.s !== "sent") throw new DomainError("Esta venda ainda não chegou ao StarChef. Resolva o envio (F9) antes de cancelar.");
  if (h.raw.prepare("SELECT 1 FROM payments WHERE sale_id=? AND tef_id IS NOT NULL").get(input.saleId)) throw new DomainError("Venda paga pelo TEF: o estorno integrado ainda não existe. Estorne na maquininha e cancele pelo StarChef.");
  const read = () => h.raw.prepare("SELECT id, status, access_key, cancel_protocol, cancel_reason FROM fiscal_documents WHERE sale_id=?").get(input.saleId) as Doc | undefined;
  let doc = read();
  if (doc && ["pending", "sending", "uncertain", "contingency"].includes(doc.status)) throw new DomainError("A nota desta venda ainda não tem resposta da SEFAZ. Aguarde a autorização para cancelar.");

  // ANTES da SEFAZ: nota cancelada com venda de pé é o pior resultado possível.
  const by = input.cashPassword ? "senha do restaurante" : "operador (loja sem senha)";
  audit(h.db as unknown as Q, "sale.cancel.authorized", "sale", input.saleId, `por ${by}`.slice(0, 120), operatorId);

  if (doc?.status === "authorized") {
    // O servidor precisa conhecer a nota antes: senão recusaria o registro do cancelamento.
    const note = h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE event_type='fiscal_document.updated' AND entity_id=? AND status<>'sent'").get(doc.id) as { n: number };
    if (note.n > 0) throw new DomainError("A nota desta venda ainda não chegou ao StarChef. Resolva o envio (F9) antes de cancelar.");
    if (!simulated) { // servidor antigo descobriria tarde demais que não sabe guardar o cancelamento
      await online(api.request("POST", "/invoices/register/", { order: input.saleId, cancelamento: { verificar: true, chave: doc.access_key } }).catch((e: unknown) => {
        if (e instanceof ApiError && [400, 404, 405].includes(e.status)) throw new DomainError("O StarChef desta loja ainda não aceita o cancelamento de notas do desktop: atualize o servidor.");
        throw e;
      }));
    }
    await cancelNote(h, doc.id, reason);
    doc = read();
  }
  if (doc?.status === "cancelled" && !simulated) {
    await online(api.request("POST", "/invoices/register/", { order: input.saleId, cancelamento: { chave: doc.access_key, protocolo: doc.cancel_protocol, justificativa: doc.cancel_reason } }));
  }
  const done = (await online(api.request("POST", `/orders/${input.saleId}/cancel/`, { reason, ...(input.cashPassword ? { cash_password: input.cashPassword } : {}), print_on_terminal: true }))) as Record<string, unknown> | null;
  // "Imprimir comprovante de cancelamento" da loja: o StarChef monta o texto e ESTE terminal imprime (pedimos print_on_terminal).
  const paper = (done?.cancellation_print as { payload?: { text_content?: unknown } } | undefined)?.payload?.text_content;
  if (!h.raw.open) return null;
  h.raw.transaction(() => {
    h.raw.prepare("UPDATE sales SET status='cancelled', cancelled_at=?, cancel_reason=? WHERE id=?").run(nowIso(), reason, input.saleId);
    audit(h.db as unknown as Q, "sale.cancelled", "sale", input.saleId, `#${sale.number} por ${by}: ${reason}`.slice(0, 250), operatorId);
  })();
  return typeof paper === "string" && paper.trim() ? paper : null;
}
