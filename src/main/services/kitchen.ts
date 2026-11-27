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
import type { Sale } from "../../shared/sale.ts";
import { type ApiClient, ApiError, OfflineError, SessionExpired } from "../backend/api.ts";
import { loadReference } from "../backend/reference.ts";
import type { Handle } from "../database/index.ts";
import { DomainError, nowIso } from "./common.ts";

const W = 32, MAX_AGE = 12 * 3_600_000, CLAIM_MS = 4 * 60_000;
const TYPES = "kitchen_ticket,bar_ticket,kitchen_cancellation";
type Job = { id: string; remote: number; printer: string; printer_name: string; content: string; status: string; attempts: number; claimed_at: string | null; created_at: string };

export const KITCHEN_OFF: KitchenSettings = { sales: false, agent: false };
export function kitchenSettings(h: Handle): KitchenSettings {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key='kitchen'").get() as { v: string } | undefined;
  const v = r ? (JSON.parse(r.v) as Partial<KitchenSettings>) : {};
  return { sales: v.sales === true, agent: v.agent === true };
}
export function saveKitchen(h: Handle, raw: unknown) {
  const v = (raw ?? {}) as Partial<KitchenSettings>;
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('kitchen',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify({ sales: v.sales === true, agent: v.agent === true }), nowIso());
}

/** Impressora do cadastro que ESTE terminal alcança. Windows/USB só se a fila existir aqui. */
export function reachable(p: Reference["printers"][number], queues: string[]): PrinterSettings | null {
  if (!p.autoPrint) return null;
  if (p.connection !== "network" && !(p.connection === "windows" && queues.includes(p.endpoint))) return null;
  try {
    return parsePrinterSettings({ connection: p.connection, target: p.connection === "network" ? p.host : p.endpoint, port: p.port, autoReceipt: false, autoDanfe: false });
  } catch { return null; }
}

const two = (n: number) => String(n).padStart(2, "0");
/** dd/mm/aaaa hh:mm:ss, como o StarChef imprime. */
const stamp = (iso: string) => { const d = new Date(iso); return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };

