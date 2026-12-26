/**
 * Impressão de cozinha. Dois caminhos, ligados por terminal:
 * - vendas daqui: o cupom nasce na MESMA transação da venda e sai mesmo sem rede; o StarChef recebe a rodada já impressa;
 * - fila do StarChef (comandas, garçom): este terminal reserva cada cupom antes de imprimir, então dois PDVs não repetem.
 * Cupom que não saiu é tentado de novo por 12 h; interrompido no meio sai marcado como REIMPRESSÃO.
 */
import { randomUUID } from "node:crypto";

import type { KitchenJob, KitchenSettings, Reference } from "../../shared/ipc.ts";
import { formatQty } from "../../shared/money.ts";
import { parsePrinterSettings, type PrinterSettings } from "../../shared/printer.ts";
import { kitchenPending, type Sale } from "../../shared/sale.ts";
import { type ApiClient, ApiError, OfflineError, SessionExpired } from "../backend/api.ts";
import { loadReference } from "../backend/reference.ts";
import type { Handle } from "../database/index.ts";
import { DomainError, nowIso } from "./common.ts";

const W = 32, MAX_AGE = 12 * 3_600_000, CLAIM_MS = 4 * 60_000;
const TYPES = "kitchen_ticket,bar_ticket,kitchen_cancellation";
type Job = { id: string; remote: number; printer: string; printer_name: string; content: string; status: string; attempts: number; claimed_at: string | null; next_attempt_at: string | null; created_at: string };

/** O que fica por terminal: imprimir aqui também a fila do StarChef (garçom, outros PDVs). As vendas e comandas daqui saem sempre. */
export function kitchenSettings(h: Handle): KitchenSettings {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key='kitchen'").get() as { v: string } | undefined;
  const v = r ? (JSON.parse(r.v) as Partial<KitchenSettings>) : {};
  return { agent: v.agent === true };
}
export function saveKitchen(h: Handle, raw: unknown) {
  const v = (raw ?? {}) as Partial<KitchenSettings>;
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('kitchen',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify({ agent: v.agent === true }), nowIso());
}

type SectorItem = { productId: string; qtyMilli: number; unit: "UN" | "KG"; description: string; note: string };
const line = (i: SectorItem) => ({ qty: formatQty(i.qtyMilli, i.unit), description: i.description, note: i.note });

/**
 * Impressora do cadastro que ESTE terminal alcança. Windows/USB só se a fila existir aqui. `auto`: só a com "Imprimir
 * automaticamente" (a fila do StarChef, como no pdv_desktop); o cupom de setor daqui vai a todas as do setor.
 */
export function reachable(p: Reference["printers"][number], queues: string[], auto = true): PrinterSettings | null {
  if (auto && !p.autoPrint) return null;
  if (p.connection !== "network" && !(p.connection === "windows" && queues.includes(p.endpoint))) return null;
  try {
    return parsePrinterSettings({ connection: p.connection, target: p.connection === "network" ? p.host : p.endpoint, port: p.port, autoReceipt: false, autoDanfe: false });
  } catch { return null; }
}

const two = (n: number) => String(n).padStart(2, "0");
/** dd/mm/aaaa hh:mm:ss, como o StarChef imprime. */
const stamp = (iso: string) => { const d = new Date(iso); return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };

export function kitchenTicket(o: { sector: string; title: string; at: string; kind: string; customer: string; operator: string; items: { qty: string; description: string; note: string }[]; ref: string; header?: string }): string {
  const line = "-".repeat(W), center = (s: string) => " ".repeat(Math.max(0, Math.floor((W - s.length) / 2))) + s;
  const wrap = (s: string, indent = "") => { const out: string[] = []; for (let rest = s; rest; rest = rest.slice(W - indent.length)) out.push(indent + rest.slice(0, W - indent.length)); return out; };
  const L = [center(o.header ?? "NOVO PEDIDO"), center(o.sector.toUpperCase().slice(0, W)), line, o.title.slice(0, W), stamp(o.at), line, o.kind];
  if (o.customer) L.push(...wrap(`CLIENTE: ${o.customer}`));
  if (o.operator) L.push(...wrap(`ATENDENTE: ${o.operator}`));
  L.push(line);
  for (const i of o.items) {
    L.push(...wrap(`${i.qty}x ${i.description}`));
    if (i.note) L.push(...wrap(`OBS: ${i.note}`, "  "));
    L.push(line);
  }
  // Como no StarChef (`_kitchen_ticket_text`): o total de itens antes da referência da rodada.
  const total = o.items.reduce((s, i) => s + (Number(i.qty.replace(",", ".")) || 0), 0);
  const right = String(Number(total.toFixed(3)));
  L.push(`TOTAL DE ITENS${" ".repeat(Math.max(1, W - 14 - right.length))}${right}`);
  return [...L, ...wrap(`REF: ${o.ref}`), ""].join("\n");
}

