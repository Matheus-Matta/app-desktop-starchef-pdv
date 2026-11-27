/**
 * Inutilização: números desta série que nunca viraram nota. Só entram buracos e notas normais recusadas ou bloqueadas;
 * nunca o que pode ter saído (incerta, enviando, contingência). A SEFAZ ainda recusa número usado (241).
 * Gravado ANTES de sair: resposta perdida fica "sending", e repetir a MESMA faixa confirma (563/206) sem efeito novo.
 */
import { randomUUID } from "node:crypto";

import type { FiscalVoid, VoidCandidate } from "../../shared/ipc.ts";
import type { Handle } from "../database/index.ts";
import { audit, DomainError, nowIso, type Q } from "../services/common.ts";

export type VoidState = "sending" | "done";

/** Situação do número, se houver pedido vivo. */
export function voidOf(h: Handle, environment: string, series: number, number: number | null): VoidState | null {
  if (number === null) return null;
  const r = h.raw.prepare("SELECT status s FROM fiscal_voids WHERE environment=? AND series=? AND first<=? AND last>=? AND status IN ('sending','done') ORDER BY (status='done') DESC LIMIT 1").get(environment, series, number, number) as { s: VoidState } | undefined;
  return r?.s ?? null;
}

type Candidate = VoidCandidate & { year: number };
export function candidates(h: Handle, environment: string): Candidate[] {
  const out: Candidate[] = [];
  for (const { series } of h.raw.prepare("SELECT DISTINCT series FROM fiscal_documents WHERE environment=? AND number IS NOT NULL ORDER BY series").all(environment) as { series: number }[]) {
    const next = (h.raw.prepare("SELECT next_number n FROM fiscal_sequences WHERE environment=? AND series=?").get(environment, series) as { n: number } | undefined)?.n ?? 0;
    // Buraco = salto entre dois números seguidos daqui. Antes da primeira nota não é buraco: outro sistema pode ter usado.
    const jumps = h.raw.prepare(`SELECT number, created_at at, nxt FROM (SELECT number, created_at, LEAD(number) OVER (ORDER BY number) nxt FROM fiscal_documents WHERE environment=? AND series=? AND number IS NOT NULL)
      WHERE coalesce(nxt, ?) > number + 1 ORDER BY number`).all(environment, series, next) as { number: number; at: string; nxt: number | null }[];
    const found: Candidate[] = [];
    for (const j of jumps) for (let n = j.number + 1; n < (j.nxt ?? next) && found.length < 2000; n++) if (!voidOf(h, environment, series, n)) found.push({ series, number: n, kind: "gap", saleNumber: null, message: "Número pulado", year: new Date(j.at).getFullYear() });
    const dead = h.raw.prepare("SELECT d.number, d.message, d.created_at at, s.number sale FROM fiscal_documents d JOIN sales s ON s.id=d.sale_id WHERE d.environment=? AND d.series=? AND d.number IS NOT NULL AND d.tp_emis='1' AND d.status IN ('rejected','blocked')").all(environment, series) as { number: number; message: string; at: string; sale: number }[];
    for (const d of dead) if (voidOf(h, environment, series, d.number) !== "done") found.push({ series, number: d.number, kind: "note", saleNumber: d.sale, message: d.message, year: new Date(d.at).getFullYear() });
    out.push(...found.sort((x, y) => x.number - y.number));
  }
  return out;
}

export function listVoids(h: Handle): FiscalVoid[] {
  return (h.raw.prepare("SELECT series, first, last, status, protocol, message, created_at FROM fiscal_voids ORDER BY created_at DESC LIMIT 20").all() as Record<string, unknown>[])
    .map((r) => ({ series: Number(r.series), first: Number(r.first), last: Number(r.last), status: r.status as FiscalVoid["status"], protocol: String(r.protocol ?? ""), message: String(r.message), at: String(r.created_at) }));
}

/** Confere a faixa e grava o pedido. Repetir uma faixa sem resposta reaproveita o mesmo pedido. */
export function begin(h: Handle, environment: string, input: { series: number; first: number; last: number; reason: string }, operatorId: string | null): { id: string; year: number } {
  const { series, first, last, reason } = input;
  if (![series, first, last].every((n) => Number.isSafeInteger(n) && n > 0) || last < first || last - first >= 1000) throw new DomainError("Faixa de números inválida (no máximo 1000).");
  if (reason.length < 15 || reason.length > 255) throw new DomainError("Escreva o motivo com 15 a 255 caracteres (exigência da SEFAZ).");
  return h.raw.transaction(() => {
    const open = h.raw.prepare("SELECT id, year, first, last FROM fiscal_voids WHERE environment=? AND series=? AND status='sending' AND first<=? AND last>=?").get(environment, series, last, first) as { id: string; year: number; first: number; last: number } | undefined;
    if (open) {
      if (open.first !== first || open.last !== last) throw new DomainError(`Há um pedido sem resposta para ${open.first} a ${open.last}. Repita exatamente essa faixa.`);
      return { id: open.id, year: open.year };
    }
    const free = new Map(candidates(h, environment).filter((c) => c.series === series).map((c) => [c.number, c]));
    const years = new Set<number>();
    for (let n = first; n <= last; n++) {
      const c = free.get(n);
      if (!c) throw new DomainError(`O número ${n} não pode ser inutilizado: foi usado, pode ter sido enviado ou já está inutilizado.`);
      years.add(c.year);
    }
    if (years.size !== 1) throw new DomainError("A faixa atravessa dois anos: inutilize cada ano separado.");
    const id = randomUUID(), at = nowIso(), year = [...years][0]!;
    h.raw.prepare("INSERT INTO fiscal_voids (id,environment,series,first,last,year,reason,status,message,operator_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'sending','Aguardando a SEFAZ',?,?,?)").run(id, environment, series, first, last, year, reason, operatorId, at, at);
    audit(h.db as unknown as Q, "fiscal.void", "fiscal_void", id, `${series}/${first}-${last}`, operatorId);
    return { id, year };
  })();
}

export function finish(h: Handle, id: string, status: "done" | "rejected", data: { protocol?: string; xml?: string; message: string }) {
  h.raw.transaction(() => {
    h.raw.prepare("UPDATE fiscal_voids SET status=?, protocol=?, xml=?, message=?, updated_at=? WHERE id=?").run(status, data.protocol || null, data.xml || null, data.message.slice(0, 300), nowIso(), id);
    audit(h.db as unknown as Q, `fiscal.void.${status}`, "fiscal_void", id, data.message.slice(0, 150));
    if (status === "done") h.raw.prepare("UPDATE fiscal_documents SET message='Número inutilizado. Refazer emite com outro número.', updated_at=? WHERE status IN ('rejected','blocked') AND EXISTS (SELECT 1 FROM fiscal_voids v WHERE v.id=? AND v.environment=fiscal_documents.environment AND v.series=fiscal_documents.series AND fiscal_documents.number BETWEEN v.first AND v.last)").run(nowIso(), id);
  })();
}
