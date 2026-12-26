/** Caixa: abertura, sangria, suprimento e fechamento. Tudo em transação, com outbox e auditoria. */
import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import { loadReference } from "../backend/reference.ts";
import type { Handle } from "../database/index.ts";
import * as t from "../database/schema.ts";
import { audit, cashNetOfChange, DomainError, enqueue, nowIso, type Q, terminalId } from "./common.ts";

export type CashSummary = {
  id: string; openedAt: string; openingCents: number; cashSalesCents: number; suppliesCents: number; withdrawalsCents: number; expectedCents: number;
};

/** Dinheiro que deve estar na gaveta: abertura + vendas em dinheiro (já sem troco) + suprimentos − sangrias. */
export function summarize(q: Q, session: typeof t.cashSessions.$inferSelect): CashSummary {
  const cash = q.select({ v: sql<number>`coalesce(sum(${t.payments.amountCents}),0)` }).from(t.payments)
    .innerJoin(t.sales, eq(t.sales.id, t.payments.saleId))
    .where(and(eq(t.sales.cashSessionId, session.id), eq(t.payments.method, "cash"), eq(t.sales.status, "completed"))).get()?.v ?? 0;
  const change = q.select({ v: sql<number>`coalesce(sum(${t.sales.changeCents}),0)` }).from(t.sales)
    .where(and(eq(t.sales.cashSessionId, session.id), eq(t.sales.status, "completed"))).get()?.v ?? 0;
  const mov = (kind: "supply" | "withdrawal") => q.select({ v: sql<number>`coalesce(sum(${t.cashMovements.amountCents}),0)` }).from(t.cashMovements)
    .where(and(eq(t.cashMovements.cashSessionId, session.id), eq(t.cashMovements.kind, kind))).get()?.v ?? 0;
  const cashSalesCents = cash - change, suppliesCents = mov("supply"), withdrawalsCents = mov("withdrawal");
  return { id: session.id, openedAt: session.openedAt, openingCents: session.openingCents, cashSalesCents, suppliesCents, withdrawalsCents,
    expectedCents: session.openingCents + cashSalesCents + suppliesCents - withdrawalsCents };
}

export function currentCash(q: Q): CashSummary | null {
  const open = q.select().from(t.cashSessions).where(and(eq(t.cashSessions.status, "open"), eq(t.cashSessions.terminalId, terminalId(q)))).get();
  return open ? summarize(q, open) : null;
}

const cents = (v: unknown, what: string, min = 0) => {
  if (!Number.isSafeInteger(v) || (v as number) < min) throw new DomainError(`${what} inválido.`);
  return v as number;
};

/**
 * O fundo de troco esperado na abertura: o contado no último fechamento DESTE caixa (estação), o mais recente entre o
 * fechado aqui e o que veio do StarChef no login ou no Sincronizar (outro terminal). Sem nenhum: primeira abertura.
 * É a mesma conta do StarChef, feita aqui: a abertura com diferença pede autorização na hora, sem esperar a rede.
 */
export function expectedOpening(h: Handle, stationId: string | null): number | null {
  if (!stationId) return null;
  const here = h.raw.prepare("SELECT closed_at at, counted_cents c FROM cash_sessions WHERE station_id=? AND status='closed' AND counted_cents IS NOT NULL ORDER BY closed_at DESC LIMIT 1").get(stationId) as { at: string; c: number } | undefined;
  const there = loadReference(h).stations.find((s) => s.id === stationId)?.lastClose ?? null;
  if (here && there) return Date.parse(there.at) > Date.parse(here.at) ? there.cents : here.c;
  return here ? here.c : there ? there.cents : null;
}

/** A abertura deste turno espera autorização (diferença no fundo de troco): o caixa ainda não está aberto para vender. */
export function openingWaits(h: Handle, sessionId: string): boolean {
  const s = h.raw.prepare("SELECT remote_note n, open_approval a FROM cash_sessions WHERE id=?").get(sessionId) as { n: string | null; a: string | null } | undefined;
  return !!s?.n && s.n !== "closing" && !s.a;
}

