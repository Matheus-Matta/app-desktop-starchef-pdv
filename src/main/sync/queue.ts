/**
 * F9 — a fila de envio vista pelo operador: em páginas, por data, e o que destrava a venda presa num caixa que não existe
 * mais aberto (fechado aqui antes de ela chegar ao StarChef, ou com a abertura recusada lá).
 */
import type { Handle } from "../database/index.ts";
import { currentCash } from "../services/cash.ts";
import { audit, DomainError, type Q } from "../services/common.ts";
import type { SyncItem, SyncPage, SyncQuery } from "../../shared/ipc.ts";

const str = (v: unknown) => (v == null ? "" : String(v));
const FILTER = { open: "o.status IN ('pending','sending','failed','blocked')", sent: "o.status = 'sent'", all: "1=1" } as const;
/** Início do motivo de quem depende de uma abertura recusada: reconhecido para voltar à fila quando a abertura passar. */
export const OPENING_REFUSED = "A abertura deste caixa foi recusada pelo StarChef";

export function page(h: Handle, events: string, q: SyncQuery = {}): SyncPage {
  const filter = FILTER[q.filter ?? "all"] ?? FILTER.all;
  const pageSize = Math.min(200, Math.max(10, Math.trunc(Number(q.pageSize) || 50)));
  const total = (h.raw.prepare(`SELECT count(*) n FROM sync_outbox o WHERE o.event_type IN (${events}) AND ${filter}`).get() as { n: number }).n;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const p = Math.min(pages, Math.max(1, Math.trunc(Number(q.page) || 1)));
  const dir = q.order === "oldest" ? "ASC" : "DESC";
  // Enviadas e todas são quase a fila inteira (300 mil num ano): pela data, que já vem na ordem, e para nas 50 da página.
  // Ordenar tudo para mostrar 50 levava 1,4 s, a cada 5 s com a F9 aberta. Pendentes são poucas: pela situação.
  const index = filter === FILTER.open ? "" : "INDEXED BY ix_outbox_created";
  const rows = h.raw.prepare(`SELECT o.id, o.event_type, o.status, o.attempts, o.failure_reason, o.created_at, o.operator_id, o.last_attempt_at, o.priority,
      s.number AS sale_number, s.total_cents, c.status AS cash_status
    FROM sync_outbox o ${index} LEFT JOIN sales s ON s.id = o.entity_id AND o.event_type = 'sale.completed'
      LEFT JOIN cash_sessions c ON o.event_type = 'sale.completed' AND c.id = json_extract(o.payload, '$.cashSessionId')
    WHERE o.event_type IN (${events}) AND ${filter} ORDER BY o.created_at ${dir}, o.seq ${dir} LIMIT ? OFFSET ?`).all(pageSize, (p - 1) * pageSize) as Record<string, unknown>[];
  const open = currentCash(h.db as unknown as Q);
  return { items: rows.map((r) => toItem(r, !!open)), total, page: p, pageSize, pages };
}

/**
 * `move`: venda de caixa já fechado aqui que não vai sozinha: recusada (o StarChef não aceita mais naquele caixa, ou ele
 * nunca abriu lá). A que só espera a rede vai sozinha, no turno dela, com quem estiver logado: sem o botão.
 * `late`: venda de um turno já fechado aqui: vai nele, seja quem for o operador logado (venda assinada).
 */
export function toItem(r: Record<string, unknown>, cashOpen: boolean): SyncItem {
  const status = r.status as SyncItem["status"];
  return { id: str(r.id), type: str(r.event_type), status, attempts: Number(r.attempts), reason: (r.failure_reason as string | null) ?? null,
    createdAt: str(r.created_at), lastAttemptAt: (r.last_attempt_at as string | null) ?? null, operatorId: (r.operator_id as string | null) ?? null,
    saleNumber: (r.sale_number as number | null) ?? null, totalCents: (r.total_cents as number | null) ?? null, priority: Number(r.priority) > 0 && status !== "sent",
    move: cashOpen && r.cash_status === "closed" && status === "blocked", late: r.event_type === "sale.completed" && r.cash_status === "closed" };
}

/**
 * "Enviar no caixa aberto": a venda do turno já fechado aqui, que o StarChef não aceita mais nele (o caixa lá fechou, ou
 * nunca abriu), vai no turno aberto agora neste terminal, em nome de quem está nele. Só o envio muda: a venda, o cupom e
 * o fechamento do turno dela aqui continuam como foram. Lá, o valor entra no turno de agora.
 */