export function kitchenTicket(o: { sector: string; title: string; at: string; kind: string; customer: string; operator: string; items: { qty: string; description: string; note: string }[]; ref: string }): string {
  const line = "-".repeat(W), center = (s: string) => " ".repeat(Math.max(0, Math.floor((W - s.length) / 2))) + s;
  const wrap = (s: string, indent = "") => { const out: string[] = []; for (let rest = s; rest; rest = rest.slice(W - indent.length)) out.push(indent + rest.slice(0, W - indent.length)); return out; };
  const L = [center("NOVO PEDIDO"), center(o.sector.toUpperCase().slice(0, W)), line, o.title.slice(0, W), stamp(o.at), line, o.kind];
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

  /** Dentro da transação da venda. Nunca a derruba: sem impressora alcançável, quem imprime é o servidor. */
  onSale(h: Handle, sale: Sale) {
    if (!kitchenSettings(h).sales) return;
    const row = h.raw.prepare("SELECT number, completed_at FROM sales WHERE id=?").get(sale.id) as { number: number; completed_at: string };
    const printers = loadReference(h).printers, queues = this.d.queues();
    const product = h.raw.prepare("SELECT sector_id s, sector_name n FROM products WHERE id=?");
    const bySector = new Map<string, { name: string; items: Sale["items"] }>();
    for (const i of sale.items) {
      if (i.cancelled || i.command) continue; // o item da comanda já foi (ou vai) pela rodada dela
      const p = product.get(i.productId) as { s: string | null; n: string } | undefined;
      if (!p?.s) continue;
      const g = bySector.get(p.s) ?? { name: p.n, items: [] };
      g.items.push(i);
      bySector.set(p.s, g);
    }
    const batch = randomUUID(), jobs: [PrinterSettings, string, string][] = [];
    // Tudo ou nada: com uma impressora fora do alcance, a rodada inteira fica para quem a alcança.
    let local = !sale.items.some((i) => i.command && !i.cancelled);
    for (const [sector, g] of bySector) {
      const mine = printers.filter((x) => x.sectorId === sector && x.autoPrint);
      if (mine.length === 0) local = false; // cadastro ainda não baixado, ou impressora sem automático: quem decide é o servidor
      for (const p of mine) {
        const target = reachable(p, queues);
        if (!target) { local = false; continue; }
        jobs.push([target, p.name, kitchenTicket({ sector: g.name, title: `VENDA ${row.number}`, at: row.completed_at, kind: sale.service?.kind === "delivery" ? "DELIVERY" : sale.service?.kind === "takeaway" ? "RETIRADA" : "BALCAO",
          customer: sale.service ? [sale.service.customerName, sale.service.addressText].filter(Boolean).join(" - ") : "", operator: this.d.operator(),
          items: g.items.map((i) => ({ qty: formatQty(i.qtyMilli, i.unit), description: i.description, note: i.options?.note ?? "" })), ref: batch })]);
      }
    }
    h.raw.prepare("INSERT INTO kitchen_batches (sale_id,batch_id,printed_here) VALUES (?,?,?)").run(sale.id, batch, local ? 1 : 0);
    if (local) for (const [p, name, text] of jobs) this.add(h, randomUUID(), false, p, name, text);
  }

  /** Rodada de comanda lançada sem rede. true = saiu (ou sairá) aqui, inteira. */
  printCommand(h: Handle, o: { label: string; serial: string; items: { productId: string; qtyMilli: number; unit: "UN" | "KG"; description: string; note: string }[] }): boolean {
    const printers = loadReference(h).printers, queues = this.d.queues(), product = h.raw.prepare("SELECT sector_id s, sector_name n FROM products WHERE id=?");
    const groups = new Map<string, { name: string; items: typeof o.items }>();
    for (const i of o.items) {
      const p = product.get(i.productId) as { s: string | null; n: string } | undefined;
      if (!p?.s) continue;
      const g = groups.get(p.s) ?? { name: p.n, items: [] };
      g.items.push(i);
      groups.set(p.s, g);
    }
    const jobs: [PrinterSettings, string, string][] = [];
    for (const [sector, g] of groups) {
      const mine = printers.filter((x) => x.sectorId === sector && x.autoPrint);
      if (mine.length === 0) return false;
      for (const p of mine) {
        const target = reachable(p, queues);
        if (!target) return false;
        jobs.push([target, p.name, kitchenTicket({ sector: g.name, title: `COMANDA ${o.label}`, at: new Date(this.now()).toISOString(), kind: "SEM CONEXAO", customer: "", operator: this.d.operator(), ref: o.serial,
          items: g.items.map((i) => ({ qty: formatQty(i.qtyMilli, i.unit), description: i.description, note: i.note })) })]);
      }
    }
    for (const [p, name, text] of jobs) this.add(h, randomUUID(), false, p, name, text);
    return true;
  }

  private add(h: Handle, id: string, remote: boolean, p: PrinterSettings, name: string, text: string) {
    h.raw.prepare("INSERT OR IGNORE INTO kitchen_jobs (id,remote,printer,printer_name,content,status,attempts,message,claimed_at,created_at) VALUES (?,?,?,?,?,'pending',0,'',?,?)")
      .run(id, remote ? 1 : 0, JSON.stringify(p), name, text, remote ? new Date(this.now()).toISOString() : null, new Date(this.now()).toISOString());
  }

  /** Ao abrir a loja: cupom que estava saindo na queda sai de novo, marcado. */
  recover(h: Handle) {
    h.raw.prepare("UPDATE kitchen_jobs SET status='pending', content='** REIMPRESSAO **' || char(10) || content WHERE status='printing'").run();
  }

  async run(h: Handle, api: ApiClient, restaurantId: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (kitchenSettings(h).agent) await this.pull(h, api, restaurantId).catch(ignoreNetwork);
      await this.drain(h, api);
    } finally {
      this.running = false;
    }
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
    const due = h.raw.prepare("SELECT * FROM kitchen_jobs WHERE status='pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at").all(new Date(this.now()).toISOString()) as Job[];
    const stuck = new Set<string>(); // impressora fora do ar não segura as outras nem inverte a ordem dela
    for (const j of due) {
      if (!h.raw.open) return;
      const set = (status: string, message = "", waitMs = 0) => { if (h.raw.open) h.raw.prepare("UPDATE kitchen_jobs SET status=?, message=?, attempts=attempts+?, next_attempt_at=? WHERE id=?").run(status, message.slice(0, 200), status === "pending" ? 1 : 0, waitMs ? new Date(this.now() + waitMs).toISOString() : null, j.id); };
      if (stuck.has(j.printer)) continue;
      if (this.now() - Date.parse(j.created_at) > MAX_AGE) { set("failed", "Venceu sem imprimir (12 h)."); continue; }
      if (j.remote && this.now() - Date.parse(j.claimed_at ?? j.created_at) > CLAIM_MS) {
        try { // a reserva vence em 5 min: sem renovar, outro terminal pode ter impresso
          await api.request("POST", `/print-jobs/${j.id}/claim/`, {});
          h.raw.prepare("UPDATE kitchen_jobs SET claimed_at=? WHERE id=?").run(new Date(this.now()).toISOString(), j.id);
        } catch (e) {
          if (e instanceof ApiError) set("failed", "Outro terminal imprimiu.");
          else set("pending", "Aguardando conexão.", 20_000);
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
        set("pending", m, Math.min(15_000 * 2 ** Math.min(j.attempts, 5), 5 * 60_000));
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
      .map((r) => ({ id: r.id!, printer: r.printer_name!, title: r.content!.split("\n").find((l) => /VENDA|PEDIDO #|COMANDA/.test(l))?.trim() ?? "Cupom", status: r.status as KitchenJob["status"], message: r.message!, at: r.created_at! }));
  }

  reprint(h: Handle, id: string) {
    const r = h.raw.prepare("UPDATE kitchen_jobs SET status='pending', remote=0, attempts=0, next_attempt_at=NULL, created_at=?, content='** REIMPRESSAO **' || char(10) || content WHERE id=? AND status IN ('done','failed')").run(new Date(this.now()).toISOString(), id);
    if (r.changes === 0) throw new DomainError("Este cupom ainda está na fila.");
  }
}

function ignoreNetwork(e: unknown) {
  if (!(e instanceof OfflineError || e instanceof SessionExpired || e instanceof ApiError)) throw e;
}