type Deps = { send: (p: PrinterSettings, text: string) => Promise<void>; queues: () => string[]; operator: () => string; onError: (m: string) => void; now?: () => number };

export class KitchenService {
  private running = false;
  private readonly d: Deps;
  constructor(d: Deps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }

  /**
   * Cupons por setor: cada item vai para TODAS as impressoras ativas do setor do produto (como o StarChef faz em
   * `register_kitchen_batch_print_jobs`), com o cadastro baixado da nuvem no login: funciona sem internet. Impressora que
   * este terminal não alcança (Windows de outro PC, serial) fica registrada na lista da cozinha, sem segurar as outras.
   * Devolve quantos cupons entraram na fila daqui.
   */
  private route(h: Handle, items: SectorItem[], ticket: (sector: string, items: SectorItem[]) => string): number {
    const printers = loadReference(h).printers, queues = this.d.queues(), product = h.raw.prepare("SELECT sector_id s, sector_name n FROM products WHERE id=?");
    const groups = new Map<string, { name: string; items: SectorItem[] }>();
    for (const i of items) {
      const p = product.get(i.productId) as { s: string | null; n: string } | undefined;
      if (!p?.s) continue; // produto sem setor: não vai à cozinha
      const g = groups.get(p.s) ?? { name: p.n, items: [] };
      g.items.push(i);
      groups.set(p.s, g);
    }
    let queued = 0;
    for (const [sector, g] of groups) {
      for (const p of printers.filter((x) => x.sectorId === sector)) {
        const text = ticket(g.name, g.items), target = reachable(p, queues, false);
        if (target) { this.add(h, randomUUID(), false, target, p.name, text); queued++; }
        else this.missed(h, p.name, text);
      }
    }
    return queued;
  }

  /**
   * Manda aos setores o que falta da venda (`kitchenPending`): o novo como NOVO PEDIDO e o que saiu depois de enviado como
   * CANCELAMENTO. O item da comanda já foi (ou vai) pela rodada dela. Devolve quantos cupons entraram na fila daqui.
   */
  private dispatch(h: Handle, sale: Sale, title: string, at: string, ref: string, only?: "remove"): number {
    const { add, remove } = kitchenPending(sale);
    if (only === "remove") add.length = 0;
    const kind = sale.table ? "MESA" : sale.service?.kind === "delivery" ? "DELIVERY" : sale.service?.kind === "takeaway" ? "RETIRADA" : "BALCAO";
    const customer = sale.table ? (sale.table.guests ? `${sale.table.guests} ${sale.table.guests === 1 ? "pessoa" : "pessoas"}` : "") : sale.service ? [sale.service.customerName, sale.service.addressText].filter(Boolean).join(" - ") : "";
    const items = (l: typeof add) => l.map(({ item: i, qtyMilli }) => ({ productId: i.productId!, qtyMilli, unit: i.unit, description: i.description, note: i.options?.note ?? "" }));
    const send = (l: typeof add, header: string) => this.route(h, items(l), (sector, list) => kitchenTicket({ header, sector, title, at, kind, customer, operator: this.d.operator(), items: list.map(line), ref }));
    return send(add, "NOVO PEDIDO") + send(remove, "CANCELAMENTO");
  }

