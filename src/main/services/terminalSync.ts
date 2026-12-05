/**
 * "Sincronizar terminal": tudo o que o PDV usa com e sem internet, de uma vez. Primeiro manda o que está na fila (o
 * lançado sem rede precisa chegar antes de baixar a comanda de novo), depois baixa em paralelo e manda de novo o que
 * a primeira volta destravou. Cada parte falha sozinha: sem rede, o terminal segue com a cópia guardada de cada uma.
 */
import type { TerminalSync } from "../../shared/ipc.ts";
import { ApiError, OfflineError, SessionExpired } from "../backend/api.ts";

export type SyncStep = [label: string, run: () => Promise<unknown>];

const reason = (e: unknown) =>
  e instanceof OfflineError || e instanceof SessionExpired ? "sem conexão" : e instanceof ApiError && e.status === 403 ? "sem permissão" : e instanceof Error ? e.message.slice(0, 120) : "erro";

export async function syncTerminal(o: { push: () => Promise<unknown>; pulls: SyncStep[]; products: () => number; pending: () => number }): Promise<TerminalSync> {
  await o.push().catch(() => undefined);
  const results = await Promise.all(o.pulls.map(async ([label, run]) => {
    try { await run(); return { label, ok: true as const }; } catch (e) { return { label, ok: false as const, why: reason(e) }; }
  }));
  const done = results.filter((r) => r.ok).map((r) => r.label);
  if (done.length) await o.push().catch(() => undefined);
  return {
    at: new Date().toISOString(), online: done.length > 0, done,
    failed: results.flatMap((r) => (r.ok ? [] : [{ label: r.label, why: r.why }])),
    products: o.products(), pending: o.pending(),
  };
}