export function openCash(h: Handle, input: { openingCents: number; stationId?: string | null; operatorId?: string | null; operatorName?: string }): CashSummary {
  const openingCents = cents(input.openingCents, "Valor de abertura");
  const expected = expectedOpening(h, input.stationId ?? null);
  return h.db.transaction((tx) => {
    if (currentCash(tx)) throw new DomainError("Já existe um caixa aberto neste terminal.");
    const id = randomUUID();
    tx.insert(t.cashSessions).values({ id, status: "open", openingCents, openedAt: nowIso(), closedAt: null, countedCents: null,
      expectedCents: null, differenceCents: null, operatorId: input.operatorId ?? null, terminalId: terminalId(tx), stationId: input.stationId ?? null, operatorName: input.operatorName?.slice(0, 120) ?? null }).run();
    // Diferença no fundo: a abertura espera autorização (aqui, com a senha do restaurante, ou do gerente no StarChef).
    h.raw.prepare("UPDATE cash_sessions SET open_expected_cents=?, remote_note=? WHERE id=?").run(expected, expected !== null && expected !== openingCents ? "pending" : null, id);
    enqueue(tx, { eventType: "cash.opened", entityType: "cash_session", entityId: id, payload: { id, openingCents, stationId: input.stationId ?? null }, operatorId: input.operatorId });
    audit(tx, "cash.open", "cash_session", id, `abertura ${openingCents}${expected !== null && expected !== openingCents ? `, esperado ${expected}` : ""}`, input.operatorId);
    return currentCash(tx)!;
  });
}

export function addMovement(h: Handle, input: { kind: "withdrawal" | "supply"; amountCents: number; reason?: string; operatorId?: string | null; /** Justificativa de quem autorizou com a senha do restaurante. */ approval?: string }): CashSummary {
  if (input.kind !== "withdrawal" && input.kind !== "supply") throw new DomainError("Tipo de movimento inválido.");
  const amountCents = cents(input.amountCents, "Valor", 1);
  const reason = String(input.reason ?? "").slice(0, 200);
  return h.db.transaction((tx) => {
    const cash = currentCash(tx);
    if (!cash) throw new DomainError("Abra o caixa primeiro.");
    if (input.kind === "withdrawal" && amountCents > cash.expectedCents) throw new DomainError("Sangria maior que o dinheiro em caixa.");
    const id = randomUUID();
    tx.insert(t.cashMovements).values({ id, cashSessionId: cash.id, kind: input.kind, amountCents, reason, createdAt: nowIso(), operatorId: input.operatorId ?? null, approval: input.approval ?? null }).run();
    enqueue(tx, { eventType: `cash.${input.kind}`, entityType: "cash_movement", entityId: id, payload: { id, cashSessionId: cash.id, kind: input.kind, amountCents, reason }, operatorId: input.operatorId });
    audit(tx, `cash.${input.kind}`, "cash_movement", id, `${amountCents}`, input.operatorId);
    if (input.approval) approval(tx, { cashSessionId: cash.id, movementId: id, reason: input.approval, operatorId: input.operatorId });
    return currentCash(tx)!;
  });
}

export function closeCash(h: Handle, input: { countedCents: number; operatorId?: string | null }) {
  const countedCents = cents(input.countedCents, "Valor contado");
  return h.db.transaction((tx) => {
    const open = tx.select().from(t.cashSessions).where(and(eq(t.cashSessions.status, "open"), eq(t.cashSessions.terminalId, terminalId(tx)))).get();
    if (!open) throw new DomainError("Não há caixa aberto.");
    // A abertura com diferença ainda sem autorização: autorizar primeiro (com a justificativa), depois fechar.
    if (openingWaits(h, open.id)) throw new DomainError("A abertura deste caixa tem diferença no fundo de troco e espera autorização: autorize antes de fechar.");
    const expectedCents = summarize(tx, open).expectedCents;
    const differenceCents = countedCents - expectedCents;
    tx.update(t.cashSessions).set({ status: "closed", closedAt: nowIso(), countedCents, expectedCents, differenceCents }).where(eq(t.cashSessions.id, open.id)).run();
    // Diferença acima da margem do restaurante: espera autorização. Gravado aqui, o PDV continua pedindo depois de reiniciar.
    const divergent = Math.abs(differenceCents) > (loadReference(h).closingToleranceCents ?? 0);
    // Só sem outra marcação: a abertura autorizada aqui que o StarChef ainda não recebeu ('pending') segue segurando as vendas;
    // o fechamento com diferença, então, chega na resposta do StarChef ao fechamento (e a autorização já é pedida agora).
    if (divergent) h.raw.prepare("UPDATE cash_sessions SET remote_note='closing' WHERE id=? AND remote_note IS NULL").run(open.id);
    enqueue(tx, { eventType: "cash.closed", entityType: "cash_session", entityId: open.id, payload: { id: open.id, countedCents, expectedCents, differenceCents }, operatorId: input.operatorId });
    audit(tx, "cash.close", "cash_session", open.id, `diferença ${differenceCents}`, input.operatorId);
    return { id: open.id, expectedCents, countedCents, differenceCents, divergent };
  });
}