export function moveToOpenCash(h: Handle, id: string, operatorId: string | null, fromQueue = false): string {
  const row = h.raw.prepare("SELECT event_type t, status s, payload FROM sync_outbox WHERE id=?").get(id) as { t: string; s: string; payload: string } | undefined;
  // `fromQueue`: a própria fila, no meio do envio recusado (a linha está "sending").
  if (!row || row.t !== "sale.completed" || row.s === "sent" || (row.s === "sending" && !fromQueue)) throw new DomainError("Só uma venda que ainda não chegou ao StarChef muda de caixa.");
  const p = JSON.parse(row.payload) as { cashSessionId?: string; number?: number };
  const from = h.raw.prepare("SELECT status, opened_at FROM cash_sessions WHERE id=?").get(str(p.cashSessionId)) as { status: string; opened_at: string } | undefined;
  if (from && from.status !== "closed") throw new DomainError("O caixa desta venda ainda está aberto: ela vai nele.");
  const to = currentCash(h.db as unknown as Q);
  if (!to) throw new DomainError("Abra o caixa: a venda vai no turno aberto.");
  const when = (iso?: string) => (iso ? new Date(iso).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "?");
  const text = `Venda ${p.number ?? ""} do caixa de ${when(from?.opened_at)} vai no caixa aberto em ${when(to.openedAt)}.`.replace("Venda  ", "Venda ");
  h.raw.transaction(() => {
    h.raw.prepare(`UPDATE sync_outbox SET payload=?, operator_id=?, status='pending', failure_reason=NULL, next_attempt_at=NULL,
      priority=(SELECT coalesce(max(priority),0)+1 FROM sync_outbox WHERE status<>'sent') WHERE id=?`).run(JSON.stringify({ ...p, cashSessionId: to.id }), operatorId, id);
    audit(h.db as unknown as Q, "sync.move_cash", "sync_outbox", id, text.slice(0, 200), operatorId);
  })();
  return text;
}

/**
 * Venda recusada de um turno que nunca existiu lá (abertura recusada) e já fechou aqui: reenviar nele só repetiria a
 * recusa. Com caixa aberto aqui, o Reenviar a manda nele, como o "Enviar no caixa aberto". Devolve o que fez, ou null.
 * O turno que existe lá, mesmo fechado, recebe a venda assinada (StarChef 3.2.17): ela vai nele, sem mexer no de agora.
 */
export function moveIfStale(h: Handle, id: string, operatorId: string | null): string | null {
  const row = h.raw.prepare("SELECT event_type t, status s, json_extract(payload,'$.cashSessionId') c FROM sync_outbox WHERE id=?").get(id) as { t: string; s: string; c: string | null } | undefined;
  if (row?.t !== "sale.completed" || row.s !== "blocked" || !row.c || !currentCash(h.db as unknown as Q)) return null;
  const stale = h.raw.prepare(`SELECT 1 FROM cash_sessions c WHERE c.id=? AND c.status='closed' AND c.remote_id IS NULL
    AND EXISTS (SELECT 1 FROM sync_outbox o WHERE o.event_type='cash.opened' AND o.entity_id=c.id AND o.status='blocked')`).get(row.c);
  return stale ? moveToOpenCash(h, id, operatorId) : null;
}

const LABEL: Record<string, string> = { "cash.opened": "a abertura", "cash.closed": "o fechamento", "cash.withdrawal": "uma sangria", "cash.supply": "um suprimento", "cash.approval": "a autorização", "sale.completed": "a venda" };

/**
 * O que ainda prende um turno no StarChef (a abertura do turno seguinte espera por ele): o fechamento, ou a primeira
 * operação dele que não foi, com o motivo. Sem isso a F9 só dizia "espera o turno anterior", e a fila parava calada.
 */
