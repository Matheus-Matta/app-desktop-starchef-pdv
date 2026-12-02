/** Documentos fiscais e numeração no SQLite. O número nasce na MESMA transação da venda e nunca anda para trás. */
import { randomInt, randomUUID } from "node:crypto";

import type { FiscalDoc, FiscalStatus } from "../../shared/ipc.ts";
import type { Handle } from "../database/index.ts";
import { audit, DomainError, enqueue, nowIso, type Q } from "../services/common.ts";
import { kitVersion } from "./kit.ts";
import type { Snapshot } from "./ini.ts";

export type DocRow = {
  id: string; sale_id: string; model: string; environment: "1" | "2"; series: number; number: number; cnf: string; snapshot: string; status: FiscalStatus; tp_emis: "1" | "9";
  access_key: string | null; previous_key: string | null; protocol: string | null; xml: string | null; qrcode: string | null; message: string; issued_at: string | null;
  contingency_at: string | null; attempts: number; next_attempt_at: string | null; created_at: string; updated_at: string;
  cancel_protocol: string | null; cancel_reason: string | null; cancel_state: string | null; kit_version: number | null; cancel_xml: string | null;
};

/** Próximo número da série. Reserva e grava na transação de quem chama. */
export function reserveNumber(h: Handle, environment: string, series: number): number {
  const row = h.raw.prepare("SELECT next_number n FROM fiscal_sequences WHERE environment=? AND series=?").get(environment, series) as { n: number } | undefined;
  if (!row) throw new DomainError("Numeração fiscal não configurada neste terminal.");
  if (row.n > 999_999_999) throw new DomainError("A numeração desta série acabou.");
  h.raw.prepare("UPDATE fiscal_sequences SET next_number=? WHERE environment=? AND series=?").run(row.n + 1, environment, series);
  return row.n;
}

/** Define o início da série. Só anda para a frente: número já usado aqui nunca volta. */
export function setNextNumber(h: Handle, environment: string, series: number, next: number) {
  const current = h.raw.prepare("SELECT next_number n FROM fiscal_sequences WHERE environment=? AND series=?").get(environment, series) as { n: number } | undefined;
  if (current && next < current.n) throw new DomainError(`O próximo número da série ${series} já é ${current.n}; não pode voltar.`);
  h.raw.prepare("INSERT INTO fiscal_sequences (environment,series,next_number) VALUES (?,?,?) ON CONFLICT(environment,series) DO UPDATE SET next_number=excluded.next_number").run(environment, series, next);
}

/** cNF: 8 dígitos aleatórios, diferente do próprio número (regra da SEFAZ). */
function newCnf(number: number): string {
  for (;;) {
    const c = String(randomInt(1, 99_999_999)).padStart(8, "0");
    if (Number(c) !== number && !/^(\d)\1{7}$/.test(c) && c !== "12345678") return c;
  }
}

/** Perfil fiscal trocado na montagem: fica na mensagem da nota, para o contador ver. */
export const warned = (s: Snapshot) => (s.warnings?.length ? `Perfil fiscal com problema: ${s.warnings.join("; ")}.`.slice(0, 300) : "");

export function createDocument(h: Handle, saleId: string, series: number, s: Snapshot): string {
  const number = reserveNumber(h, s.environment, series), id = randomUUID(), at = nowIso();
  h.raw.prepare(`INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,message,attempts,created_at,updated_at,kit_version)
    VALUES (?,?,'65',?,?,?,?,?,'pending','1',?,0,?,?,?)`).run(id, saleId, s.environment, series, number, newCnf(number), JSON.stringify(s), warned(s), at, at, kitVersion(h)?.version ?? null);
  return id;
}

/**
 * A nota recebe outro número: o dela foi inutilizado, ou já é de OUTRA nota na SEFAZ (outro terminal na mesma série).
 * `series`: a série atual do terminal (trocada depois da recusa); sem ela, a da nota.
 */
export function renumber(h: Handle, id: string, series?: number) {
  const d = getDoc(h, id)!, s = series ?? d.series, number = reserveNumber(h, d.environment, s);
  h.raw.prepare("UPDATE fiscal_documents SET series=?, number=?, cnf=?, access_key=NULL, previous_key=NULL, updated_at=? WHERE id=?").run(s, number, newCnf(number), nowIso(), id);
}

