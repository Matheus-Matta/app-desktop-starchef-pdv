/**
 * Fila comercial: envia ao StarChef v3 o que já aconteceu aqui. Independente da fila fiscal.
 * - caixa: POST /cash-register/open|{id}/withdrawal|supply|close, com Idempotency-Key = id do evento;
 * - venda: POST /orders/submit/ — pedido, itens e recebimentos com o UUID daqui: reenviar nunca duplica.
 * Recusa do servidor não é repetida sozinha: fica BLOQUEADA, com o motivo, até alguém resolver.
 *
 * Duas pistas, andando juntas: a do CAIXA (abertura, sangria, suprimento, fechamento, autorização) vai em ordem; a dos
 * PEDIDOS (venda, nota, comanda) não depende de ordem entre si. Uma não espera a outra travar: venda recusada não
 * segura o fechamento, e o caixa esperando aprovação não segura as notas.
 */
import { randomUUID } from "node:crypto";

import type { SyncItem, SyncPage, SyncQuery } from "../../shared/ipc.ts";
import { type ApiClient, ApiError, OfflineError, SessionExpired } from "../backend/api.ts";
import { getProduct } from "../backend/catalog.ts";
import { loadReference, nfceMode, refreshMethods } from "../backend/reference.ts";
import { formatQty, lineTotal } from "../../shared/money.ts";
import { configure, NO_OPTIONS } from "../../shared/sale.ts";
import { Hold, itemsBody, MissingMethod, money, Refused, type SalePayload, saleBody } from "./body.ts";
import { approval } from "../services/cash.ts";
import { launchBody } from "../services/commands.ts";
import { checkoutBody, type WeighingPayload } from "../services/quickScale.ts";
import { terminalEmits } from "../fiscal/kit.ts";
import type { Handle } from "../database/index.ts";
import { audit, DomainError, nowIso, type Q } from "../services/common.ts";
import { discardDeadTurn, moveIfStale, moveToOpenCash, openingRefused, page, releaseAfterOpening, toItem, turnBlocker } from "./queue.ts";

/** Nota sem DANFE válido: a situação vai ao StarChef como registro (`recusa`). */
const UNISSUED = new Set(["rejected", "blocked", "pending", "sending", "uncertain"]);
const STATUS_TEXT: Record<string, string> = { rejected: "Nota recusada.", blocked: "Nota bloqueada.", pending: "Nota na fila do terminal.", sending: "Nota sendo enviada.", uncertain: "Nota conferindo na SEFAZ." };

export const SUPPORTED = ["cash.opened", "cash.withdrawal", "cash.supply", "cash.closed", "cash.approval", "sale.completed", "fiscal_document.updated", "command.items", "command.kitchen", "command.note", "command.void", "command.link", "command.transfer", "table.order", "table.void", "table.release"] as const;
const IN = SUPPORTED.map((t) => `'${t}'`).join(",");
/** A venda (linha de `sync_outbox`) é de um turno já fechado neste terminal: vai nele, por quem estiver logado. */
export const LATE = "EXISTS (SELECT 1 FROM cash_sessions cs WHERE cs.id = json_extract(sync_outbox.payload,'$.cashSessionId') AND cs.status='closed')";

type Row = { id: string; seq: number; event_type: string; entity_id: string; operator_id: string | null; payload: string; attempts: number };
type CashRow = { id: string; station_id: string | null; remote_id: string | null; remote_note: string | null; opening_cents: number; operator_id: string | null; open_approval: string | null };
/** Situações do caixa no StarChef em que ele não recebe mais nada: cancelado/liberado lá por um gerente. */
const DEAD = new Set(["cancelled", "canceled", "force_released", "released"]);


const str = (v: unknown) => (typeof v === "string" ? v : "");
const brl = (c: number) => money(c).replace(".", ",");
const backoff = (n: number) => Math.min(5_000 * 2 ** Math.min(n, 7), 5 * 60_000);

export { money, saleBody } from "./body.ts";

export type CommercialDeps = {
  /** Sessão atual, ou null fora de sessão. */
  current: () => { h: Handle; api: ApiClient; operatorId: string; restaurantId: string } | null;
  onChange: () => void; now?: () => number;
  /** Emissor em modo de simulação (só fora do app instalado). */
  simulated?: () => boolean;
  /** Senha do restaurante guardada para a venda com desconto liberado (ver security/vault.ts). */
  secrets?: { get(id: string): Promise<string | null>; drop(id: string): Promise<void> };
  /** Assina a venda com a chave deste PC (`security/signing.ts`): o StarChef a aceita como o caixa a fechou. */
  sign?: (body: Record<string, unknown>) => Promise<{ chave: string; valor: string } | null>;
  /** Prova da senha do restaurante para o caixa remoto (null: sem senha neste terminal). */
  cashProof?: (remoteCashId: string, nonce: string) => string | null;
};

