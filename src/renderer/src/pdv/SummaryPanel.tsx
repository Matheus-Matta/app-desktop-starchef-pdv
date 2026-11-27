/** Resumo da venda (direita): total no topo, cliente e CPF, valores e as operações em uma coluna. Os itens ficam no centro. */
import { brl } from "../../../shared/money.ts";
import type * as S from "../../../shared/sale.ts";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { Button, cx, Kbd } from "../ui";

type Props = {
  sale: S.Sale; totals: ReturnType<typeof S.totals>; parked: number;
  onCustomer: () => void; onDocument: () => void; onCancel: () => void;
  onDiscount: () => void; onQty: () => void; onSurcharge: () => void; onRecover: () => void; onPark: () => void; onPay: () => void;
};

const KIND = { delivery: "Entrega: ", takeaway: "Retirada: ", counter: "" } as const;
const line = "flex h-[38px] shrink-0 items-center gap-2 rounded-lg border px-3 text-[13px] font-semibold short:h-8";
const lineTone = (set: boolean) => (set ? "border-line-strong bg-sunken text-strong" : "border-dashed border-line-strong text-body hover:border-brand hover:text-strong");

export default function SummaryPanel(p: Props) {
  const { sale, totals: t } = p;
  const empty = t.count === 0;
  const service = sale.service;
  const extra = t.surcharges - t.fee;
  return (
    <aside aria-label="Resumo da venda" className="flex min-h-0 w-[300px] shrink-0 flex-col border-l border-line bg-card xl:w-[340px]">
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 short:gap-1.5 short:p-2">
        <div className="shrink-0 rounded-xl border border-secondary-border bg-secondary-subtle px-4 py-3 text-right short:py-1.5" data-copy>
          <div className="eyebrow">Total da venda</div>
          <div className="num text-[44px] leading-none font-extrabold text-strong short:text-[34px]" aria-live="polite">{brl(t.total)}</div>
        </div>
        <button type="button" onClick={p.onCustomer} className={cx(line, lineTone(!!service))}>
          <i className={service?.kind === "delivery" ? "pi pi-truck" : service ? "pi pi-user" : "pi pi-user-plus"} />
          <span className="min-w-0 flex-1 truncate text-left" title={service?.addressText}>{service ? `${KIND[service.kind]}${service.customerName}` : "Cliente, retirada ou entrega"}</span><Kbd>{keyOf("sale-customer")}</Kbd>
        </button>
        <button type="button" onClick={p.onDocument} className={cx(line, lineTone(!!sale.document))}>
          <i className="pi pi-id-card" /><span className="min-w-0 flex-1 truncate text-left">{sale.document ? `Na nota: ${sale.document}` : "CPF/CNPJ na nota"}</span><Kbd>{keyOf("document")}</Kbd>
        </button>
        <dl className="flex shrink-0 flex-col gap-1 rounded-xl border border-line-subtle px-3 py-2 text-[13px] short:gap-0 short:py-1">
          <Row label="Itens" value={String(t.count)} />
          <Row label="Subtotal" value={brl(t.subtotal)} />
          {t.discounts > 0 && <Row label="Desconto" value={`− ${brl(t.discounts)}`} tone="text-danger-text" />}
          {t.coupon > 0 && <Row label={`Cupom ${sale.coupon?.code ?? ""}`} value={`− ${brl(t.coupon)}`} tone="text-danger-text" />}
          {extra > 0 && <Row label="Acréscimo" value={`+ ${brl(extra)}`} />}
          {sale.fee && <Row label="Taxa de serviço" value={`+ ${brl(t.fee)}`} />}
          {t.paid > 0 && <Row label="Recebido" value={brl(t.paid)} />}
          {t.change > 0 && <Row label="Troco" value={brl(t.change)} tone="text-success-text" />}
        </dl>
        <div className="flex flex-col gap-1.5 short:gap-1">
          <Quick icon="pi pi-percentage" label="Desconto" k={keyOf("discount")} disabled={empty} onClick={p.onDiscount} />
          <Quick icon="pi pi-hashtag" label="Quantidade" k={keyOf("quantity")} disabled={empty} onClick={p.onQty} />
          <Quick icon="pi pi-plus-circle" label="Acréscimo" k={keyOf("surcharge")} disabled={empty} onClick={p.onSurcharge} />
          <Quick icon="pi pi-bookmark" label="Guardar venda" k={keyOf("park")} disabled={empty} onClick={p.onPark} />
          <Quick icon="pi pi-replay" label={`Retomar venda${p.parked ? ` (${p.parked})` : ""}`} k={keyOf("recover")} onClick={p.onRecover} />
          <Quick icon="pi pi-times-circle" label="Cancelar venda" k={keyOf("new-sale")} danger disabled={sale.items.length === 0} onClick={p.onCancel} />
        </div>
      </div>
      <footer className="shrink-0 border-t border-line p-3 short:p-2">
        <Button size="lg" icon="pi pi-credit-card" disabled={empty} onClick={p.onPay} className="h-[3.2rem] w-full short:h-11">
          Ir para pagamento <Kbd className="border-white/40 text-inherit">{keyOf("payment", "order")}</Kbd>
        </Button>
      </footer>
    </aside>
  );
}

const Quick = ({ icon, label, k, disabled, danger, onClick }: { icon: string; label: string; k: string; disabled?: boolean; danger?: boolean; onClick: () => void }) => (
  <Button variant="secondary" size="sm" icon={icon} disabled={disabled} onClick={onClick} className={cx("!h-9 w-full !justify-start short:!h-[30px]", danger && "text-danger-text")}>{label}<Kbd className="ml-auto">{k}</Kbd></Button>
);

const Row = ({ label, value, tone = "text-strong" }: { label: string; value: string; tone?: string }) => (
  <div className="flex justify-between"><dt className="text-muted">{label}</dt><dd className={cx("num font-semibold", tone)}>{value}</dd></div>
);
