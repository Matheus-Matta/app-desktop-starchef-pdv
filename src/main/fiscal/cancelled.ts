/**
 * Notas deste terminal canceladas no StarChef (pela web ou por outro PDV): o StarChef 3.2.6 cancela a NFC-e do desktop
 * pelo emissor da nuvem. Aqui ela continuava "autorizada" — a F8 oferecia cancelar de novo, e o DANFE, reimprimir.
 * Uma consulta (GET /invoices/?status=cancelled), e só quando há nota autorizada aqui nos últimos 30 dias.
 */
import type { Handle } from "../database/index.ts";
import type { ApiClient } from "../backend/api.ts";
import * as D from "./documents.ts";

const DAY = 86_400_000;

export async function syncCancelled(api: ApiClient, h: Handle, now = Date.now(), restaurantId?: string): Promise<number> {
  const since = new Date(now - 30 * DAY).toISOString();
  const has = h.raw.prepare("SELECT 1 FROM fiscal_documents WHERE status='authorized' AND created_at >= ? LIMIT 1").get(since);
  if (!has) return 0;
  // `restaurant` e as mais novas primeiro: o administrador de várias lojas recebia as 100 de todas, sem ordem garantida
  const q = new URLSearchParams({ ...(restaurantId ? { restaurant: restaurantId } : {}), status: "cancelled", search: "desktop", document_model: "65", ordering: "-created_at", page_size: "100" });
  const d = (await api.request("GET", `/invoices/?${q}`)) as { results?: unknown };
  const rows = (Array.isArray(d?.results) ? d.results : []) as Record<string, unknown>[];
  const find = h.raw.prepare("SELECT id FROM fiscal_documents WHERE access_key=? AND status='authorized'");
  let n = 0;
  for (const r of rows) {
    const key = typeof r.access_key === "string" ? r.access_key : "";
    const doc = key && (find.get(key) as { id: string } | undefined);
    if (!doc || !h.raw.open) continue;
    // O protocolo do EVENTO fica em fiscal_payload.cancelamento (o de autorização não é trocado: acbrlib/provider.py).
    const event = ((r.fiscal_payload as Record<string, unknown> | null)?.cancelamento ?? {}) as Record<string, unknown>;
    const protocol = typeof event.protocolo === "string" && event.protocolo ? event.protocolo : null;
    D.update(h, doc.id, { status: "cancelled", cancel_state: null, ...(protocol ? { cancel_protocol: protocol } : {}), message: "Cancelada no StarChef (web ou outro terminal)." });
    n++;
  }
  return n;
}
