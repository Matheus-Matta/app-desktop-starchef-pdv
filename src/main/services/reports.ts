/** Relatório deste terminal, do banco local: funciona offline. Valores contam só venda concluída; cancelada é linha à parte. */
import type { Report } from "../../shared/ipc.ts";
import type { Handle } from "../database/index.ts";
import { cashNetOfChange, DomainError } from "./common.ts";

export function report(h: Handle, raw: { from?: unknown; to?: unknown }): Report {
  const day = (v: unknown) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v ?? ""));
    const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
    if (!d || d.getDate() !== Number(m![3]) || d.getMonth() !== Number(m![2]) - 1) throw new DomainError("Data inválida.");
    return d;
  };
  const from = day(raw.from), end = day(raw.to);
  end.setDate(end.getDate() + 1); // dia LOCAL inteiro
  if (end <= from) throw new DomainError("Período inválido.");
  const range = [from.toISOString(), end.toISOString()];
  const one = (sql: string) => h.raw.prepare(sql).get(...range) as Record<string, number>;
  const s = one("SELECT count(*) n, coalesce(sum(total_cents),0) total, coalesce(sum(discount_cents),0) disc, coalesce(sum(surcharge_cents),0) sur FROM sales WHERE status='completed' AND completed_at >= ? AND completed_at < ?");
  const c = one("SELECT count(*) n, coalesce(sum(total_cents),0) total FROM sales WHERE status='cancelled' AND completed_at >= ? AND completed_at < ?");
  // Troco sai do dinheiro (da gaveta, também o de quem pagou a mais no cartão): a soma das formas fecha com o total vendido.
  const methods = cashNetOfChange(h.raw.prepare(`SELECT p.method, count(DISTINCT p.sale_id) n, sum(p.amount_cents) total
    FROM payments p JOIN sales s ON s.id = p.sale_id WHERE s.status='completed' AND s.completed_at >= ? AND s.completed_at < ? GROUP BY p.method`).all(...range) as { method: string; n: number; total: number }[],
    one("SELECT coalesce(sum(change_cents),0) c FROM sales WHERE status='completed' AND completed_at >= ? AND completed_at < ?").c!).sort((a, b) => b.total - a.total);
  const products = h.raw.prepare(`SELECT i.code, i.description, i.unit, sum(i.qty_milli) qty, sum(i.total_cents) total FROM sale_items i JOIN sales s ON s.id = i.sale_id
    WHERE i.cancelled=0 AND s.status='completed' AND s.completed_at >= ? AND s.completed_at < ? GROUP BY i.product_id, i.code, i.description, i.unit ORDER BY total DESC LIMIT 50`).all(...range) as { code: string; description: string; unit: "UN" | "KG"; qty: number; total: number }[];
  const notes = h.raw.prepare("SELECT d.status, count(*) n FROM fiscal_documents d JOIN sales s ON s.id=d.sale_id WHERE s.completed_at >= ? AND s.completed_at < ? GROUP BY d.status").all(...range) as { status: string; n: number }[];
  return { sales: s.n!, totalCents: s.total!, discountCents: s.disc!, surchargeCents: s.sur!, averageCents: s.n ? Math.round(s.total! / s.n) : 0, cancelled: c.n!, cancelledCents: c.total!,
    methods: methods.map((m) => ({ method: m.method, count: m.n, totalCents: m.total })), products: products.map((p) => ({ code: p.code, description: p.description, unit: p.unit, qtyMilli: p.qty, totalCents: p.total })), notes: notes.map((n) => ({ status: n.status, count: n.n })) };
}
