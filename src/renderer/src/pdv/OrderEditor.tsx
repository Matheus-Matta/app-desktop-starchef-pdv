/**
 * "Editar" pedido: abre o pedido na tela de venda (itens no centro, resumo à direita). Venda concluída não muda —
 * aqui se consulta, imprime e cancela. A venda que estava em andamento fica guardada e volta ao fechar (Esc).
 */
import { useState } from "react";

import type { OrderDetail, SaleSummary } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { Button, cx, Kbd, Page, Table, Tag } from "../ui";
import { NOTE, PAY, TYPE } from "./orderLabels.ts";
import { noteTitle } from "./printNote.ts";

export function OrderEditor({ order: o, sale, error, onReceipt, onNote, onCancel, onClose }: {
  order: OrderDetail; sale: SaleSummary | undefined; error: string | null; onReceipt: () => void; onNote: () => Promise<void> | void; onCancel: () => void; onClose: () => void;
}) {
  const cancelled = o.status === "cancelled" || o.payment === "cancelled" || !!sale?.cancelled;
  const open = !cancelled && (o.payment === "pending" || o.payment === "partial");
  const why = cancelled ? "Pedido cancelado: só consulta." : open ? "Pedido em aberto no StarChef: receba pela comanda (F4) ou pelo StarChef. Aqui é só consulta." : sale ? "Venda concluída: não muda mais. Dá para imprimir e cancelar." : "Pedido de outro terminal: só consulta. Imprimir e cancelar ficam no StarChef.";
  const canCancel = !!sale && !sale.cancelled && sale.cashOpen;
  const [noting, setNoting] = useState(false);
  const items = o.items;
  return (
    <Page label="Pedido aberto na venda" onClose={onClose} className="flex min-h-0 min-w-0 flex-1">
      <main className="flex min-w-0 flex-1 flex-col gap-2 p-2.5" data-order-editor>
        <div className={cx("flex items-center gap-2.5 rounded-xl border px-3 py-2.5", cancelled ? "border-danger/40 bg-danger-subtle" : "border-secondary-border bg-secondary-subtle")}>
          <button type="button" aria-label="Fechar o pedido (Esc)" title="Fechar o pedido (Esc)" onClick={onClose} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-arrow-left" /></button>
          <div className="min-w-0 flex-1" data-copy>
            <div className="flex flex-wrap items-center gap-1.5">
              <strong className="text-[16px] text-strong">{/^Venda/.test(o.number) ? o.number : `Pedido ${o.number}`}</strong>
              <Tag tone="brand">{TYPE[o.type] ?? o.type}</Tag>
              <Tag tone={PAY[o.payment]?.[1] ?? "neutral"}>{PAY[o.payment]?.[0] ?? o.payment}</Tag>
              {sale?.note && <Tag>{NOTE[sale.note] ?? sale.note}</Tag>}
            </div>
            <p className={cx("text-[12.5px] font-semibold", cancelled ? "text-danger-text" : "text-secondary-text")}><i className="pi pi-lock mr-1 text-[11px]" />{why}</p>
          </div>
        </div>
        <section className="min-h-0 flex-1 overflow-auto rounded-xl border border-line bg-card">
          <Table cols={[["#", "w-9 text-right"], ["Descrição"], ["Qtd", "text-right"], ["Unit.", "text-right"], ["Total", "text-right"]]}>
            {items.length === 0 && <tr><td colSpan={5} className="py-10 text-center text-muted">Pedido sem itens.</td></tr>}
            {items.map((i, n) => (
              <tr key={n} className={cx(i.cancelled && "text-subtle line-through")}>
                <td className="num text-right text-muted">{n + 1}</td>
                <td className="font-semibold">{i.description}{i.cancelled && <Tag spaced tone="danger">cancelado</Tag>}{i.note && <small className="block font-normal text-muted">{i.note}</small>}</td>
                <td className="num text-right">{i.quantity}</td><td className="num text-right">{brl(i.unitCents)}</td><td className="num text-right font-bold text-strong">{brl(i.totalCents)}</td>
              </tr>
            ))}
          </Table>
        </section>
      </main>
      <aside aria-label="Resumo do pedido" className="flex min-h-0 w-[300px] shrink-0 flex-col border-l border-line bg-card xl:w-[340px]">
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3" data-copy>
          <div className="rounded-xl border border-secondary-border bg-secondary-subtle px-4 py-3 text-right">
            <div className="eyebrow">Total do pedido</div>
            <div className="num text-[40px] leading-none font-extrabold text-strong">{brl(o.totalCents)}</div>
          </div>
          <Line icon="pi pi-user" text={o.customer || "Consumidor"} />
          <Line icon="pi pi-id-card" text={o.document ? `Na nota: ${o.document}` : "Sem CPF/CNPJ na nota"} />
          <dl className="flex flex-col gap-1 rounded-xl border border-line-subtle px-3 py-2 text-[13px]">
            <Row label="Subtotal" value={brl(o.subtotalCents)} />
            {o.discountCents > 0 && <Row label="Desconto" value={`− ${brl(o.discountCents)}`} tone="text-danger-text" />}
            {o.feeCents > 0 && <Row label="Taxa / acréscimo" value={`+ ${brl(o.feeCents)}`} />}
            {o.deliveryCents > 0 && <Row label="Entrega" value={`+ ${brl(o.deliveryCents)}`} />}
            <Row label="Pago" value={brl(o.paidCents)} />
            {o.changeCents > 0 && <Row label="Troco" value={brl(o.changeCents)} />}
            {o.payments.map((p, n) => <Row key={n} label={p.method} value={brl(p.amountCents)} tone="text-muted" />)}
          </dl>
          {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
          <div className="flex flex-col gap-1.5">
            <Button variant="secondary" size="sm" icon="pi pi-print" data-action="print-receipt" disabled={!sale || sale.cancelled} onClick={onReceipt} className="!h-9 w-full !justify-start">Recibo não fiscal</Button>
            <Button variant="secondary" size="sm" icon="pi pi-receipt" loading={noting} disabled={!sale || sale.cancelled} title={noteTitle(sale)} onClick={() => { setNoting(true); void Promise.resolve(onNote()).finally(() => setNoting(false)); }} className="!h-9 w-full !justify-start">Nota fiscal (NFC-e)</Button>
            <Button variant="secondary" size="sm" icon="pi pi-times-circle" disabled={!canCancel} onClick={onCancel} className="!h-9 w-full !justify-start text-danger-text">Cancelar venda</Button>
          </div>
        </div>
        <footer className="shrink-0 border-t border-line p-3">
          <Button size="lg" variant="secondary" icon="pi pi-arrow-left" onClick={onClose} className="h-[3.2rem] w-full">Fechar pedido <Kbd>Esc</Kbd></Button>
        </footer>
      </aside>
    </Page>
  );
}

const Line = ({ icon, text }: { icon: string; text: string }) => (
  <p className="flex h-[38px] items-center gap-2 rounded-lg border border-line-strong bg-sunken px-3 text-[13px] font-semibold text-strong"><i className={icon} /><span className="truncate">{text}</span></p>
);
const Row = ({ label, value, tone = "text-strong" }: { label: string; value: string; tone?: string }) => (
  <div className="flex justify-between"><dt className="text-muted">{label}</dt><dd className={cx("num font-semibold", tone)}>{value}</dd></div>
);
