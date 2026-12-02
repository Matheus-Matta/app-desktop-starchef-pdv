/** F2 — pedidos da loja e vendas deste terminal, numa lista só: consultar, imprimir, abrir na venda e cancelar (com autorização). */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { OrderDetail, OrderSummary, SaleSummary } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { Button, Dialog, Empty, Input, selecting, Table, Tag } from "../ui";
import { CancelOrderDialog } from "./CancelOrder.tsx";
import { NOTE, PAY, TYPE } from "./orderLabels.ts";
import { printNote } from "./printNote.ts";
import OrderView from "./OrderView.tsx";


const fold = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const localDay = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
/** `sale`: feita neste terminal (o pedido no StarChef tem o mesmo id). `local`: ainda não veio na lista do StarChef. */
type Row = OrderSummary & { sale?: SaleSummary; local?: boolean };

export function OrdersDialog({ open, needPassword = true, onDone, onEdit, onClose }: { open: boolean; needPassword?: boolean; onDone: (message: string) => void; onEdit: (order: OrderDetail, sale: SaleSummary | undefined) => void; onClose: () => void }) {
  const [sales, setSales] = useState<SaleSummary[]>([]);
  const [target, setTarget] = useState<SaleSummary | null>(null);
  const [list, setList] = useState<OrderSummary[]>([]);
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [text, setText] = useState("");
  const [day, setDay] = useState("");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false); // consultando a lista
  const seq = useRef(0);
  const load = useCallback(async () => {
    const n = ++seq.current;
    setBusy(true);
    void window.starchef.sales.recent().then((r) => { if (r.ok) setSales(r.data); }, () => undefined);
    const r = await window.starchef.orders.list({ text, day, pending }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (n !== seq.current) return; // resposta de uma busca antiga
    setBusy(false);
    setError(r.ok ? null : r.error);
    setList(r.ok ? r.data.items : []);
    setSavedAt(r.ok ? r.data.savedAt : null);
  }, [text, day, pending]);
  useEffect(() => { if (open) { setDetail(null); setText(""); setDay(""); setPending(false); setError(null); setTarget(null); } }, [open]);
  // Abre já com a cópia deste terminal; a resposta do StarChef entra por cima.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setList([]);
    setSavedAt(null);
    const n = seq.current;
    void window.starchef.orders.list({ saved: true }).then((r) => { if (alive && r.ok && seq.current <= n + 1) setList((now) => (now.length ? now : r.data.items)); }, () => undefined);
    return () => { alive = false; };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => void load(), 300);
    return () => clearTimeout(t);
  }, [open, load]);
  // Pedido novo ou mudado no StarChef (outro PDV, garçom): a lista relê na hora.
  useEffect(() => (open ? window.starchef.orders.onChange(() => void load()) : undefined), [open, load]);
  const rows = useMemo<Row[]>(() => {
    const mine = new Map(sales.map((s) => [s.id, s])), known = new Set(list.map((o) => o.id));
    const extra: Row[] = pending ? [] : sales.filter((s) => !known.has(s.id) && (!day || localDay(s.at) === day) && (!text.trim() || fold(`venda ${s.number}`).includes(fold(text.trim()))))
      .map((s) => ({ id: s.id, number: `Venda ${s.number}`, type: "counter", status: "", payment: s.cancelled ? "cancelled" : "paid", totalCents: s.totalCents, customer: "", command: "", table: "", at: s.at, note: "", sale: s, local: true }));
    return [...list.map((o) => ({ ...o, sale: mine.get(o.id) })), ...extra].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 100);
  }, [list, sales, text, day, pending]);
  const mine = detail ? sales.find((s) => s.id === detail.id) : undefined;
  const print = async (what: "receipt" | "note", id: string) => {
    const r = await window.starchef.printer[what](id).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setError(r.ok ? null : r.error);
    if (r.ok) onDone(what === "note" ? "NFC-e enviada à impressora." : "Recibo enviado à impressora.");
  };
  const actions = (s: SaleSummary | undefined) => s && (
    <>
      <Button size="sm" variant="ghost" icon="pi pi-print" disabled={s.cancelled} onClick={() => void print("receipt", s.id)}>Recibo</Button>
      {!s.cancelled && s.cashOpen && <Button size="sm" variant="ghost" onClick={() => { setTarget(s); setError(null); }}>Cancelar</Button>}
    </>
  );
  const show = async (o: Row) => {
    const gone = () => ({ ok: false as const, error: "Processo principal sem resposta." });
    let r = await (o.local ? window.starchef.sales.detail(o.id) : window.starchef.orders.get(o.id)).catch(gone);
    if (!r.ok && o.sale && !o.local) r = await window.starchef.sales.detail(o.id).catch(gone);
    if (r.ok) setDetail(r.data); else setError(r.error);
  };
  const back = useCallback(() => { setDetail(null); setError(null); }, []);
  const cancelled = (m: string) => { onDone(m); setDetail(null); void load(); };
  const cancelDialog = <CancelOrderDialog sale={target} needPassword={needPassword} onDone={cancelled} onClose={() => setTarget(null)} />;
  if (open && detail) return (
    <>
      <OrderView order={detail} sale={mine} error={error} onReceipt={() => mine && void print("receipt", mine.id)} onNote={async () => { if (!mine) return; const r = await printNote(mine); setError(r.ok ? null : r.error); if (r.ok) onDone(r.data); }}
        onEdit={() => onEdit(detail, mine)} onCancel={() => { if (mine) { setTarget(mine); setError(null); } }} onBack={back} />
      {cancelDialog}
    </>
  );
  return (
    <Dialog open={open} title="Pedidos" onClose={onClose} width={640}
      page={{ full: true, hint: "Os últimos 100 da loja, com as vendas deste terminal. Clique para ver; arraste para copiar o texto." }}>
      {cancelDialog}
      {(
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line-subtle p-2.5 text-[13px]">
            <div className="relative max-w-[360px] min-w-[220px] flex-1">
              <i className="pi pi-search absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
              <Input autoFocus data-search aria-label="Buscar pedido" className="pl-9" placeholder="Número, cliente, mesa ou comanda" value={text} autoComplete="off" onChange={(e) => setText(e.target.value)} />
            </div>
            <Input type="date" aria-label="Dia" className="!w-40" value={day} onChange={(e) => setDay(e.target.value)} />
            <label className="flex items-center gap-1.5 whitespace-nowrap"><input type="checkbox" aria-label="Só a receber" checked={pending} onChange={(e) => setPending(e.target.checked)} /> Só a receber</label>
            <span className="num ml-auto text-[12.5px] text-muted">{rows.length} {rows.length === 1 ? "pedido" : "pedidos"}</span>
            <button type="button" data-action="refresh" aria-label="Atualizar" title="Atualizar (Ctrl + R)" disabled={busy} onClick={() => void load()} className="grid size-9 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className={busy ? "pi pi-spin pi-spinner" : "pi pi-refresh"} /></button>
          </div>
          {savedAt && <p className="shrink-0 px-3 py-2 text-[12.5px] font-semibold text-warning-text"><i className="pi pi-wifi mr-1.5" />Sem conexão: pedidos guardados às {new Date(savedAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}.</p>}
          {error && <p role="alert" className="shrink-0 px-3 py-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}
          {rows.length === 0 ? <Empty icon={error ? "pi pi-wifi" : "pi pi-inbox"} title={busy ? "Consultando…" : error ? "Pedidos indisponíveis" : "Nenhum pedido aqui"} /> : (
            <div className="min-h-0 flex-1 overflow-auto">
              <Table min={680} cols={[["Nº"], ["Aberto em"], ["Tipo"], ["Cliente"], ["Situação"], ["Total", "text-right"], ["Ações", "w-48 text-right"]]}>
                  {rows.map((o) => (
                    <tr key={o.id} data-order={o.number} data-sale={o.sale ? (o.sale.cancelled ? "cancelled" : "completed") : undefined} tabIndex={0} onClick={() => { if (!selecting()) void show(o); }} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) { e.preventDefault(); void show(o); } }}
                      className="cursor-pointer hover:bg-hover focus:bg-hover focus:outline-0">
                      <td className="num font-bold whitespace-nowrap text-strong">{o.number}</td>
                      <td className="num whitespace-nowrap">{o.at ? new Date(o.at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : ""}</td>
                      <td>{TYPE[o.type] ?? o.type}</td>
                      <td>{[o.table && `mesa ${o.table}`, o.command && `comanda ${o.command}`, o.customer].filter(Boolean).join(" · ") || "—"}</td>
                      <td><span className="flex flex-wrap gap-1">
                        {o.sale?.cancelled ? <Tag tone="danger">Cancelada</Tag> : <Tag tone={PAY[o.payment]?.[1] ?? "neutral"}>{PAY[o.payment]?.[0] ?? o.payment}</Tag>}
                        {o.sale?.note && <Tag tone="neutral">{NOTE[o.sale.note] ?? o.sale.note}</Tag>}
                        {o.sale && !o.sale.sent && <Tag tone="warning">Não enviada</Tag>}
                      </span></td>
                      <td className="num text-right font-semibold whitespace-nowrap text-strong">{brl(o.totalCents)}</td>
                      <td className="!py-1 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>{actions(o.sale)}</td>
                    </tr>
                  ))}
              </Table>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