/** Nota que nem chegou a ter número: o cadastro não permite. Fica visível na pendência da venda e vai ao StarChef. */
export function createBlocked(h: Handle, saleId: string, environment: string, reason: string) {
  const at = nowIso(), id = randomUUID();
  h.raw.prepare(`INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,message,attempts,created_at,updated_at)
    VALUES (?,?,'65',?,0,NULL,'','','blocked','1',?,0,?,?)`).run(id, saleId, environment, reason, at, at);
  update(h, id, {}, true);
}

export const getDoc = (h: Handle, id: string) => h.raw.prepare("SELECT * FROM fiscal_documents WHERE id=?").get(id) as DocRow | undefined;

/** Grava a mudança de estado e, no mesmo commit, o evento para o backend. */
export function update(h: Handle, id: string, patch: Partial<Omit<DocRow, "id">>, publish = false) {
  const keys = Object.keys(patch);
  h.db.transaction((tx) => {
    h.raw.prepare(`UPDATE fiscal_documents SET ${keys.map((k) => `${k}=@${k}`).join(", ")}${keys.length ? "," : ""} updated_at=@now WHERE id=@id`).run({ ...patch, id, now: nowIso() });
    if (publish) {
      const d = getDoc(h, id)!;
      const sale = h.raw.prepare("SELECT operator_id o FROM sales WHERE id=?").get(d.sale_id) as { o: string | null } | undefined;
      enqueue(tx as unknown as Q, { eventType: "fiscal_document.updated", entityType: "fiscal_document", entityId: id, operatorId: sale?.o ?? null,
        payload: { id, saleId: d.sale_id, model: d.model, environment: d.environment, series: d.series, number: d.number, status: d.status, emissionType: d.tp_emis, accessKey: d.access_key,
          protocol: d.protocol, issuedAt: d.issued_at, contingencyAt: d.contingency_at, message: d.message } }); // o XML é lido da nota na hora do envio
      audit(tx as unknown as Q, `fiscal.${d.status}`, "fiscal_document", id, `${d.series}/${d.number ?? "-"}`);
    }
  });
}

/** O que a fila deve tentar agora. `sending` só sobra de uma queda no meio do envio. */
export function due(h: Handle, now: string): DocRow[] {
  return h.raw.prepare(`SELECT * FROM fiscal_documents WHERE status IN ('pending','sending','uncertain','contingency') AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at LIMIT 20`).all(now) as DocRow[];
}

export function recent(h: Handle): FiscalDoc[] {
  const select = "SELECT d.*, s.number AS sale_number, s.total_cents AS total FROM fiscal_documents d JOIN sales s ON s.id = d.sale_id";
  // Duas listas na F8: com erro (e a contingência ainda por transmitir) e emitidas. Cada uma com as suas 50 mais novas.
  const open = h.raw.prepare(`${select} WHERE d.status IN ('pending','sending','contingency','uncertain','rejected','blocked') ORDER BY d.created_at DESC LIMIT 100`).all() as (DocRow & { sale_number: number; total: number })[];
  // `+`: pelo índice de data, e não pelo de situação (que traria todas para ordenar).
  const done = h.raw.prepare(`${select} WHERE +d.status IN ('authorized','cancelled') ORDER BY d.created_at DESC LIMIT 50`).all() as typeof open;
  const rows = [...open, ...done].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return rows.map((d) => ({ id: d.id, saleNumber: d.sale_number, totalCents: d.total, series: d.series, number: d.number, environment: d.environment, status: d.status,
    emissionType: d.tp_emis, message: d.message, accessKey: d.access_key, createdAt: d.created_at, contingencyAt: d.contingency_at }));
}

export function pendingCount(h: Handle): number {
  return (h.raw.prepare("SELECT count(*) n FROM fiscal_documents WHERE status NOT IN ('authorized','cancelled') AND sale_id NOT IN (SELECT id FROM sales WHERE status='cancelled')").get() as { n: number }).n;
}
