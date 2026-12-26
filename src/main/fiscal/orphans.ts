/**
 * Nota autorizada de venda cancelada no StarChef. O pedido foi cancelado lá enquanto a NFC-e ainda estava na fila
 * deste terminal (pendente, em contingência): o StarChef não tinha nota para cancelar, e a nota autorizada depois
 * ficava valendo para uma venda que não existe mais. Quem tem o A1 e o XML é este terminal: ele cancela na SEFAZ.
 *
 * Antes pergunta ao StarChef: se lá a nota já está cancelada (registrada a tempo e cancelada pela nuvem), só anota aqui.
 * Recusada pela SEFAZ (fora do prazo, por exemplo): não tenta de novo — repetir pedido recusado pode bloquear o CNPJ por
 * consumo indevido — e fica na auditoria para o contador.
 */
import { type ApiClient, ApiError } from "../backend/api.ts";
import type { Handle } from "../database/index.ts";
import { audit, type Q } from "../services/common.ts";
import * as D from "./documents.ts";
import { CancelRefused, type FiscalService } from "./service.ts";

const REASON = "Pedido cancelado no StarChef apos a emissao da NFC-e";

export async function cancelOrphans(h: Handle, api: ApiClient, service: FiscalService): Promise<number> {
  const rows = h.raw.prepare(`SELECT d.id, d.sale_id s FROM fiscal_documents d JOIN sales x ON x.id = d.sale_id
    WHERE x.status='cancelled' AND d.status='authorized' AND d.access_key IS NOT NULL AND d.protocol IS NOT NULL AND coalesce(d.cancel_state,'') <> 'refused' ORDER BY d.created_at LIMIT 5`).all() as { id: string; s: string }[];
  let n = 0;
  for (const r of rows) {
    if (!h.raw.open) break;
    // Recusa do StarChef para um pedido (sumiu, sem permissão) pula só ele: as notas seguintes não podem ficar esperando.
    const o = (await api.request("GET", `/orders/${r.s}/`).catch((e: unknown) => { if (e instanceof ApiError && e.status !== 401 && e.status !== 429) return undefined; throw e; })) as { fiscal?: { fiscal_state?: unknown } | null } | null | undefined;
    if (o === undefined) continue;
    const there = typeof o?.fiscal?.fiscal_state === "string" ? o.fiscal.fiscal_state : "";
    if (there === "cancelled") { // a nuvem cancelou (o protocolo chega pela conferência das canceladas)
      D.update(h, r.id, { status: "cancelled", cancel_state: null, message: "Cancelada no StarChef (web ou outro terminal)." });
      n++;
      continue;
    }
    try {
      await service.cancel(h, r.id, REASON);
    } catch (e) {
      if (!(e instanceof CancelRefused) || !h.raw.open) throw e; // sem resposta da SEFAZ ou do comunicador: na próxima volta
      D.update(h, r.id, { cancel_state: "refused", message: `Venda cancelada no StarChef, mas a SEFAZ recusou o cancelamento desta NFC-e: ${e.message}`.slice(0, 300) });
      audit(h.db as unknown as Q, "fiscal.orphan_refused", "fiscal_document", r.id, e.message.slice(0, 250), null);
      continue;
    }
    audit(h.db as unknown as Q, "fiscal.orphan_cancelled", "fiscal_document", r.id, REASON, null);
    n++;
    // Lá a nota já estava registrada (chegou depois do cancelamento do pedido): registra o evento, senão ela segue valendo lá.
    const doc = D.getDoc(h, r.id);
    if (there === "authorized" && doc?.status === "cancelled") {
      await api.request("POST", "/invoices/register/", { order: r.s, cancelamento: { chave: doc.access_key, protocolo: doc.cancel_protocol, justificativa: doc.cancel_reason } })
        .catch((e: unknown) => audit(h.db as unknown as Q, "fiscal.orphan_unregistered", "fiscal_document", r.id, (e instanceof Error ? e.message : "erro").slice(0, 250), null));
    }
  }
  return n;
}
