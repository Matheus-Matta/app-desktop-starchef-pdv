/**
 * "Refazer no terminal": a retaguarda apertou "Emitir nota" num pedido cuja NFC-e é deste PDV e que ficou sem nota
 * (recusada, bloqueada). O StarChef marca o pedido; aqui, com rede, cada pedido marcado que é DESTE terminal é refeito
 * como o Refazer da F8 (cadastro de agora, mesmo número) e a resposta volta ao StarChef. A nuvem nunca emite a nota do
 * terminal. Pedido de outro terminal: não é daqui, fica para ele.
 */
import type { ApiClient } from "../backend/api.ts";
import type { Handle } from "../database/index.ts";
import { DomainError } from "../services/common.ts";
import { update } from "./documents.ts";
import { loadSale } from "../services/sales.ts";
import type { FiscalService } from "./service.ts";

type Answer = "refeita" | "reenviada" | "na_fila" | "nao_refeita";

export async function answerRedo(h: Handle, api: ApiClient, restaurantId: string, service: FiscalService, refresh: () => Promise<unknown>): Promise<number> {
  const d = (await api.request("GET", `/invoices/desktop-redo/?restaurant=${encodeURIComponent(restaurantId)}`).catch(() => null)) as { results?: unknown } | null;
  const asked = (Array.isArray(d?.results) ? d.results : []) as { order?: unknown }[];
  // Pedido deste terminal: com a nota daqui, ou venda daqui ainda sem nota (loja que emite ao confirmar a impressão, ou
  // nunca sozinha): esta é emitida agora.
  const here = asked.map((x) => String(x.order ?? "")).filter((id) => id && h.raw.prepare("SELECT 1 FROM fiscal_documents WHERE sale_id=? UNION ALL SELECT 1 FROM sales WHERE id=?").get(id, id));
  if (!here.length) return 0;
  await refresh().catch(() => undefined); // o produto ou o perfil foi corrigido lá: refaz com o cadastro de agora
  let done = 0;
  for (const order of here) {
    const doc = h.raw.prepare("SELECT id, status FROM fiscal_documents WHERE sale_id=? ORDER BY created_at DESC LIMIT 1").get(order) as { id: string; status: string } | undefined;
    let answer: Answer, reason = "";
    if (!doc) {
      const sale = loadSale(h, order);
      try {
        if (!sale) throw new DomainError("Venda não encontrada neste terminal.");
        service.issueNow(h, sale, null, "redo");
        answer = "na_fila"; // nasceu agora e vai à SEFAZ pela fila, como qualquer outra
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        answer = "nao_refeita";
        reason = e.message;
      }
    } else if (doc.status === "rejected" || doc.status === "blocked") {
      try {
        service.retry(h, doc.id, loadSale(h, order), null);
        answer = "refeita";
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        answer = "nao_refeita";
        reason = e.message;
      }
    } else if (doc.status === "authorized" || doc.status === "contingency") {
      // Já tem nota aqui: o envio dela ao StarChef é que não chegou. Volta à fila; tudo já "enviado" (e lá sem nota):
      // entra de novo, com o XML de agora.
      const back = h.raw.prepare("UPDATE sync_outbox SET status='pending', failure_reason=NULL, next_attempt_at=NULL WHERE event_type='fiscal_document.updated' AND entity_id=? AND status IN ('blocked','failed','pending')").run(doc.id).changes;
      if (!back) update(h, doc.id, {}, true);
      answer = "reenviada";
    } else if (doc.status === "cancelled") {
      answer = "nao_refeita";
      reason = "A nota desta venda foi cancelada neste terminal.";
    } else answer = "na_fila"; // ainda indo para a SEFAZ: sai sozinha
    await api.request("POST", "/invoices/desktop-redo/", { order, resultado: answer, motivo: reason.slice(0, 300) }, undefined).catch(() => undefined);
    done++;
  }
  return done;
}