/** Autorização pela senha do restaurante: vai à fila e o StarChef recebe a PROVA dela (nunca a senha). Na mesma transação da operação. */
export function approval(q: Q, a: { cashSessionId: string; movementId?: string; kind?: "opening" | "closing"; reason: string; operatorId?: string | null; /** sem senha na loja: o login aprova */ manager?: boolean }) {
  const nonce = randomUUID();
  enqueue(q, { eventType: "cash.approval", entityType: a.movementId ? "cash_movement" : "cash_session", entityId: a.movementId ?? a.cashSessionId,
    payload: { cashSessionId: a.cashSessionId, movementId: a.movementId ?? null, kind: a.kind ?? "movement", reason: a.reason, nonce, ...(a.manager ? { manager: true } : {}) }, operatorId: a.operatorId });
  audit(q, "cash.approval", a.movementId ? "cash_movement" : "cash_session", a.movementId ?? a.cashSessionId, `${a.kind ?? "movimento"}: ${a.reason}`.slice(0, 250), a.operatorId);
}

/** Divergência de abertura ou de fechamento autorizada com a senha do restaurante. */
export function approveSession(h: Handle, input: { kind: "opening" | "closing"; sessionId: string; reason: string; operatorId?: string | null; manager?: boolean }) {
  const reason = String(input.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (reason.length < 3) throw new DomainError("Escreva a justificativa.");
  h.db.transaction((tx) => {
    const s = tx.select().from(t.cashSessions).where(eq(t.cashSessions.id, String(input.sessionId))).get();
    if (!s || s.terminalId !== terminalId(tx)) throw new DomainError("Caixa não encontrado neste terminal.");
    if (input.kind === "closing" && s.status !== "closed") throw new DomainError("O caixa ainda está aberto.");
    if ((input.kind === "closing" ? s.closeApproval : s.openApproval)) throw new DomainError("Esta divergência já foi autorizada.");
    tx.update(t.cashSessions).set(input.kind === "closing" ? { closeApproval: reason } : { openApproval: reason }).where(eq(t.cashSessions.id, s.id)).run();
    approval(tx, { cashSessionId: s.id, kind: input.kind, reason, operatorId: input.operatorId, manager: input.manager });
  });
}

export type CashDocData =
  | { doc: "opening"; at: string; station: string; operator: string; openingCents: number; approval: string | null }
  | { doc: "withdrawal" | "supply"; at: string; station: string; operator: string; amountCents: number; reason: string; approval: string | null }
  | { doc: "closing"; openedAt: string; at: string; station: string; operator: string; summary: CashSummary; countedCents: number; differenceCents: number; approval: string | null;
      methods: { method: string; cents: number }[]; sales: number; cancelled: number; /** diferença dentro da margem da loja: não pede autorização */ withinTolerance: boolean };

/** Dados do comprovante (sem id: o último deste terminal). Tudo daqui: sai e reimprime sem rede. */
export function cashDocument(h: Handle, doc: "opening" | "withdrawal" | "supply" | "closing", id?: string, stationName: (id: string | null) => string = () => ""): CashDocData {
  const term = terminalId(h.db);
  if (doc === "withdrawal" || doc === "supply") {
    const m = (id ? h.raw.prepare("SELECT m.*, s.station_id, s.operator_name FROM cash_movements m JOIN cash_sessions s ON s.id=m.cash_session_id WHERE m.id=? AND s.terminal_id=?").get(id, term)
      : h.raw.prepare("SELECT m.*, s.station_id, s.operator_name FROM cash_movements m JOIN cash_sessions s ON s.id=m.cash_session_id WHERE m.kind=? AND s.terminal_id=? ORDER BY m.created_at DESC LIMIT 1").get(doc, term)) as Record<string, unknown> | undefined;
    if (!m) throw new DomainError(doc === "withdrawal" ? "Nenhuma sangria neste terminal." : "Nenhum suprimento neste terminal.");
    return { doc: m.kind as "withdrawal" | "supply", at: String(m.created_at), station: stationName((m.station_id as string | null) ?? null), operator: String(m.operator_name ?? ""), amountCents: Number(m.amount_cents), reason: String(m.reason ?? ""), approval: (m.approval as string | null) ?? null };
  }
  const s = (id ? h.raw.prepare("SELECT * FROM cash_sessions WHERE id=? AND terminal_id=?").get(id, term)
    : h.raw.prepare(`SELECT * FROM cash_sessions WHERE terminal_id=? ${doc === "closing" ? "AND status='closed'" : ""} ORDER BY ${doc === "closing" ? "closed_at" : "opened_at"} DESC LIMIT 1`).get(term)) as Record<string, unknown> | undefined;
  if (!s) throw new DomainError(doc === "closing" ? "Nenhum fechamento neste terminal." : "Nenhuma abertura neste terminal.");
  const base = { station: stationName((s.station_id as string | null) ?? null), operator: String(s.operator_name ?? "") };
  if (doc === "opening") return { doc, at: String(s.opened_at), ...base, openingCents: Number(s.opening_cents), approval: (s.open_approval as string | null) ?? null };
  if (s.status !== "closed") throw new DomainError("Este caixa ainda está aberto.");
  const row = h.db.select().from(t.cashSessions).where(eq(t.cashSessions.id, String(s.id))).get()!;
  const methods = h.raw.prepare(`SELECT p.method, sum(p.amount_cents) c FROM payments p JOIN sales v ON v.id=p.sale_id WHERE v.cash_session_id=? AND v.status='completed' GROUP BY p.method ORDER BY p.method`).all(s.id) as { method: string; c: number }[];
  const change = (h.raw.prepare("SELECT coalesce(sum(change_cents),0) c FROM sales WHERE cash_session_id=? AND status='completed'").get(s.id) as { c: number }).c;
  const count = h.raw.prepare("SELECT sum(status='completed') ok, sum(status='cancelled') no FROM sales WHERE cash_session_id=?").get(s.id) as { ok: number | null; no: number | null };
  return { doc, openedAt: String(s.opened_at), at: String(s.closed_at), ...base, summary: summarize(h.db, row), countedCents: Number(s.counted_cents), differenceCents: Number(s.difference_cents),
    approval: (s.close_approval as string | null) ?? null, sales: count.ok ?? 0, cancelled: count.no ?? 0,
    withinTolerance: Math.abs(Number(s.difference_cents)) <= (loadReference(h).closingToleranceCents ?? 0),
    methods: cashNetOfChange(methods.map((m) => ({ method: m.method, total: m.c })), change).map((m) => ({ method: m.method, cents: m.total })) };
}

/** Para a página do caixa: movimentos e vendas do turno aberto, e os últimos turnos deste terminal. */
export function cashDetail(h: Handle): import("../../shared/ipc.ts").CashDetail {
  const term = terminalId(h.db);
  const open = currentCash(h.db);
  const movements = open ? (h.raw.prepare("SELECT m.id, m.kind, m.amount_cents a, m.reason, m.created_at at, m.approval, o.status sync FROM cash_movements m LEFT JOIN sync_outbox o ON o.entity_id = m.id AND o.event_type IN ('cash.withdrawal','cash.supply') WHERE m.cash_session_id=? ORDER BY m.created_at DESC").all(open.id) as { id: string; kind: string; a: number; reason: string | null; at: string; approval: string | null; sync: string | null }[])
    .map((m) => ({ id: m.id, kind: m.kind as "supply" | "withdrawal", amountCents: m.a, reason: m.reason ?? "", at: m.at, sent: m.sync === "sent", approved: !!m.approval })) : [];
  const pending = open ? (h.raw.prepare("SELECT remote_note n, open_approval a FROM cash_sessions WHERE id=?").get(open.id) as { n: string | null; a: string | null }) : null;
  const s = open ? (h.raw.prepare("SELECT count(*) n, coalesce(sum(total_cents),0) t FROM sales WHERE cash_session_id=? AND status='completed'").get(open.id) as { n: number; t: number }) : { n: 0, t: 0 };
  const history = (h.raw.prepare("SELECT id, opened_at, closed_at, opening_cents, counted_cents, difference_cents, status, remote_note, open_approval, close_approval, open_expected_cents FROM cash_sessions WHERE terminal_id=? ORDER BY opened_at DESC LIMIT 10").all(term) as Record<string, unknown>[])
    .map((r) => ({ id: String(r.id), openedAt: String(r.opened_at), closedAt: (r.closed_at as string | null) ?? null, openingCents: Number(r.opening_cents), countedCents: (r.counted_cents as number | null) ?? null, differenceCents: (r.difference_cents as number | null) ?? null, status: String(r.status),
      openingPending: !!r.remote_note && r.remote_note !== "closing" && !r.open_approval, closingPending: r.remote_note === "closing" && !r.close_approval,
      openingDifferenceCents: r.open_expected_cents === null ? null : Number(r.opening_cents) - Number(r.open_expected_cents) }));
  return { movements, sales: s.n, salesCents: s.t, history, openingPending: !!pending?.n && !pending.a };
}