  /** Dentro da transação da venda. Nunca a derruba. Nada impresso aqui (sem impressora no setor): quem decide é o servidor. */
  onSale(h: Handle, sale: Sale) {
    try {
      // Ponto de salvamento: erro ao montar os cupons desfaz só eles (sem lote, o StarChef imprime como sempre), nunca a venda.
      h.raw.transaction(() => {
        const row = h.raw.prepare("SELECT number, completed_at FROM sales WHERE id=?").get(sale.id) as { number: number; completed_at: string };
        const batch = randomUUID();
        const queued = this.dispatch(h, sale, `VENDA ${row.number}`, row.completed_at, batch);
        const before = Object.values(sale.kitchen ?? {}).some((q) => q > 0); // já saiu antes, pelo "Enviar para os setores"
        h.raw.prepare("INSERT INTO kitchen_batches (sale_id,batch_id,printed_here) VALUES (?,?,?)").run(sale.id, batch, queued > 0 || before ? 1 : 0);
      })();
    } catch (e) {
      console.error("[cozinha] cupons da venda", e instanceof Error ? e.message : "erro");
      return;
    }
    this.nudge(h);
  }

  /** "Enviar para os setores" antes do pagamento. A venda ainda não tem número: o cupom leva a hora e o atendimento. */
  sendSale(h: Handle, sale: Sale): number {
    const at = new Date(this.now()).toISOString();
    const queued = this.dispatch(h, sale, "PEDIDO EM ABERTO", at, sale.id);
    this.nudge(h);
    return queued;
  }

  /** Pedido de mesa: a rodada (ou só o cancelamento de um item já enviado). Com ou sem rede. Devolve quantos cupons saíram daqui. */
  sendTable(h: Handle, sale: Sale, label: string, only?: "remove"): number {
    const queued = this.dispatch(h, sale, label, new Date(this.now()).toISOString(), sale.id, only);
    this.nudge(h);
    return queued;
  }

  /** Rodada da comanda mandada à cozinha (com ou sem rede). true = saiu aqui: o StarChef não imprime de novo. */
  printCommand(h: Handle, o: { label: string; serial: string; online?: boolean; header?: string; items: SectorItem[] }): boolean {
    const at = new Date(this.now()).toISOString();
    const queued = this.route(h, o.items, (sector, list) => kitchenTicket({ ...(o.header ? { header: o.header } : {}), sector, title: `COMANDA ${o.label}`, at, kind: o.online ? "COMANDA" : "SEM CONEXAO", customer: "", operator: this.d.operator(), ref: o.serial, items: list.map(line) }));
    this.nudge(h);
    return queued > 0;
  }

  /** Cupom que não saiu porque a impressora não é alcançável daqui: aparece na lista, com o motivo, e pode ser reimpresso. */
  private missed(h: Handle, name: string, text: string) {
    const at = new Date(this.now()).toISOString();
    h.raw.prepare("INSERT INTO kitchen_jobs (id,remote,printer,printer_name,content,status,attempts,message,claimed_at,created_at) VALUES (?,0,'{}',?,?,'failed',0,?,NULL,?)")
      .run(randomUUID(), name, text, "Impressora fora do alcance deste terminal (cadastre a rede ou a fila do Windows dela aqui).", at);
  }

  private add(h: Handle, id: string, remote: boolean, p: PrinterSettings, name: string, text: string) {
    h.raw.prepare("INSERT OR IGNORE INTO kitchen_jobs (id,remote,printer,printer_name,content,status,attempts,message,claimed_at,created_at) VALUES (?,?,?,?,?,'pending',0,'',?,?)")
      .run(id, remote ? 1 : 0, JSON.stringify(p), name, text, remote ? new Date(this.now()).toISOString() : null, new Date(this.now()).toISOString());
  }

  /** Ao abrir a loja: cupom que estava saindo na queda sai de novo, marcado. */
  recover(h: Handle) {
    h.raw.prepare("UPDATE kitchen_jobs SET status='pending', content=CASE WHEN content LIKE '** REIMPRESSAO **%' THEN content ELSE '** REIMPRESSAO **' || char(10) || content END WHERE status='printing'").run();
  }

