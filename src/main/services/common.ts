/** Peças comuns dos serviços: tipo de consulta (db ou transação), terminal, auditoria e outbox. */
import { randomUUID } from "node:crypto";

import { desc, eq } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { RunResult } from "better-sqlite3";

import * as schema from "../database/schema.ts";

/** Aceita tanto o `db` quanto o `tx` de uma transação. */
export type Q = BaseSQLiteDatabase<"sync", RunResult, typeof schema>;

export class DomainError extends Error {}

export const nowIso = () => new Date().toISOString();

/** Identidade da instalação (X-Terminal-Id no backend). Gravada ao abrir o banco da loja. */
export function terminalId(q: Q): string {
  const row = q.select().from(schema.settings).where(eq(schema.settings.key, "terminal_id")).get();
  if (row) return row.value;
  const id = randomUUID();
  q.insert(schema.settings).values({ key: "terminal_id", value: id, updatedAt: nowIso() }).run();
  return id;
}

export function audit(q: Q, action: string, entityType: string | null, entityId: string | null, detail = "", operatorId: string | null = null) {
  q.insert(schema.auditLogs).values({ at: nowIso(), action, entityType, entityId, operatorId, detail }).run();
}

export type OutboxInput = { eventType: string; entityType: string; entityId: string; payload: unknown; operatorId?: string | null };

/** Grava o evento NA TRANSAÇÃO da operação (chame sempre de dentro de `db.transaction`). */
export function enqueue(q: Q, e: OutboxInput) {
  const last = q.select({ seq: schema.syncOutbox.seq }).from(schema.syncOutbox).orderBy(desc(schema.syncOutbox.seq)).limit(1).get();
  q.insert(schema.syncOutbox).values({
    id: randomUUID(), seq: (last?.seq ?? 0) + 1, eventType: e.eventType, eventVersion: 1, entityType: e.entityType, entityId: e.entityId,
    storeId: q.select().from(schema.settings).where(eq(schema.settings.key, "store_id")).get()?.value ?? null, terminalId: terminalId(q), operatorId: e.operatorId ?? null, payload: JSON.stringify(e.payload),
    status: "pending", attempts: 0, lastAttemptAt: null, nextAttemptAt: null, failureReason: null, createdAt: nowIso(),
  }).run();
}

/**
 * Totais por forma com o troco tirado do dinheiro: ele sai da gaveta, também quando a loja deixa dar troco de quem pagou
 * a mais no cartão, no PIX ou no voucher. Sem nenhum pagamento em dinheiro, o dinheiro aparece negativo (o que saiu da
 * gaveta), e a soma das formas continua fechando com o total vendido.
 */
export function cashNetOfChange<T extends { method: string; total: number }>(rows: T[], change: number): (T | { method: string; n: number; total: number })[] {
  if (!change) return rows;
  if (!rows.some((r) => r.method === "cash")) return [...rows, { method: "cash", n: 0, total: -change }];
  return rows.map((r) => (r.method === "cash" ? { ...r, total: r.total - change } : r));
}
