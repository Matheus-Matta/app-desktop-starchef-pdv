/**
 * Resumo da venda (direita): total no topo, cliente e CPF, valores e as operações em uma coluna. No layout mercado os itens
 * ficam no centro; no restaurante (`items`) eles entram AQUI, entre o cliente e os valores, e as operações viram uma grade
 * compacta: uma barra lateral só, como o painel da venda do STARRP.
 */
import { memo, type ReactNode } from "react";

import { brl } from "../../../shared/money.ts";
import type * as S from "../../../shared/sale.ts";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { Button, cx, Kbd } from "../ui";

type Props = {
  sale: S.Sale; totals: ReturnType<typeof S.totals>; parked: number;
  onCustomer: () => void; onDocument: () => void; onCancel: () => void;
  onDiscount: () => void; onQty: () => void; onSurcharge: () => void; onRecover: () => void; onPark: () => void; onPay: () => void;
  /** Layout restaurante: a lista dos itens da venda, dentro do painel. */
  items?: ReactNode;
  /** "Enviar para os setores": quantos itens (novos ou cancelados) faltam ir às impressoras dos setores. */
  toSectors: number; sending: boolean; onSectors: () => void;
  /** Conta de mesa: desistir de cobrar agora, ela volta para a mesa. */
  onTableBack?: () => void;
};

const KIND = { delivery: "Entrega: ", takeaway: "Retirada: ", counter: "" } as const;
const line = "flex h-[38px] shrink-0 items-center gap-2 rounded-lg border px-3 text-[13px] font-semibold short:h-8";
const lineTone = (set: boolean) => (set ? "border-line-strong bg-sunken text-strong" : "border-dashed border-line-strong text-body hover:border-brand hover:text-strong");

// memorizado: as funções vêm fixas do PdvPage, então a cada tecla do campo de leitura o resumo não redesenha
export default memo(SummaryPanel);

