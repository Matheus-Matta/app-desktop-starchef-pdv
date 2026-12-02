/** Pedido aberto, no desenho do STARRP: ações, números do pedido, itens, pagamentos, nota, cliente, valores e histórico. */
import { type ReactNode, useState } from "react";

import type { OrderDetail, SaleSummary } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { Button, cx, Kbd, Page, Table, Tag } from "../ui";
import { NOTE, PAY, TYPE } from "./orderLabels.ts";
import { noteTitle } from "./printNote.ts";

const PAID: Record<string, [string, string]> = { approved: ["Aprovado", "success"], paid: ["Aprovado", "success"], pending: ["Aguardando", "warning"], refunded: ["Estornado", "neutral"], cancelled: ["Cancelado", "neutral"] };
const when = (iso: string) => (iso ? new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");

export default function OrderView({ order: o, sale, error, onReceipt, onNote, onEdit, onCancel, onBack }: {
  order: OrderDetail; sale: SaleSummary | undefined; error: string | null; onReceipt: () => void; onNote: () => Promise<void> | void; onEdit: () => void; onCancel: () => void; onBack: () => void;
}) {
  const items = o.items.filter((i) => !i.cancelled), gone = o.items.filter((i) => i.cancelled);
  const pay = PAY[o.payment];
  const due = o.status === "cancelled" || o.payment === "refunded" || o.payment === "cancelled" ? 0 : Math.max(o.totalCents - o.paidCents, 0);
  const note = sale?.note ?? null;
  const [noting, setNoting] = useState(false);
  return (
    <Page onClose={onBack} label="Pedido" className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <header className="flex flex-wrap items-center gap-2.5">
        <button type="button" aria-label="Voltar para os pedidos (Esc)" title="Voltar para os pedidos (Esc)" onClick={onBack} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-arrow-left" /></button>
        <div className="min-w-0 flex-1">
          <h2 className="panel-title">{/^Venda/.test(o.number) ? o.number : `Pedido ${o.number}`}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Tag tone="brand">{TYPE[o.type] ?? o.type}</Tag>
            {o.status === "cancelled" && o.payment !== "cancelled" && <Tag tone="danger">Cancelado</Tag>}
            <Tag tone={pay?.[1] ?? "neutral"}>{pay?.[0] ?? o.payment}</Tag>
            {note && <Tag>{NOTE[note] ?? note}</Tag>}
            {sale && !sale.sent && <Tag tone="warning">Não enviada</Tag>}
            <span className="text-[12.5px] text-muted">aberto em {when(o.at)}</span>
          </div>
        </div>
      </header>

      <div role="toolbar" aria-label="Ações do pedido" className="flex flex-wrap items-center gap-2">
        <Button icon="pi pi-pencil" onClick={onEdit} title="Abre o pedido na tela de venda">Editar</Button>
        <Button variant="secondary" icon="pi pi-print" data-action="print-receipt" disabled={!sale || sale.cancelled} title={sale ? undefined : "Venda de outro terminal: imprima pelo StarChef"} onClick={onReceipt}>Recibo não fiscal <Kbd>{keyOf("print-receipt")}</Kbd></Button>
        <Button variant="secondary" icon="pi pi-receipt" loading={noting} disabled={!sale || sale.cancelled} title={noteTitle(sale)} onClick={() => { setNoting(true); void Promise.resolve(onNote()).finally(() => setNoting(false)); }}>Nota fiscal (NFC-e)</Button>
        {sale && !sale.cancelled && sale.cashOpen && <Button variant="ghost" icon="pi pi-times-circle" className="ml-auto text-danger-text" onClick={onCancel}>Cancelar venda</Button>}
      </div>
      {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}

      <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-4" data-copy>
        <Stat icon="pi pi-wallet" label="Total" value={brl(o.totalCents)} />
        <Stat icon="pi pi-check-circle" label="Pago" value={brl(o.paidCents)} danger={due > 0} />
        <Stat icon="pi pi-list" label="Itens" value={String(items.length)} />
        <Stat icon="pi pi-percentage" label="Descontos" value={brl(o.discountCents)} />
      </div>
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]" data-order-detail data-copy>
        <div className="flex min-w-0 flex-col gap-3">
          <Card title="Itens">
            <ul>
              {items.map((i, n) => (
                <li key={n} className="flex items-baseline gap-2.5 border-t border-line-subtle py-[7px] text-[13.5px] first:border-t-0">
                  <span className="num min-w-[46px] font-bold text-strong">{i.quantity}×</span>
                  <span className="min-w-0 flex-1 text-strong">{i.description}<small className="num block text-[12px] text-muted">{brl(i.unitCents)}{i.note && ` · ${i.note}`}</small></span>
                  <strong className="num text-strong">{brl(i.totalCents)}</strong>
                </li>
              ))}
              {gone.map((i, n) => <li key={`c${n}`} className="flex items-baseline gap-2.5 border-t border-line-subtle py-[7px] text-[13px] text-muted line-through"><span className="num min-w-[46px]">{i.quantity}×</span><span className="flex-1">{i.description}</span><span className="num">{brl(i.totalCents)}</span></li>)}
            </ul>
          </Card>
          <Card title={`Pagamentos · ${pay?.[0] ?? o.payment}`}>
            {o.payments.length === 0 ? <p className="text-muted">Nenhum pagamento.</p> : (
              <Table cols={[["Forma"], ["Valor", "text-right"], ["Troco", "text-right"], ["NSU"], ["Situação"]]} className="[&_td]:!px-2 [&_th]:!px-2">
                {o.payments.map((p, n) => (
                  <tr key={n}><td className="text-strong">{p.method}</td><td className="num text-right font-semibold text-strong">{brl(p.amountCents)}</td><td className="num text-right">{p.changeCents ? brl(p.changeCents) : "—"}</td><td>{p.reference || "—"}</td>
                    <td><Tag tone={PAID[p.status]?.[1] ?? "neutral"}>{PAID[p.status]?.[0] ?? p.status}</Tag></td></tr>
                ))}
              </Table>
            )}
          </Card>
          {(note || o.fiscalNumber || o.fiscalMessage) && (
            <Card title="Nota fiscal">
              <p className="flex flex-wrap items-center gap-2"><span className="font-semibold text-strong">NFC-e {o.fiscalNumber}</span>{note && <Tag>{NOTE[note] ?? note}</Tag>}</p>
              {o.fiscalMessage && <p className="text-[12px] text-muted">{o.fiscalMessage}</p>}
            </Card>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <Card title="Cliente">
            <p className="text-strong">{o.customer || "Consumidor"}</p>
            {o.document && <p className="text-muted">CPF/CNPJ {o.document}</p>}
            {(o.table || o.command) && <p className="text-muted">{[o.table && `Mesa ${o.table}`, o.command && `Comanda ${o.command}`].filter(Boolean).join(" · ")}</p>}
            {o.operator && <p className="mt-1 text-muted">Operador: {o.operator}</p>}
          </Card>
          <Card title="Valores">
            <dl className="flex flex-col gap-1">
              <Money label="Subtotal" value={o.subtotalCents} />
              {o.discountCents > 0 && <Money label="Desconto" value={o.discountCents} minus />}
              {o.feeCents > 0 && <Money label="Taxa de serviço / acréscimo" value={o.feeCents} />}
              {o.deliveryCents > 0 && <Money label="Entrega" value={o.deliveryCents} />}
              <div className="mt-1 flex justify-between border-t border-line-subtle pt-1.5 text-[15px] font-extrabold text-strong"><dt>Total</dt><dd className="num">{brl(o.totalCents)}</dd></div>
              <Money label="Pago" value={o.paidCents} />
              {o.changeCents > 0 && <Money label="Troco" value={o.changeCents} />}
              {due > 0 && <Money label="Falta pagar" value={due} minus />}
            </dl>
          </Card>
          <Card title="Histórico">
            <Line label="Aberto em" value={when(o.at)} />
            {o.closedAt && <Line label="Concluído no caixa" value={when(o.closedAt)} />}
            {o.cancelledAt && <Line label="Cancelado em" value={when(o.cancelledAt)} />}
          </Card>
          {o.cancelReason && <Card title="Motivo do cancelamento"><p className="text-danger-text">{o.cancelReason}</p></Card>}
          {o.notes && <Card title="Anotações"><p className="whitespace-pre-wrap">{o.notes}</p></Card>}
        </div>
      </div>
    </Page>
  );
}

const Card = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="flex flex-col gap-1 rounded-[10px] border border-line bg-card px-3.5 py-2.5 text-[13.5px]"><span className="eyebrow mb-0.5">{title}</span>{children}</div>
);
const Stat = ({ icon, label, value, danger }: { icon: string; label: string; value: string; danger?: boolean }) => (
  <div className="flex items-center gap-3 rounded-[10px] border border-line bg-card px-3.5 py-2.5">
    <span className="grid size-9 place-items-center rounded-lg bg-brand-subtle text-brand-text"><i className={icon} /></span>
    <div><p className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">{label}</p><p className={cx("num text-[16px] font-extrabold", danger ? "text-danger-text" : "text-strong")}>{value}</p></div>
  </div>
);
const Line = ({ label, value }: { label: string; value: string }) => <div className="flex justify-between gap-3"><span className="text-muted">{label}</span><span className="num text-strong">{value}</span></div>;
const Money = ({ label, value, minus }: { label: string; value: number; minus?: boolean }) => (
  <div className="flex justify-between"><dt className="text-muted">{label}</dt><dd className={cx("num font-semibold", minus ? "text-danger-text" : "text-strong")}>{minus ? "− " : ""}{brl(value)}</dd></div>
);