export function turnBlocker(h: Handle, sessionId: string, operatorId: string | null): string {
  const r = h.raw.prepare(`SELECT o.event_type t, o.status s, o.failure_reason r, o.operator_id op, s.number n FROM sync_outbox o
    LEFT JOIN sales s ON s.id=o.entity_id AND o.event_type='sale.completed'
    WHERE o.status<>'sent' AND (json_extract(o.payload,'$.cashSessionId')=? OR (o.event_type IN ('cash.opened','cash.closed') AND o.entity_id=?))
    ORDER BY (o.event_type='cash.closed') DESC, (o.status='blocked') DESC, o.seq LIMIT 1`).get(sessionId, sessionId) as { t: string; s: string; r: string | null; op: string | null; n: number | null } | undefined;
  const local = h.raw.prepare("SELECT status FROM cash_sessions WHERE id=?").get(sessionId) as { status: string } | undefined;
  if (!r) return local?.status === "closed" ? "aqui ele já fechou e tudo foi enviado, mas lá o caixa continua aberto: feche-o no StarChef (Caixa) e a fila segue" : "ele ainda não foi fechado";
  const what = `${LABEL[r.t] ?? r.t}${r.n ? ` ${r.n}` : ""} dele`;
  if (r.s === "blocked") return `${what} foi recusado(a) pelo StarChef (${(r.r ?? "").replace(/\.$/, "")}): resolva e use Reenviar na F9`;
  if (r.op && operatorId && r.op !== operatorId) return `${what} é de outro operador e só vai quando ele entrar neste PDV`;
  return `${what} ainda não foi${r.r ? ` (${r.r.replace(/\.$/, "")})` : ""}`;
}

/** Sessão do caixa de uma operação do caixa: a abertura e o fechamento são a própria; o resto leva no corpo. */
const sessionOf = (t: string, entity: string, payload: string) => (t === "cash.opened" || t === "cash.closed" ? entity : str((JSON.parse(payload) as { cashSessionId?: unknown }).cashSessionId));

/**
 * Descarta a operação do caixa recusada de um turno que nunca existiu no StarChef (abertura recusada), já fechado aqui e
 * sem venda dele por enviar (foram no caixa aberto). Sem isso ficaria "Recusada" para sempre na F9.
 */
export function discardDeadTurn(h: Handle, id: string, operatorId: string | null): boolean {
  const row = h.raw.prepare("SELECT event_type t, status s, entity_id e, payload FROM sync_outbox WHERE id=?").get(id) as { t: string; s: string; e: string; payload: string } | undefined;
  if (!row || !row.t.startsWith("cash.") || row.s !== "blocked") return false;
  const session = sessionOf(row.t, row.e, row.payload);
  const closed = h.raw.prepare("SELECT 1 FROM cash_sessions WHERE id=? AND status='closed' AND remote_id IS NULL").get(session);
  // A abertura recusada (ou já descartada: as demais operações do turno vêm depois dela).
  const opening = h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='cash.opened' AND entity_id=? AND (status='blocked' OR (status='sent' AND failure_reason LIKE 'Descartado:%'))").get(session);
  if (!closed || !opening) throw new DomainError("Só a operação de um caixa já fechado aqui, com a abertura recusada pelo StarChef, pode ser descartada.");
  const sales = (h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE event_type='sale.completed' AND status<>'sent' AND json_extract(payload,'$.cashSessionId')=?").get(session) as { n: number }).n;
  if (sales > 0) throw new DomainError(`Este caixa ainda tem ${sales} venda(s) por enviar: use "Enviar no caixa aberto" nelas antes.`);
  h.raw.prepare("UPDATE sync_outbox SET status='sent', failure_reason='Descartado: ' || coalesce(failure_reason,'') WHERE id=?").run(id);
  audit(h.db as unknown as Q, "sync.discard", "sync_outbox", id, `${row.t} do caixa ${session}`, operatorId);
  return true;
}

/** A abertura passou (reenviada depois de resolver lá): quem esperava por ela volta à fila sozinho. */
export function releaseAfterOpening(h: Handle, session: string): number {
  return h.raw.prepare(`UPDATE sync_outbox SET status='pending', failure_reason=NULL, next_attempt_at=NULL WHERE status='blocked' AND failure_reason LIKE ?
    AND (json_extract(payload,'$.cashSessionId')=? OR (event_type='cash.closed' AND entity_id=?))`).run(`${OPENING_REFUSED}%`, session, session).changes;
}

/** Abertura do caixa recusada (bloqueada): quem depende dela não chega nunca. Recusa com o motivo, em vez de esperar calado. */
export function openingRefused(h: Handle, session: string, isSale: boolean): string | null {
  const o = h.raw.prepare("SELECT status s, failure_reason r FROM sync_outbox WHERE event_type='cash.opened' AND entity_id=?").get(session) as { s: string; r: string | null } | undefined;
  if (o?.s !== "blocked") return null;
  return `${OPENING_REFUSED} (${(o.r ?? "").replace(/\.$/, "")}). Resolva lá e reenvie a abertura${isSale ? `, ou feche este caixa, abra outro e use "Enviar no caixa aberto"` : ""}.`;
}