export class CommercialSync {
  private running: Promise<void> | null = null;
  private again = false;
  private readonly d: CommercialDeps;
  constructor(d: CommercialDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }

  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.pass();
      } while (this.again);
    })().finally(() => {
      this.running = null;
      this.d.onChange();
    });
    return this.running;
  }

  private async pass() {
    const c = this.d.current();
    if (!c) return;
    await this.checkOpenings(c.h, c.api);
    // Só o que ESTE operador fez: o backend grava a venda em nome de quem está autenticado. Lançamento de comanda não mexe
    // em dinheiro e trava a cobrança dela: vai com quem estiver (quem lançou fica na auditoria daqui).
    // A venda de um turno já fechado aqui também vai com quem estiver: assinada por este terminal, o StarChef (3.2.20+) a
    // põe no turno em que ela foi feita, em nome do dono dele. Antes ela ficava presa até aquele operador entrar de novo.
    // A situação da nota (autorizada depois, cancelada) é do terminal, não de quem vendeu: também vai com quem estiver.
    const late = this.d.sign ? ` OR (event_type='sale.completed' AND ${LATE})` : "";
    const rows = c.h.raw.prepare(`SELECT id, seq, event_type, entity_id, operator_id, payload, attempts FROM sync_outbox
      WHERE event_type IN (${IN}) AND status IN ('pending','failed','sending') AND (operator_id = ? OR event_type LIKE 'command.%' OR event_type LIKE 'table.%' OR event_type='fiscal_document.updated'${late}) AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY priority DESC, seq LIMIT 200`).all(c.operatorId, new Date(this.now()).toISOString()) as Row[];
    let lanes = [rows.filter((r) => r.event_type.startsWith("cash.")), rows.filter((r) => !r.event_type.startsWith("cash."))];
    let moved = 0;
    // Uma pista pode esperar a outra (a venda espera a abertura; o fechamento espera as vendas). Se a outra andou, quem
    // esperava tenta de novo na mesma passada, em vez de esperar 20 s.
    for (let round = 0; round < 4 && lanes.some((l) => l.length); round++) {
      const res = await Promise.all(lanes.map((l) => this.lane(c, l)));
      moved += res.reduce((n, x) => n + x.sent, 0);
      if (!res.some((x) => x.sent > 0)) break;
      lanes = res.map((x) => x.held);
    }
    // Fila grande (mais de 200): o lote andou, então emenda o próximo já, sem esperar o intervalo.
    if (rows.length === 200 && moved > 0) this.again = true;
  }

  /**
   * Uma pista da fila, na ordem em que aconteceu. Sem rede ou sessão vencida, para esta pista (a outra para sozinha).
   * Devolve quantas foram e as que ficaram esperando outra operação (Hold).
   */
  private async lane(c: NonNullable<ReturnType<CommercialDeps["current"]>>, rows: Row[]): Promise<{ sent: number; held: Row[] }> {
    const now = c.h.raw.prepare("SELECT status, payload FROM sync_outbox WHERE id=?");
    const out = { sent: 0, held: [] as Row[] };
    for (const listed of rows) {
      if (!c.h.raw.open || this.d.current()?.h !== c.h) return out; // saiu ou trocou de loja no meio
      const cur = now.get(listed.id) as { status: string; payload: string } | undefined;
      if (!cur || cur.status === "sent") continue; // já foi junto de outro envio (a nota com a venda)
      // Como está AGORA: a venda refeita (mudou de caixa) na tentativa anterior desta passada vai com o corpo novo.
      const row = { ...listed, payload: cur.payload };
      const mark = (status: string, reason: string | null, waitMs = 0, attempts = row.attempts) => {
        if (!c.h.raw.open) return;
        c.h.raw.prepare("UPDATE sync_outbox SET status=?, failure_reason=?, attempts=?, last_attempt_at=?, next_attempt_at=? WHERE id=?")
          .run(status, reason, attempts, nowIso(), waitMs ? new Date(this.now() + waitMs).toISOString() : null, row.id);
      };
      try {
        mark("sending", null, 0, row.attempts + 1);
        await this.send(c.h, c.api, c.restaurantId, row);
        mark("sent", null, 0, row.attempts + 1);
        // A senha que liberou o desconto só sai do cofre com a venda marcada como enviada: uma queda antes disto refaz o
        // envio, e sem ela a venda (que já existe lá) ficaria recusada para sempre.
        if (row.event_type === "sale.completed" && c.h.raw.open && (JSON.parse(row.payload) as SalePayload).approved) await this.d.secrets?.drop(row.entity_id).catch(() => undefined);
        out.sent++;
      } catch (e) {
        if (e instanceof Hold) {
          mark("pending", e.message, 20_000);
          out.held.push(row);
        }
        else if (e instanceof Refused) this.block(c.h, row, e.message, mark);
        else if (e instanceof SessionExpired) {
          mark("pending", "Entre novamente para enviar.", 30_000);
          return { sent: out.sent, held: [] };
        } else if (e instanceof OfflineError) {
          mark("failed", e.message, backoff(row.attempts), row.attempts + 1);
          if (e.status !== 500) return { sent: out.sent, held: [] }; // sem rede: o resto também não vai. 500 é desta operação: segue as outras.
        } else if (e instanceof ApiError && (e.status === 429 || e.status === 401)) {
          mark("pending", e.message, 60_000);
          return { sent: out.sent, held: [] };
        } else if (e instanceof ApiError) this.block(c.h, row, e.message, mark);
        else if (!c.h.raw.open) return out;
        else {
          mark("failed", "Falha inesperada ao enviar.", backoff(row.attempts), row.attempts + 1);
          console.error("[sync]", e);
        }
      }
    }
    return out;
  }

  /**
   * Abertura ou fechamento esperando aprovação (remote_note 'pending' | 'closing'): o PDV fica bloqueado pedindo a autorização.
   * Aprovado no StarChef, sem nada na fila ninguém mais perguntaria: confere lá e libera. Sem rede ou erro: próxima passada.
   */
  private async checkOpenings(h: Handle, api: ApiClient) {
    const rows = h.raw.prepare(`SELECT id, remote_id, remote_note FROM cash_sessions WHERE remote_id IS NOT NULL
      AND ((remote_note = 'closing' AND close_approval IS NULL) OR (remote_note IS NOT NULL AND remote_note <> 'closing' AND open_approval IS NULL)) ORDER BY opened_at LIMIT 5`).all() as { id: string; remote_id: string; remote_note: string }[];
    for (const s of rows) {
      // Fechamento com diferença marcado aqui e ainda não enviado: lá o caixa ainda está aberto, e isso não é aprovação.
      if (s.remote_note === "closing" && h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='cash.closed' AND entity_id=? AND status<>'sent'").get(s.id)) continue;
      const r = (await api.request("GET", `/cash-register/${s.remote_id}/`).catch(() => null)) as Record<string, unknown> | null;
      if (!r || !h.raw.open) return;
      const st = str(r.status);
      if (!st) continue;
      const closing = st.startsWith("pending") && r.pending_operation === "closing";
      // a abertura valeu e agora é o fechamento que espera; aprovado (aberto/fechado) libera. Cancelado lá: a fila reabre.
      const note = closing ? "closing" : s.remote_note === "closing" || (!st.startsWith("pending") && !DEAD.has(st)) ? null : s.remote_note;
      if (note !== s.remote_note) h.raw.prepare("UPDATE cash_sessions SET remote_note=? WHERE id=? AND remote_id=?").run(note, s.id, s.remote_id);
    }
  }

  private block(h: Handle, row: Row, reason: string, mark: (s: string, r: string) => void) {
    mark("blocked", reason);
    audit(h.db as unknown as Q, "sync.blocked", row.event_type, row.entity_id, reason.slice(0, 200), row.operator_id);
  }

  private cash(h: Handle, id: string) { return h.raw.prepare("SELECT id, station_id, remote_id, remote_note, opening_cents, operator_id, open_approval FROM cash_sessions WHERE id=?").get(id) as CashRow | undefined; }

  private async send(h: Handle, api: ApiClient, restaurantId: string, row: Row) {
    const p = JSON.parse(row.payload) as Record<string, unknown>;
    if (row.event_type === "cash.opened") return this.openCash(h, api, restaurantId, row, p);
    if (row.event_type === "fiscal_document.updated") return this.invoice(h, api, row);
    if (row.event_type === "command.items") {
      const item = p.item as Parameters<typeof launchBody>[0], w = p.weighing as WeighingPayload | undefined;
      // Repasse do fechamento na loja (lan/closing.ts): o lançamento de um colega, com o autor e a assinatura dele. O
      // StarChef (3.2.21+) confere a assinatura e grava com o autor original; o anterior grava como deste operador.
      const d = p.delegated as { origin?: string; event?: Record<string, unknown> } | undefined;
      if (d?.origin && d.event) {
        await api.request("POST", `/commands/${row.entity_id}/items/`, { ...launchBody(item), origem: { terminal: d.origin, evento: d.event } }, undefined);
        return;
      }
      // Pesagem da Balança Rápida: registrada como pesagem (leitura da balança, id da pesagem). Balança que não é do
      // StarChef, removida de lá ou perfil sem permissão de operar balança: entra como item por quilo, que é o que importa.
      if (w?.scale) {
        try {
          await api.request("POST", `/scales/${w.scale}/checkout-command/`, checkoutBody(item, w), undefined);
          return;
        } catch (e) {
          if (!(e instanceof ApiError) || ![403, 404, 405].includes(e.status)) throw e;
        }
      }
      await api.request("POST", `/commands/${row.entity_id}/items/`, launchBody(item), undefined);
      return;
    }
    if (row.event_type === "command.kitchen") return this.commandKitchen(h, api, row, p);
    if (row.event_type === "command.void") {
      const before = h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE seq < ? AND event_type='command.items' AND entity_id=? AND status NOT IN ('sent','blocked')").get(row.seq, row.entity_id) as { n: number };
      if (before.n > 0) throw new Hold("O cancelamento espera os lançamentos desta comanda.");
      this.cashFirst(h, row);
      // O item já tinha saído lá (outro caixa cobrou ou cancelou): não há o que cancelar.
      // `checkout`: é o caixa tirando o item com o caixa aberto, sem senha (a decisão do restaurante); o StarChef confere
      // que o caixa de quem pede está aberto lá.
      await api.request("DELETE", `/commands/${row.entity_id}/items/${str(p.itemId)}/void/`, { reason: str(p.reason), checkout: true }, undefined).catch((e: unknown) => { if (!(e instanceof ApiError && e.status === 404)) throw e; });
      return;
    }
    if (row.event_type === "command.link" || row.event_type === "command.transfer") {
      // A comanda aberta aqui só existe lá depois do primeiro lançamento: vincular antes dá "não encontrada". A troca de
      // mesa leva as comandas que estão na mesa: espera os vínculos feitos antes dela (que já esperam os lançamentos). E um
      // não passa à frente do outro: fora da ordem, a comanda terminava em outra mesa lá.
      const link = row.event_type === "command.link";
      const before = h.raw.prepare(`SELECT count(*) n FROM sync_outbox WHERE seq < ? AND status NOT IN ('sent','blocked') AND ${link ? "(event_type='command.transfer' OR (event_type IN ('command.items','command.link') AND entity_id=?))" : "event_type IN ('command.link','command.transfer')"}`)
        .get(...(link ? [row.seq, row.entity_id] : [row.seq])) as { n: number };
      if (before.n > 0) throw new Hold("Espera o que foi feito antes na comanda ou na mesa chegar ao StarChef.");
    }
    if (row.event_type === "command.link") {
      const table = str(p.tableId);
      await api.request("POST", `/commands/${row.entity_id}/${table ? "link-table" : "unlink-table"}/`, table ? { table_id: table } : {}, undefined);
      return;
    }
    if (row.event_type === "command.transfer") {
      await api.request("POST", `/tables/${row.entity_id}/transfer-commands/`, { to_table_id: str(p.to) }, undefined);
      return;
    }
    if (row.event_type.startsWith("table.")) return this.table(h, api, restaurantId, row, p);
    if (row.event_type === "command.note") {
      const before = h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE seq < ? AND event_type IN ('command.items','command.kitchen') AND entity_id=? AND status NOT IN ('sent','blocked')").get(row.seq, row.entity_id) as { n: number };
      if (before.n > 0) throw new Hold("A observação espera os lançamentos desta comanda.");
      try {
        await api.request("PATCH", `/commands/${row.entity_id}/items/${str(p.itemId)}/note/`, { customer_note: str(p.note) }, undefined);
      } catch (e) {
        // Já foi para a cozinha (o cupom impresso aqui saiu com a observação) ou o item sumiu: não há o que mudar lá.
        if (!(e instanceof ApiError) || ![400, 404].includes(e.status)) throw e;
      }
      return;
    }
    if (row.event_type === "cash.approval") return this.approve(h, api, row, p);
    const sessionId = str(row.event_type === "cash.closed" ? p.id : p.cashSessionId);
    const cash = this.cash(h, sessionId);
    if (!cash?.remote_id) {
      const refused = openingRefused(h, sessionId, row.event_type === "sale.completed");
      throw refused ? new Refused(refused) : new Hold("Aguardando a abertura do caixa chegar ao StarChef.");
    }
    await this.ensureOpen(h, api, restaurantId, cash);
    try {
      return await this.cashOp(h, api, restaurantId, row, p, sessionId, cash.remote_id);
    } catch (e) {
      // Recusa do StarChef: pode ser o caixa cancelado lá depois que este terminal abriu. Então reabre e tenta de novo.
      if (!(e instanceof ApiError) || ![400, 404, 409].includes(e.status)) throw e;
      // O turno desta venda já fechou lá e o StarChef não a aceitou nele (servidor sem a venda atrasada no turno
      // fechado, ou turno que não é mais deste operador): vai no caixa aberto agora, como o "Enviar no caixa aberto".
      // A de OUTRO operador não muda de gaveta sozinha (StarChef sem a venda de outro operador no turno, ou venda sem
      // assinatura): fica recusada na F9, com "Enviar no caixa aberto" para quem decidir.
      if (row.event_type === "sale.completed" && /não está mais aberta/i.test(e.message)) {
        if (row.operator_id !== this.d.current()?.operatorId) throw new Refused(`O StarChef não aceitou a venda no turno em que ela foi feita (${e.message.replace(/\.$/, "")}). Atualize o StarChef (3.2.20 ou mais novo) e use Reenviar, ou use "Enviar no caixa aberto".`);
        const moved = (() => { try { return moveToOpenCash(h, row.id, row.operator_id, true); } catch { return null; } })();
        if (moved) throw new Hold(`${moved} O StarChef não aceitou mais no turno dela.`);
      }
      if (!(await this.revive(h, api, restaurantId, cash))) throw e;
      const again = this.cash(h, sessionId);
      if (!again?.remote_id) throw new Hold("Aguardando a reabertura do caixa no StarChef.");
      await this.ensureOpen(h, api, restaurantId, again);
      return this.cashOp(h, api, restaurantId, row, p, sessionId, again.remote_id);
    }
  }

  private async cashOp(h: Handle, api: ApiClient, restaurantId: string, row: Row, p: Record<string, unknown>, sessionId: string, remoteId: string) {
    const cash = { remote_id: remoteId };
    if (row.event_type === "sale.completed") {
      // Comanda cobrada sem rede: o que foi lançado E cancelado nela aqui vai antes (o StarChef precisa conhecer o item, e
      // sem o cancelamento lá a conta dele tem o item que a cobrança daqui não tem). Recusado não segura.
      const cards = [...new Set((p as unknown as SalePayload).items.flatMap((i) => (i.command && !i.cancelled ? [i.command.id] : [])))];
      const ahead = cards.length ? (h.raw.prepare(`SELECT count(*) n FROM sync_outbox WHERE seq < ? AND event_type IN ('command.items','command.void') AND status IN ('pending','sending','failed') AND entity_id IN (${cards.map(() => "?").join(",")})`).get(row.seq, ...cards) as { n: number }).n : 0;
      if (ahead > 0) throw new Hold(`A venda espera ${ahead} lançamento(s) ou cancelamento(s) de comanda feitos sem rede chegarem ao StarChef.`);
      if (this.tableAhead(h, row)) throw new Hold("A venda espera o pedido da mesa chegar ao StarChef.");
      return this.sale(h, api, restaurantId, cash.remote_id, p as unknown as SalePayload);
    }
    if (row.event_type === "cash.closed") {
      // A de outro operador neste turno só iria quando ele entrar (e lá o caixa é de quem abriu): não segura o fechamento.
      const before = h.raw.prepare(`SELECT count(*) n FROM sync_outbox WHERE seq < ? AND event_type IN (${IN}) AND status NOT IN ('sent','blocked') AND json_extract(payload,'$.cashSessionId') = ? AND operator_id IS ?`).get(row.seq, sessionId, row.operator_id) as { n: number };
      // Espera o que ainda vai chegar; o que o StarChef recusou não segura o fechamento (reenviar depois é com o operador).
      if (before.n > 0) throw new Hold(`Fechamento espera ${before.n} operação(ões) deste caixa ainda não enviadas.`);
      // O cancelamento sem senha vale só com o caixa aberto lá: os feitos antes do fechamento chegam antes dele.
      const voids = h.raw.prepare("SELECT 1 FROM sync_outbox WHERE seq < ? AND event_type IN ('command.void','table.void') AND status NOT IN ('sent','blocked')").get(row.seq);
      if (voids) throw new Hold("Fechamento espera os cancelamentos de item feitos com este caixa aberto.");
      const c = (await api.request("POST", `/cash-register/${cash.remote_id}/close/`, { actual_amount: money(p.countedCents as number) }, row.id)) as Record<string, unknown> | null;
      // fechou com diferença acima da tolerância: espera aprovação lá, e o caixa segue ocupado até ela
      // A resposta do StarChef manda: fechou lá (dentro da margem, ou já autorizado) libera a marcação feita aqui.
      h.raw.prepare("UPDATE cash_sessions SET remote_note=? WHERE id=? AND (remote_note IS NULL OR remote_note='closing')").run(str(c?.status).startsWith("pending") ? "closing" : null, sessionId);
      return;
    }
    const m = (await api.request("POST", `/cash-register/${cash.remote_id}/${row.event_type === "cash.supply" ? "supply" : "withdrawal"}/`, { amount: money(p.amountCents as number), reason: str(p.reason) }, row.id)) as Record<string, unknown> | null;
    if (str(m?.id)) h.raw.prepare("UPDATE cash_movements SET remote_id=? WHERE id=?").run(str(m!.id), row.entity_id);
  }

  /**
   * Autorização pela senha do restaurante, feita aqui (talvez sem rede): manda ao StarChef a PROVA (HMAC do hash), nunca a senha.
   * Espera a operação chegar antes; divergência só é autorizada se lá ela ainda espera aprovação.
   */
  private async approve(h: Handle, api: ApiClient, row: Row, p: Record<string, unknown>) {
    const sessionId = str(p.cashSessionId);
    const before = h.raw.prepare(`SELECT count(*) n FROM sync_outbox WHERE seq < ? AND status NOT IN ('sent','blocked') AND event_type LIKE ? AND (json_extract(payload,'$.cashSessionId') = ? OR (event_type IN ('cash.opened','cash.closed') AND entity_id = ?))`).get(row.seq, p.kind === "opening" ? "cash.opened" : "cash.%", sessionId, sessionId) as { n: number }; // a abertura não espera o que depende dela
    if (before.n > 0) throw new Hold("A autorização espera a operação do caixa chegar ao StarChef.");
    const cash = this.cash(h, sessionId);
    if (!cash?.remote_id) throw new Hold("Aguardando a abertura do caixa chegar ao StarChef.");
    // Sem senha na loja (manager): vai só a observação e o StarChef confere o login. Senão, a prova da senha do restaurante.
    const nonce = str(p.nonce), proof = p.manager === true ? null : this.d.cashProof?.(cash.remote_id, nonce);
    if (!proof && p.manager !== true) throw new Refused("A senha do restaurante não está mais neste terminal: autorize no StarChef.");
    const body: Record<string, unknown> = proof ? { reason: str(p.reason), cash_password_proof: proof, proof_nonce: nonce } : { reason: str(p.reason) };
    if (str(p.movementId)) {
      const m = h.raw.prepare("SELECT remote_id r FROM cash_movements WHERE id=?").get(str(p.movementId)) as { r: string | null } | undefined;
      if (!m?.r) throw new Hold("A autorização espera a movimentação chegar ao StarChef.");
      body.movement = m.r;
    } else {
      // Fechou (ou abriu) dentro da tolerância lá: não há o que autorizar. Autorizar sessão que não espera mudaria o estado dela.
      const r = (await api.request("GET", `/cash-register/${cash.remote_id}/`)) as Record<string, unknown>;
      if (r.status !== "pending_manager_approval") return;
    }
    await api.request("POST", `/cash-register/${cash.remote_id}/approve/`, body, row.id);
    if (p.kind === "opening") h.raw.prepare("UPDATE cash_sessions SET remote_note=NULL WHERE id=? AND remote_note<>'closing'").run(sessionId);
  }

  /** Eventos anteriores do mesmo pedido de mesa ainda não entregues (o recusado não segura: está na F9 com o motivo). */
  private tableAhead(h: Handle, row: Row) {
    return (h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE seq < ? AND event_type LIKE 'table.%' AND entity_id=? AND status NOT IN ('sent','blocked')").get(row.seq, row.entity_id) as { n: number }).n > 0;
  }

  /**
   * Pedido de mesa (ver services/tableOrders.ts), sempre pelo mesmo UUID e na ordem: abrir/atualizar (pessoas e o que já
   * foi à cozinha, com a rodada), cancelar item já enviado, descartar a mesa aberta sem consumo.
   */
  /**
   * O cancelamento sem senha (`checkout`) vale com o caixa de quem pede ABERTO no StarChef. As pistas andam em paralelo:
   * logo cedo, o cancelamento chegaria antes da abertura do caixa e seria recusado. Espera a abertura feita antes dele.
   */
  private cashFirst(h: Handle, row: Row) {
    // Só a abertura do turno em que o cancelamento foi feito (a última antes dele): uma abertura antiga presa não trava tudo.
    const opening = h.raw.prepare("SELECT status s FROM sync_outbox WHERE seq < ? AND event_type='cash.opened' ORDER BY seq DESC LIMIT 1").get(row.seq) as { s: string } | undefined;
    if (opening && opening.s !== "sent" && opening.s !== "blocked") throw new Hold("O cancelamento espera a abertura do caixa chegar ao StarChef.");
  }

  private async table(h: Handle, api: ApiClient, restaurantId: string, row: Row, p: Record<string, unknown>) {
    if (this.tableAhead(h, row)) throw new Hold("Espera o envio anterior desta mesa.");
    const refuse = (e: unknown, ok: number[] = []) => {
      if (e instanceof ApiError && ok.includes(e.status)) return;
      if (e instanceof ApiError && [400, 409].includes(e.status)) throw new Refused(e.message);
      throw e;
    };
    if (row.event_type === "table.order") {
      // A mesa usada por outro cliente antes deste: lá ela só fica livre quando a venda (ou a liberação) dele chega PAGA.
      // os quatro estados não enviados um a um (ix_outbox_seq_status): com `<> 'sent'` a busca lia a fila inteira (330 ms com um ano de loja)
      const before = h.raw.prepare(`SELECT s.status st FROM sync_outbox s WHERE s.seq < ? AND s.entity_id <> ? AND s.status IN ('pending','sending','failed','blocked') AND (
          (s.event_type='sale.completed' AND json_extract(s.payload,'$.table.id')=?)
          OR (s.event_type='table.release' AND (json_extract(s.payload,'$.tableId')=? OR EXISTS (SELECT 1 FROM sync_outbox o WHERE o.event_type='table.order' AND o.entity_id=s.entity_id AND json_extract(o.payload,'$.tableId')=?)))) LIMIT 1`)
        .get(row.seq, row.entity_id, str(p.tableId), str(p.tableId), str(p.tableId)) as { st: string } | undefined;
      // a recusada não segura (como no resto da fila): este também para na F9, com o motivo, e o caixa pode fechar
      if (before?.st === "blocked") throw new Refused("A venda anterior desta mesa foi recusada pelo StarChef, e lá a mesa continua ocupada: resolva-a e use Reenviar.");
      if (before) throw new Hold("Espera a venda anterior desta mesa chegar ao StarChef.");
      await api.request("POST", "/orders/submit/", { id: row.entity_id, restaurant: restaurantId, order_type: "table", table: str(p.tableId), guests: Number(p.guests) || 0,
        items: itemsBody((p.items ?? []) as SalePayload["items"]), payments: [], ...(p.kitchen ? { kitchen: { client_batch_serial: str((p.kitchen as Record<string, unknown>).serial), offline_printed: (p.kitchen as Record<string, unknown>).printed === true } } : {}) }, undefined).catch((e: unknown) => refuse(e));
      return;
    }
    // Item que nunca chegou, ou pedido já descartado: não há o que cancelar lá.
    // `checkout`: o caixa tira o item sem senha, como na comanda (o StarChef confere que o caixa de quem pede está aberto lá).
    if (row.event_type === "table.void") this.cashFirst(h, row);
    if (row.event_type === "table.void") await api.request("DELETE", `/orders/${row.entity_id}/items/${str(p.itemId)}/void/`, { reason: str(p.reason), offline_printed: true, checkout: true }, undefined).catch((e: unknown) => refuse(e, [404]));
    else await api.request("POST", `/orders/${row.entity_id}/cancel/`, { reason: str(p.reason) || "Mesa liberada sem consumo" }, undefined).catch((e: unknown) => refuse(e, [404]));
  }

  /** O servidor manda TUDO o que está pendente na comanda: só vale "já impresso" se os pendentes forem todos daqui. */
  private async commandKitchen(h: Handle, api: ApiClient, row: Row, p: Record<string, unknown>) {
    const before = h.raw.prepare("SELECT count(*) n FROM sync_outbox WHERE seq < ? AND event_type='command.items' AND entity_id=? AND status <> 'sent'").get(row.seq, row.entity_id) as { n: number };
    if (before.n > 0) throw new Hold("A cozinha espera os lançamentos desta comanda.");
    const d = (await api.request("GET", `/commands/${row.entity_id}/items/`)) as { items?: unknown };
    const open = ((Array.isArray(d.items) ? d.items : []) as Record<string, unknown>[]).filter((i) => i.status === "pending").map((i) => str(i.id));
    const mine = new Set(Array.isArray(p.itemIds) ? p.itemIds.map(String) : []);
    if (!open.some((i) => mine.has(i))) return; // já foi: resposta perdida, ou outro mandou
    await api.request("POST", `/commands/${row.entity_id}/send-to-kitchen/`, { client_batch_serial: p.serial, offline_printed: p.printed === true && open.every((i) => mine.has(i)) }, undefined);
  }

  private async openCash(h: Handle, api: ApiClient, restaurantId: string, row: Row, p: Record<string, unknown>) {
    await this.openRemote(h, api, restaurantId, row.entity_id, str(p.stationId), p.openingCents as number, row.id);
    if (releaseAfterOpening(h, row.entity_id) > 0) this.again = true; // quem esperava vai nesta mesma rodada
  }

  /**
   * O caixa foi cancelado (liberado à força) no StarChef, mas aqui ele existiu e teve vendas: abre outro lá, com o mesmo
   * troco, e o que falta enviar vai para ele. true = reabriu (ou já estava reaberto).
   */
  /** Reabertura em andamento por caixa: as duas pistas podem achar o mesmo caixa cancelado ao mesmo tempo. */
  private readonly reviving = new Map<string, Promise<boolean>>();

  /** Caixa cancelado lá: reabre UMA vez, mesmo com as duas pistas pedindo juntas. */
  private revive(h: Handle, api: ApiClient, restaurantId: string, cash: CashRow): Promise<boolean> {
    const running = this.reviving.get(cash.id);
    if (running) return running;
    // Outra pista já reabriu (o caixa daqui tem outro id lá): nada a fazer, é só tentar de novo.
    if (cash.remote_id && this.cash(h, cash.id)?.remote_id !== cash.remote_id) return Promise.resolve(true);
    const p = this.reopen(h, api, restaurantId, cash).finally(() => this.reviving.delete(cash.id));
    this.reviving.set(cash.id, p);
    return p;
  }

  private async reopen(h: Handle, api: ApiClient, restaurantId: string, cash: CashRow): Promise<boolean> {
    if (!cash.remote_id) return false;
    const r = (await api.request("GET", `/cash-register/${cash.remote_id}/`)) as Record<string, unknown>;
    if (!DEAD.has(str(r.status))) return false;
    const old = cash.remote_id;
    await this.openRemote(h, api, restaurantId, cash.id, str(cash.station_id), cash.opening_cents, randomUUID());
    h.db.transaction((tx) => {
      audit(tx as unknown as Q, "cash.reopened", "cash_session", cash.id, `caixa ${old} estava ${str(r.status)} no StarChef; reaberto`, null);
      // A autorização da abertura (senha do restaurante) foi para o caixa cancelado: vale de novo para o reaberto.
      if (cash.open_approval) approval(tx as unknown as Q, { cashSessionId: cash.id, kind: "opening", reason: cash.open_approval, operatorId: cash.operator_id, manager: !this.d.cashProof?.(cash.remote_id ?? old, "-") });
    });
    return true;
  }

  private async openRemote(h: Handle, api: ApiClient, restaurantId: string, sessionId: string, station: string, openingCents: number, key: string) {
    if (!station) throw new Refused("Este caixa foi aberto sem escolher a estação do StarChef.");
    const row = { entity_id: sessionId };
    let remote: Record<string, unknown>;
    try {
      remote = (await api.request("POST", "/cash-register/open/", { cash_station: station, opening_amount: money(openingCents) }, key)) as Record<string, unknown>;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e;
      // Já aberto no StarChef por este operador, neste terminal e nesta estação (reinstalação, resposta perdida): é este caixa.
      const current = (await api.request("GET", `/cash-register/current/?restaurant=${restaurantId}`).catch((x: unknown) => {
        if (x instanceof ApiError) throw new Refused(e.message);
        throw x;
      })) as Record<string, unknown>;
      const taken = h.raw.prepare("SELECT id, opened_at FROM cash_sessions WHERE remote_id=? AND id<>?").get(str(current.id), row.entity_id) as { id: string; opened_at: string } | undefined;
      if (taken && str(current.status).startsWith("pending") && current.pending_operation === "closing") {
        h.raw.prepare("UPDATE cash_sessions SET remote_note='closing' WHERE id=? AND close_approval IS NULL").run(taken.id);
        throw new Hold(`O fechamento do turno anterior deste caixa (aberto em ${new Date(taken.opened_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}) espera autorização: o PDV pede na tela, ou o gerente aprova no StarChef.`);
      }
      // Ocupado pelo turno ANTERIOR deste terminal (ainda enviando, ou esperando aprovação lá): este espera a vez, não é recusa.
      if (taken && str(current.cash_station) === station) {
        const me = (h.raw.prepare("SELECT operator_id o FROM cash_sessions WHERE id=?").get(sessionId) as { o: string | null } | undefined)?.o ?? null;
        throw new Hold(`Espera o turno anterior deste caixa (aberto em ${new Date(taken.opened_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}) terminar no StarChef: ${turnBlocker(h, taken.id, me)}.`);
      }
      if (str(current.cash_station) !== station || taken) throw new Refused(e.message);
      remote = current;
    }
    if (!str(remote.id)) throw new OfflineError("Resposta inesperada do servidor.");
    // A resposta é da ABERTURA: o fechamento com diferença já marcado aqui (turno aberto e fechado sem rede) continua.
    h.raw.prepare("UPDATE cash_sessions SET remote_id=?, remote_note=CASE WHEN remote_note='closing' THEN 'closing' ELSE ? END WHERE id=?").run(remote.id, remote.status === "open" ? null : "pending", row.entity_id);
  }

  /** Abertura com contagem diferente da última fecha espera gerente no StarChef; até lá ele recusa recebimento. */
  private async ensureOpen(h: Handle, api: ApiClient, restaurantId: string, cash: CashRow) {
    // 'closing': o turno já fechou aqui com diferença; as vendas dele vão antes do fechamento, com o caixa aberto lá.
    if (!cash.remote_note || cash.remote_note === "closing") return;
    const r = (await api.request("GET", `/cash-register/${cash.remote_id}/`)) as Record<string, unknown>;
    if (DEAD.has(str(r.status))) {
      await this.revive(h, api, restaurantId, cash);
      throw new Hold("O caixa tinha sido cancelado no StarChef: foi reaberto lá; o envio continua em seguida.");
    }
    if (str(r.status).startsWith("pending")) throw new Hold("A abertura deste caixa espera aprovação do gerente no StarChef, ou autorize aqui: página do Caixa › Últimos turnos › Autorizar (senha do restaurante).");
    if (r.status !== "open") throw new Hold(`O caixa está "${str(r.status)}" no StarChef e não recebe vendas agora.`);
    h.raw.prepare("UPDATE cash_sessions SET remote_note=NULL WHERE id=?").run(cash.id);
  }

  private async sale(h: Handle, api: ApiClient, restaurantId: string, remoteCash: string, p: SalePayload) {
    const k = h.raw.prepare("SELECT batch_id b, printed_here p FROM kitchen_batches WHERE sale_id=?").get(p.id) as { b: string; p: number } | undefined;
    // cofre do sistema ainda travado: espera (sem a senha o StarChef recusaria o desconto e a venda ficaria recusada)
    const password = p.approved && p.totals.discounts > 0 ? await this.d.secrets?.get(p.id).catch((e: unknown) => { throw new Hold(e instanceof Error ? e.message : "Esperando o cofre do sistema."); }) : null;
    if (p.approved && p.totals.discounts > 0 && !password) throw new Refused("O desconto foi liberado com a senha do restaurante, mas ela não está mais neste terminal. Cancele a venda no StarChef ou peça a um gerente para reenviar.");
    // A nota é deste terminal (o documento nasceu com a venda, ou a loja emite aqui só ao confirmar a impressão ou nunca
    // sozinha e ele ainda não existe): a nuvem não emite outra, e o "Emitir nota" da retaguarda pede a ele (redo.ts).
    // Loja que emite sempre e venda sem documento: feita com a emissão daqui desligada (ligaram antes de ela subir) — a
    // nota é da nuvem, que emite ao receber; marcar deixaria a venda sem nota nenhuma.
    const made = !!h.raw.prepare("SELECT 1 FROM fiscal_documents WHERE sale_id=?").get(p.id);
    const local = made || (terminalEmits(h) && nfceMode(h) !== "always");
    // A nota já pronta vai junto: um envio, uma resposta. Ainda na SEFAZ, vai depois pelo /invoices/register/.
    const note = made ? this.noteFor(h, p.id) : null;
    let body: Record<string, unknown>;
    try {
      body = saleBody(p, restaurantId, remoteCash, loadReference(h));
    } catch (e) {
      // Forma criada ou recriada no StarChef depois do último login: baixa as formas e tenta de novo, antes de recusar.
      if (!(e instanceof MissingMethod)) throw e;
      body = saleBody(p, restaurantId, remoteCash, await refreshMethods(h, api, restaurantId));
    }
    const submit = async (b: Record<string, unknown>) => {
      const all = { ...b, ...(local ? { nota_no_terminal: true } : {}), ...(note ? { nota: note.body } : {}), ...(k ? { kitchen: { client_batch_serial: k.b, offline_printed: k.p === 1 } } : {}), ...(password ? { cash_password: password } : {}) };
      // Sem a assinatura (cofre do Windows indisponível) a venda vai assim mesmo: lá segue as regras de sempre.
      const assinatura = await this.d.sign?.(all).catch(() => null);
      return api.request("POST", "/orders/submit/", assinatura ? { ...all, assinatura } : all, undefined);
    };
    const r = (await submit(body).catch(async (e: unknown) => {
      // O id guardado era de uma forma apagada, inativada ou recriada lá: baixa as formas e tenta UMA vez com o id de agora.
      if (!(e instanceof ApiError) || e.status !== 400 || !/forma de pagamento/i.test(e.message)) throw e;
      const fresh = saleBody(p, restaurantId, remoteCash, await refreshMethods(h, api, restaurantId));
      if (JSON.stringify(fresh.payments) === JSON.stringify(body.payments)) throw e;
      return submit(fresh);
    })) as { order?: Record<string, unknown>; nota?: { registrada?: unknown } };
    const o = r.order;
    if (!o) throw new OfflineError("Resposta inesperada do servidor.");
    // Registrada junto: o envio da nota que estava na fila não precisa sair. Sem `nota` na resposta (StarChef antigo)
    // ou recusada lá, ele sai como sempre.
    if (note && r.nota?.registrada === true) h.raw.prepare("UPDATE sync_outbox SET status='sent', failure_reason=NULL WHERE event_type='fiscal_document.updated' AND entity_id=? AND seq<=? AND status<>'sent'").run(note.docId, note.seq);
    // O envio não leva o endereço. Recusado (apagado do cadastro depois da venda): ela já está lá, paga; não vira "Recusada".
    if (p.service?.kind === "delivery" && o.delivery_address !== p.service.addressId) {
      await api.request("PATCH", `/orders/${p.id}/`, { delivery_address: p.service.addressId }, undefined).catch((e: unknown) => {
        if (!(e instanceof ApiError) || e.status === 401 || e.status === 429) throw e;
        if (h.raw.open) audit(h.db as unknown as Q, "sale.address_refused", "sale", p.id, e.message.slice(0, 250), null);
      });
    }
    h.raw.prepare("UPDATE sales SET remote_number=? WHERE id=?").run(o.sequence == null ? null : String(o.sequence), p.id);
    if (o.payment_status !== "paid") {
      throw new Refused(`Enviada, mas o StarChef registrou R$ ${String(o.total)} (${String(o.payment_status)}). Confira o pedido ${String(o.sequence ?? "")}.`);
    }
    // Paga lá com outro total (venda assinada: a sobra saiu como troco): a venda EXISTE e está paga — reenviar não muda
    // nada, e "Recusada" para sempre na F9 seria mentira. Fica registrado aqui e na auditoria do pedido lá.
    if (Number(o.total).toFixed(2) !== money(p.totals.total)) {
      audit(h.db as unknown as Q, "sale.total_diverged", "sale", p.id, `StarChef R$ ${Number(o.total).toFixed(2)}, aqui R$ ${money(p.totals.total)} (pedido ${String(o.sequence ?? "")})`, null);
    }
    // Nota da nuvem: a venda paga já emite lá sozinha (e a varredura de pagos sem nota tenta de novo). Nenhuma chamada
    // a mais por venda: a F8 busca a situação das últimas notas numa consulta só, quando aberta (`cloudNotes`).
  }

  /** O que vai junto da venda: a nota pronta (XML) ou a recusa. Nada enquanto ela estiver na SEFAZ. */
  private noteFor(h: Handle, saleId: string): { docId: string; seq: number; body: Record<string, unknown> } | null {
    if (this.d.simulated?.()) return null; // SEFAZ simulada não é nota
    const d = h.raw.prepare("SELECT id, status, xml, message, access_key, series, number FROM fiscal_documents WHERE sale_id=?").get(saleId) as
      { id: string; status: string; xml: string | null; message: string; access_key: string | null; series: number; number: number | null } | undefined;
    const seq = d && (h.raw.prepare("SELECT max(seq) s FROM sync_outbox WHERE event_type='fiscal_document.updated' AND entity_id=?").get(d.id) as { s: number | null }).s;
    if (!d || !seq) return null;
    if ((d.status === "authorized" || d.status === "contingency") && d.xml) return { docId: d.id, seq, body: { xml: d.xml } };
    // Sem nota válida (recusada, bloqueada, na fila com erro): vai a situação, para a retaguarda ver o erro.
    if (UNISSUED.has(d.status)) return { docId: d.id, seq, body: { recusa: { situacao: d.status, motivo: d.message || STATUS_TEXT[d.status], chave: d.access_key ?? "", serie: d.series, numero: d.number } } };
    return null;
  }

  /**
   * Situação das últimas notas da nuvem, para a F8: UMA consulta (GET /invoices/), só com a F8 aberta. Antes era um
   * POST /invoices/emit/ a cada venda. Sem rede ou sem permissão: vale o que já estava guardado.
   */
  static async cloudNotes(h: Handle, api: ApiClient, restaurantId?: string) {
    // `restaurant`: o administrador de uma conta com várias lojas via as 20 últimas de TODAS, e as desta podiam nem aparecer
    const q = new URLSearchParams({ ...(restaurantId ? { restaurant: restaurantId } : {}), ordering: "-created_at", page_size: "20", document_model: "65" });
    const d = (await api.request("GET", `/invoices/?${q}`).catch(() => null)) as { results?: unknown } | null;
    const rows = (Array.isArray(d?.results) ? d.results : []) as Record<string, unknown>[];
    const set = h.raw.prepare("UPDATE sales SET cloud_fiscal=? WHERE id=? AND NOT EXISTS (SELECT 1 FROM fiscal_documents f WHERE f.sale_id=sales.id)");
    h.raw.transaction(() => {
      for (const n of rows) {
        if (!str(n.order)) continue;
        set.run(JSON.stringify({ state: str(n.fiscal_state) || str(n.status), number: n.number == null ? "" : String(n.number), message: (str(n.error_message) || str(n.rejection_reason)).slice(0, 300), at: nowIso() }), str(n.order));
      }
    })();
  }

  /** A NFC-e pronta (POST /invoices/register/): o StarChef guarda, nunca emite. Vale o estado de AGORA da nota. */
  private async invoice(h: Handle, api: ApiClient, row: Row) {
    const d = h.raw.prepare("SELECT sale_id, status, xml FROM fiscal_documents WHERE id=?").get(row.entity_id) as { sale_id: string; status: string; xml: string | null } | undefined;
    if (d && UNISSUED.has(d.status)) return this.refusal(h, api, d.sale_id, row);
    if (!d || (d.status !== "authorized" && d.status !== "contingency")) return; // cancelada é registrada no próprio cancelamento
    if (this.d.simulated?.()) return; // SEFAZ simulada não é nota
    const sale = h.raw.prepare("SELECT status s FROM sync_outbox WHERE event_type='sale.completed' AND entity_id=?").get(d.sale_id) as { s: string } | undefined;
    if (sale?.s !== "sent") throw new Hold("A nota espera a venda chegar ao StarChef.");
    if (!d.xml) throw new Refused("Nota autorizada sem o XML neste terminal (recuperada por consulta). Baixe o XML no portal da SEFAZ.");
    try {
      await api.request("POST", "/invoices/register/", { order: d.sale_id, xml: d.xml }, undefined);
    } catch (e) {
      if (e instanceof ApiError && e.status === 405) throw new Hold("O StarChef desta loja ainda não recebe notas do desktop: atualize o servidor.");
      throw e;
    }
  }

  /**
   * Situação da nota que não saiu (recusada, bloqueada, na fila com erro), para a retaguarda ver o erro. É só registro:
   * qualquer recusa do StarChef (inclusive erro do servidor) é engolida e a fila segue. Só a falta de rede tenta de novo.
   */
  private async refusal(h: Handle, api: ApiClient, saleId: string, row: Row) {
    if (this.d.simulated?.()) return;
    const p = JSON.parse(row.payload) as Record<string, unknown>;
    const status = str(p.status);
    if (!UNISSUED.has(status)) return;
    // A venda ainda vai: o registro espera por ela. Venda recusada lá: espera o Refazer/Reenviar dela (descartar a nota
    // aqui perdia o erro de vez quando a venda chegasse depois).
    const sale = h.raw.prepare("SELECT status s FROM sync_outbox WHERE event_type='sale.completed' AND entity_id=?").get(saleId) as { s: string } | undefined;
    if (sale?.s === "blocked") throw new Hold("A situação da nota espera a venda recusada ser refeita ou reenviada (F9).");
    if (sale && sale.s !== "sent") throw new Hold("A situação da nota espera a venda chegar ao StarChef.");
    await api.request("POST", "/invoices/register/", { order: saleId, recusa: { situacao: status, motivo: str(p.message) || STATUS_TEXT[status], chave: str(p.accessKey), serie: p.series, numero: p.number } }, undefined).catch((e: unknown) => {
      if (!(e instanceof ApiError)) throw e;
    });
  }

  // ---------------------------------------------------------------- monitoramento

  get simulated() { return this.d.simulated?.() ?? false; }

  /** A F9: em páginas, por data, com o filtro (pendentes, enviadas, todas). */
  page(h: Handle, q?: SyncQuery): SyncPage { return page(h, IN, q); }

  /** Venda de um caixa já fechado aqui que o StarChef não aceita mais nele: vai no caixa aberto agora. */
  moveToOpenCash(h: Handle, id: string, operatorId: string | null) { return moveToOpenCash(h, id, operatorId); }

  list(h: Handle): SyncItem[] {
    const select = `SELECT o.id, o.event_type, o.status, o.attempts, o.failure_reason, o.created_at, o.operator_id, o.last_attempt_at, o.priority, s.number AS sale_number, s.total_cents
      FROM sync_outbox o LEFT JOIN sales s ON s.id = o.entity_id AND o.event_type = 'sale.completed' WHERE o.event_type IN (${IN})`;
    // Pendente primeiro, recusado na frente; enviadas só para completar. Com anos de vendas, cada parte continua pelo índice.
    const open = h.raw.prepare(`${select} AND o.status IN ('pending','sending','failed','blocked') ORDER BY (o.status = 'blocked') DESC, o.priority DESC, o.seq DESC LIMIT 100`).all() as Record<string, unknown>[];
    const rows = [...open, ...(h.raw.prepare(`${select} AND o.status = 'sent' ORDER BY o.seq DESC LIMIT ?`).all(100 - open.length) as Record<string, unknown>[])];
    return rows.map((r) => toItem(r, false));
  }

  counts(h: Handle) {
    const n = (w: string) => (h.raw.prepare(`SELECT count(*) n FROM sync_outbox WHERE event_type IN (${IN}) AND ${w}`).get() as { n: number }).n;
    return { pending: n("status IN ('pending','failed','sending')"), blocked: n("status = 'blocked'") };
  }

  /**
   * Lançamento de comanda que o StarChef recusou: não existe lá, e sem descartar a comanda nunca seria cobrada aqui. O da
   * mesa também: a conta dela continua aqui, e a venda concluída leva tudo pelo mesmo UUID.
   */
  discard(h: Handle, id: string, operatorId: string | null) {
    if (discardDeadTurn(h, id, operatorId)) return;
    const r = h.raw.prepare("UPDATE sync_outbox SET status='sent', failure_reason='Descartado: ' || coalesce(failure_reason,'') WHERE id=? AND event_type IN ('command.items','command.kitchen','command.note','command.void','command.link','command.transfer','table.order','table.void','table.release') AND status='blocked'").run(id);
    if (r.changes === 0) throw new DomainError("Só uma operação de comanda ou de mesa recusada pode ser descartada.");
    audit(h.db as unknown as Q, "sync.discard", "sync_outbox", id, "", operatorId);
  }

  /**
   * "Enviar agora": fura a vez na sua pista (a mais recente pedida vai primeiro) e tenta já, mesmo a recusada ou a que
   * esperava o próximo intervalo. Não pula dependência: o fechamento continua esperando as vendas que ainda vão.
   */
  prioritize(h: Handle, id: string, operatorId: string | null) {
    const top = (h.raw.prepare("SELECT coalesce(max(priority),0) p FROM sync_outbox WHERE status<>'sent'").get() as { p: number }).p;
    const r = h.raw.prepare("UPDATE sync_outbox SET status='pending', priority=?, failure_reason=NULL, next_attempt_at=NULL WHERE id=? AND status IN ('blocked','failed','pending')").run(top + 1, id);
    if (r.changes === 0) throw new DomainError("Esta operação não está esperando envio.");
    audit(h.db as unknown as Q, "sync.prioritize", "sync_outbox", id, "", operatorId);
  }

  /**
   * "Refazer" a venda recusada porque o produto mudou no StarChef (preço novo, peso virou unidade): os itens vão com o
   * cadastro de agora e o valor COBRADO não muda: a diferença vai como desconto (ficou mais caro) ou acréscimo (ficou
   * mais barato). O StarChef registra o que o cliente pagou. A venda daqui (cupom, nota) continua como foi.
   * Devolve o que mudou, para a tela mostrar.
   */
  redo(h: Handle, id: string, operatorId: string | null): string {
    const row = h.raw.prepare("SELECT event_type t, status s, payload FROM sync_outbox WHERE id=?").get(id) as { t: string; s: string; payload: string } | undefined;
    if (!row || row.t !== "sale.completed" || row.s !== "blocked") throw new DomainError("Só a venda recusada pelo StarChef pode ser refeita.");
    const p = JSON.parse(row.payload) as SalePayload;
    const changes: string[] = [];
    const items = p.items.map((i) => {
      if (i.cancelled || i.command || !i.productId) return i;
      const now = getProduct(h, i.productId);
      if (!now) throw new DomainError(`${i.description} não está mais no cadastro: não dá para refazer. Reative o produto no StarChef ou cancele a venda.`);
      if (now.unit === "KG" && i.unit === "UN") throw new DomainError(`${i.description} agora é vendido por peso: não dá para saber o peso desta venda. Cancele a venda e refaça no PDV.`);
      const unitCents = configure(now, i.options ?? NO_OPTIONS).unitCents;
      // Era por peso e virou unidade: as unidades mais próximas, ao menos uma.
      const qtyMilli = now.unit === "UN" && i.unit === "KG" ? Math.max(1000, Math.round(i.qtyMilli / 1000) * 1000) : i.qtyMilli;
      if (now.unit !== i.unit) changes.push(i.unit === "KG" ? `${i.description}: ${formatQty(i.qtyMilli, "KG")} kg → ${qtyMilli / 1000} un` : `${i.description}: ${i.qtyMilli / 1000} un → ${formatQty(qtyMilli, "KG")} kg`);
      if (unitCents !== i.unitCents) changes.push(`${i.description}: R$ ${brl(i.unitCents)} → R$ ${brl(unitCents)}`);
      return { ...i, unit: now.unit, qtyMilli, unitCents, discountCents: Math.min(i.discountCents, lineTotal(unitCents, qtyMilli)) };
    });
    const gross = (list: typeof items) => list.filter((i) => !i.cancelled).reduce((sum, i) => sum + lineTotal(i.unitCents, i.qtyMilli) - i.discountCents + i.surchargeCents, 0);
    const diff = gross(items) - gross(p.items);
    if (!changes.length && diff === 0) throw new DomainError("O cadastro de agora é igual ao da venda: use Reenviar (ou corrija o motivo no StarChef).");
    const totals = { ...p.totals, ...(diff > 0 ? { discounts: p.totals.discounts + diff } : { surcharges: p.totals.surcharges - diff }) };
    if (diff) changes.push(diff > 0 ? `desconto de R$ ${brl(diff)} para manter o valor cobrado` : `acréscimo de R$ ${brl(-diff)} para manter o valor cobrado`);
    const text = `Refeita com o cadastro de agora: ${changes.join("; ")}.`.slice(0, 300);
    h.raw.transaction(() => {
      h.raw.prepare("UPDATE sync_outbox SET payload=?, status='pending', failure_reason=NULL, next_attempt_at=NULL, priority=(SELECT coalesce(max(priority),0)+1 FROM sync_outbox WHERE status<>'sent') WHERE id=?")
        .run(JSON.stringify({ ...p, items, totals }), id);
      audit(h.db as unknown as Q, "sync.redo", "sync_outbox", id, text.slice(0, 200), operatorId);
    })();
    return text;
  }

  /**
   * "Reenviar tudo": recusadas, sem conexão e esperando voltam à fila, na ordem em que aconteceram (a mais antiga
   * primeiro: tira o "Enviar agora" de todas). Devolve quantas. A de outro operador vai quando ele entrar.
   */
  retryAll(h: Handle, operatorId: string | null): number {
    // Refaz sozinho o que reenviar como está só repetiria a recusa: a venda de turno que nunca existiu lá vai no caixa
    // aberto. A de turno já fechado vai nele mesmo (a venda assinada entra no turno dela); recusada lá, vai no aberto.
    // (Voucher sem forma lá vai como "Outros", e o total que mudou é aceito pela venda assinada: basta reenviar.)
    for (const r of h.raw.prepare("SELECT id FROM sync_outbox WHERE event_type='sale.completed' AND status='blocked' ORDER BY seq").all() as { id: string }[]) moveIfStale(h, r.id, operatorId);
    const n = h.raw.prepare(`UPDATE sync_outbox SET status='pending', failure_reason=NULL, next_attempt_at=NULL, priority=0
      WHERE event_type IN (${IN}) AND status IN ('blocked','failed','pending')`).run().changes;
    if (n) audit(h.db as unknown as Q, "sync.retry_all", "sync_outbox", "", `${n} operação(ões)`, operatorId);
    return n;
  }

  retry(h: Handle, id: string, operatorId: string | null) {
    if (moveIfStale(h, id, operatorId)) return;
    const r = h.raw.prepare("UPDATE sync_outbox SET status='pending', failure_reason=NULL, next_attempt_at=NULL WHERE id=? AND status IN ('blocked','failed','pending')").run(id);
    if (r.changes === 0) throw new DomainError("Esta operação não está pendente.");
    audit(h.db as unknown as Q, "sync.retry", "sync_outbox", id, "", operatorId);
  }
}