  async run(h: Handle, api: ApiClient, restaurantId: string): Promise<void> {
    this.last = { api, restaurantId };
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      do {
        this.again = false;
        if (kitchenSettings(h).agent) await this.pull(h, api, restaurantId).catch(ignoreNetwork);
        await this.drain(h, api);
      } while (this.again && h.raw.open);
    } finally {
      this.running = false;
    }
  }
  private last: { api: ApiClient; restaurantId: string } | null = null;
  private again = false;
  /** Cupom novo na fila: imprime já, sem esperar a próxima volta (10 s). Fora de transação, para ler o que foi gravado. */
  private nudge(h: Handle) {
    const l = this.last;
    if (l) setTimeout(() => { if (h.raw.open) void this.run(h, l.api, l.restaurantId).catch(() => undefined); }, 0);
  }

  private async pull(h: Handle, api: ApiClient, restaurantId: string) {
    const queues = this.d.queues();
    const mine = new Map(loadReference(h).printers.flatMap((p) => { const s = reachable(p, queues); return s ? [[p.id, { s, name: p.name }] as const] : []; }));
    if (mine.size === 0) return;
    const q = new URLSearchParams({ restaurant: restaurantId, printer__in: [...mine.keys()].join(","), status__in: "scheduled,pending,rendered", job_type__in: TYPES, page_size: "100", ordering: "-created_at" });
    const d = (await api.request("GET", `/print-jobs/?${q}`)) as { results?: Record<string, unknown>[] };
    for (const j of [...(d.results ?? [])].reverse()) {
      if (!h.raw.open) return;
      const payload = (j.payload ?? {}) as Record<string, unknown>, text = typeof payload.text_content === "string" ? payload.text_content : "";
      const target = mine.get(String(j.printer)), id = String(j.id);
      if (!target || !text || payload.manual_only === true || j.status === "scheduled" || this.now() - Date.parse(String(j.created_at)) > MAX_AGE) continue;
      if (h.raw.prepare("SELECT 1 FROM kitchen_jobs WHERE id=?").get(id)) continue;
      try {
        await api.request("POST", `/print-jobs/${id}/claim/`, {});
      } catch (e) {
        if (e instanceof ApiError) continue; // 409: outro terminal levou
        throw e;
      }
      if (h.raw.open) this.add(h, id, true, target.s, target.name, text);
    }
  }

  private async drain(h: Handle, api: ApiClient) {
    // Impressora com algum cupom na vez: entram TODOS os dela, do mais antigo. Antes, depois de uma queda da impressora a
    // rodada nova saía na frente da que ainda esperava a próxima tentativa (até 5 min): cancelamento antes do pedido.
    const due = h.raw.prepare(`SELECT * FROM kitchen_jobs WHERE status='pending' AND printer IN (SELECT printer FROM kitchen_jobs WHERE status='pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
      ORDER BY created_at, rowid`).all(new Date(this.now()).toISOString()) as Job[];
    const stuck = new Set<string>(); // impressora fora do ar não segura as outras nem inverte a ordem dela
    let cut = false; // sem rede: uma espera só, e não uma por cupom do StarChef, antes dos cupons daqui
    for (const j of due) {
      if (!h.raw.open) return;
      const set = (status: string, message = "", waitMs = 0) => { if (h.raw.open) h.raw.prepare("UPDATE kitchen_jobs SET status=?, message=?, attempts=attempts+?, next_attempt_at=? WHERE id=?").run(status, message.slice(0, 200), status === "pending" ? 1 : 0, waitMs ? new Date(this.now() + waitMs).toISOString() : null, j.id); };
      if (stuck.has(j.printer)) continue;
      if (this.now() - Date.parse(j.created_at) > MAX_AGE) { set("failed", "Venceu sem imprimir (12 h)."); continue; }
      if (j.remote && this.now() - Date.parse(j.claimed_at ?? j.created_at) > CLAIM_MS) {
        if (j.next_attempt_at && Date.parse(j.next_attempt_at) > this.now()) continue; // entrou só pela ordem: a vez dele ainda não chegou
        if (cut) { set("pending", "Aguardando conexão.", 20_000); continue; }
        try { // a reserva vence em 5 min: sem renovar, outro terminal pode ter impresso
          await api.request("POST", `/print-jobs/${j.id}/claim/`, {});
          h.raw.prepare("UPDATE kitchen_jobs SET claimed_at=? WHERE id=?").run(new Date(this.now()).toISOString(), j.id);
        } catch (e) {
          if (e instanceof ApiError) set("failed", "Outro terminal imprimiu.");
          else { cut = true; set("pending", "Aguardando conexão.", 20_000); }
          continue;
        }
      }
      set("printing");
      try {
        await this.d.send(JSON.parse(j.printer) as PrinterSettings, j.content);
        set(j.remote ? "printed" : "done");
      } catch (e) {
        const m = e instanceof Error ? e.message : "Falha na impressora.";
        stuck.add(j.printer);
        const wait = Math.min(15_000 * 2 ** Math.min(j.attempts, 5), 5 * 60_000);
        set("pending", m, wait);
        // os outros cupons dela esperam junto: a próxima tentativa é da impressora, não de cada cupom
        if (h.raw.open) h.raw.prepare("UPDATE kitchen_jobs SET next_attempt_at=? WHERE status='pending' AND printer=? AND id<>?").run(new Date(this.now() + wait).toISOString(), j.printer, j.id);
        if (j.attempts === 0) this.d.onError(`Cozinha (${j.printer_name}): ${m}`);
      }
    }
    for (const j of h.raw.prepare("SELECT id FROM kitchen_jobs WHERE status='printed'").all() as { id: string }[]) {
      try {
        await api.request("POST", `/print-jobs/${j.id}/mark-printed/`, {});
        if (!h.raw.open) return;
      } catch (e) {
        if (!(e instanceof ApiError)) return ignoreNetwork(e);
      }
      h.raw.prepare("UPDATE kitchen_jobs SET status='done' WHERE id=?").run(j.id);
    }
  }

  jobs(h: Handle): KitchenJob[] {
    return (h.raw.prepare("SELECT id, printer_name, content, status, message, created_at FROM kitchen_jobs ORDER BY (status='done') ASC, created_at DESC LIMIT 40").all() as Record<string, string>[])
      .map((r) => ({ id: r.id!, printer: r.printer_name!, title: titleOf(r.content!), status: r.status as KitchenJob["status"], message: r.message!, at: r.created_at! }));
  }

  /** Vai para a impressora como ela está no cadastro AGORA (a fora do alcance não tinha endereço guardado; a outra pode ter mudado de IP). */
  reprint(h: Handle, id: string) {
    const job = h.raw.prepare("SELECT printer, printer_name n FROM kitchen_jobs WHERE id=?").get(id) as { printer: string; n: string } | undefined;
    const queues = this.d.queues(), now = job ? loadReference(h).printers.filter((p) => p.name === job.n).flatMap((p) => { const s = reachable(p, queues, false); return s ? [JSON.stringify(s)] : []; }) : [];
    const printer = job && now.length && !now.includes(job.printer) ? now[0]! : job?.printer ?? "{}";
    if (job && printer === "{}") throw new DomainError(`${job.n} continua fora do alcance deste terminal: cadastre o IP dela no StarChef ou instale-a neste computador.`);
    const r = h.raw.prepare("UPDATE kitchen_jobs SET printer=?, status='pending', remote=0, attempts=0, next_attempt_at=NULL, created_at=?, content=CASE WHEN content LIKE '** REIMPRESSAO **%' THEN content ELSE '** REIMPRESSAO **' || char(10) || content END WHERE id=? AND status IN ('done','failed')").run(printer, new Date(this.now()).toISOString(), id);
    if (r.changes === 0) throw new DomainError("Este cupom ainda está na fila.");
    this.nudge(h);
  }
}

/** A linha do cupom que diz de quem ele é. Primeiro a que COMEÇA por isso: um produto pode ter "comanda" no nome. */
function titleOf(content: string): string {
  const lines = content.split("\n").map((l) => l.trim());
  return lines.find((l) => /^(VENDA |PEDIDO #|PEDIDO EM ABERTO|COMANDA |MESA )/.test(l)) ?? lines.find((l) => /VENDA|PEDIDO #|COMANDA/.test(l)) ?? "Cupom";
}

function ignoreNetwork(e: unknown) {
  if (!(e instanceof OfflineError || e instanceof SessionExpired || e instanceof ApiError)) throw e;
}