function SummaryPanel(p: Props) {
  const { sale, totals: t } = p;
  const empty = t.count === 0;
  const service = sale.service;
  const extra = t.surcharges - t.fee;
  const withItems = p.items !== undefined;
  return (
    <aside aria-label="Resumo da venda" className={cx("flex min-h-0 shrink-0 flex-col border-l border-line bg-card", withItems ? "w-[340px] xl:w-[400px]" : "w-[300px] xl:w-[340px]")}>
      <div className={cx("flex min-h-0 flex-1 flex-col gap-2 p-3 short:gap-1.5 short:p-2", !withItems && "overflow-y-auto")}>
        <div className={cx("shrink-0 rounded-xl border border-secondary-border bg-secondary-subtle px-4 text-right", withItems ? "flex items-center justify-between py-2 short:py-1" : "py-3 short:py-1.5")} data-copy>
          <div className="eyebrow">Total da venda{withItems && <span className="mt-0.5 block text-left normal-case">{t.count} {t.count === 1 ? "item" : "itens"}</span>}</div>
          <div className={cx("num leading-none font-extrabold text-strong", withItems ? "text-[34px] short:text-[28px]" : "text-[44px] short:text-[34px]")} aria-live="polite">{brl(t.total)}</div>
        </div>
        {sale.table ? (
          <div data-sale-table={sale.table.number} className={cx(line, "border-secondary-border bg-secondary-subtle text-strong")}>
            <i className="pi pi-table text-secondary-text" />
            <span className="min-w-0 flex-1 truncate">Mesa {sale.table.number}{sale.table.guests > 0 && ` · ${sale.table.guests} ${sale.table.guests === 1 ? "pessoa" : "pessoas"}`}</span>
            <button type="button" data-action="table-back" title="Não cobrar agora: a conta volta para a mesa (F3)" onClick={p.onTableBack} className="rounded-md px-2 py-0.5 text-[12px] font-bold text-secondary-text hover:bg-hover">Voltar à mesa</button>
          </div>
        ) : (
          <button type="button" onClick={p.onCustomer} className={cx(line, lineTone(!!service))}>
            <i className={service?.kind === "delivery" ? "pi pi-truck" : service ? "pi pi-user" : "pi pi-user-plus"} />
            <span className="min-w-0 flex-1 truncate text-left" title={service?.addressText}>{service ? `${KIND[service.kind]}${service.customerName}` : "Cliente, retirada ou entrega"}</span><Kbd>{keyOf("sale-customer")}</Kbd>
          </button>
        )}
        <button type="button" onClick={p.onDocument} className={cx(line, lineTone(!!sale.document))}>
          <i className="pi pi-id-card" /><span className="min-w-0 flex-1 truncate text-left">{sale.document ? `Na nota: ${sale.document}` : "CPF/CNPJ na nota"}</span><Kbd>{keyOf("document")}</Kbd>
        </button>
        {withItems && <div className="-mx-1 flex min-h-0 flex-1 flex-col">{p.items}</div>}
        <dl className="flex shrink-0 flex-col gap-1 rounded-xl border border-line-subtle px-3 py-2 text-[13px] short:gap-0 short:py-1">
          {!withItems && <Row label="Itens" value={String(t.count)} />}
          <Row label="Subtotal" value={brl(t.subtotal)} />
          {t.discounts > 0 && <Row label="Desconto" value={`− ${brl(t.discounts)}`} tone="text-danger-text" />}
          {t.coupon > 0 && <Row label={`Cupom ${sale.coupon?.code ?? ""}`} value={`− ${brl(t.coupon)}`} tone="text-danger-text" />}
          {extra > 0 && <Row label="Acréscimo" value={`+ ${brl(extra)}`} />}
          {sale.fee && <Row label="Taxa de serviço" value={sale.fee.on ? `+ ${brl(t.fee)}` : "retirada"} tone={sale.fee.on ? undefined : "text-muted"} />}
          {t.paid > 0 && <Row label="Recebido" value={brl(t.paid)} />}
          {t.change > 0 && <Row label="Troco" value={brl(t.change)} tone="text-success-text" />}
        </dl>
        {withItems ? (
          <div className="grid shrink-0 grid-cols-3 gap-1.5 short:gap-1">
            <Tile icon="pi pi-percentage" label="Desconto" k={keyOf("discount")} disabled={empty} onClick={p.onDiscount} />
            <Tile icon="pi pi-hashtag" label="Quantidade" k={keyOf("quantity")} disabled={empty} onClick={p.onQty} />
            <Tile icon="pi pi-plus-circle" label="Acréscimo" k={keyOf("surcharge")} disabled={empty} onClick={p.onSurcharge} />
            <Tile icon="pi pi-bookmark" label="Guardar" k={keyOf("park")} disabled={empty} onClick={p.onPark} />
            <Tile icon="pi pi-replay" label={`Retomar${p.parked ? ` (${p.parked})` : ""}`} k={keyOf("recover")} onClick={p.onRecover} />
            <Tile icon="pi pi-times-circle" label="Cancelar" k={keyOf("new-sale")} danger disabled={sale.items.length === 0} onClick={p.onCancel} />
          </div>
        ) : <div className="flex flex-col gap-1.5 short:gap-1">
          <Quick icon="pi pi-percentage" label="Desconto" k={keyOf("discount")} disabled={empty} onClick={p.onDiscount} />
          <Quick icon="pi pi-hashtag" label="Quantidade" k={keyOf("quantity")} disabled={empty} onClick={p.onQty} />
          <Quick icon="pi pi-plus-circle" label="Acréscimo" k={keyOf("surcharge")} disabled={empty} onClick={p.onSurcharge} />
          <Quick icon="pi pi-bookmark" label="Guardar venda" k={keyOf("park")} disabled={empty} onClick={p.onPark} />
          <Quick icon="pi pi-replay" label={`Retomar venda${p.parked ? ` (${p.parked})` : ""}`} k={keyOf("recover")} onClick={p.onRecover} />
          <Quick icon="pi pi-times-circle" label="Cancelar venda" k={keyOf("new-sale")} danger disabled={sale.items.length === 0} onClick={p.onCancel} />
        </div>}
      </div>
      <footer className="flex shrink-0 flex-col gap-2 border-t border-line p-3 short:gap-1.5 short:p-2">
        <Button variant="secondary" icon="pi pi-send" data-action="send-to-kitchen" loading={p.sending} disabled={p.toSectors === 0} onClick={p.onSectors} className="h-10 w-full short:h-9"
          title="Imprime agora, nas impressoras de cada setor, o que ainda não foi enviado (também sem internet)">
          Enviar para os setores{p.toSectors > 0 && ` (${p.toSectors})`} <Kbd>{keyOf("send-to-kitchen")}</Kbd>
        </Button>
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

/** Operação em botão pequeno (layout restaurante): a tecla fica na dica, para caber três por linha. */
const Tile = ({ icon, label, k, disabled, danger, onClick }: { icon: string; label: string; k: string; disabled?: boolean; danger?: boolean; onClick: () => void }) => (
  <button type="button" tabIndex={-1} title={`${label} (${k})`} disabled={disabled} onClick={onClick}
    className={cx("flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-lg border border-line bg-card text-[11.5px] font-semibold transition hover:enabled:border-brand disabled:opacity-40 short:h-10", danger ? "text-danger-text" : "text-body")}>
    <i className={cx(icon, "text-[13px]")} /><span className="truncate">{label}</span>
  </button>
);

const Row = ({ label, value, tone = "text-strong" }: { label: string; value: string; tone?: string }) => (
  <div className="flex justify-between"><dt className="text-muted">{label}</dt><dd className={cx("num font-semibold", tone)}>{value}</dd></div>
);
