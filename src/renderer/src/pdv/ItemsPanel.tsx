/**
 * Layout restaurante: os itens da venda, dentro da barra lateral do resumo (uma barra só). Mesmas ações da tabela do
 * layout mercado (quantidade, desconto, escolhas e cancelar); Shift + ↑ ↓ escolhe o item.
 */
import { memo, useEffect, useRef } from "react";

import { brl, formatQty } from "../../../shared/money.ts";
import * as S from "../../../shared/sale.ts";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { cx, selecting, Tag } from "../ui";

type Props = {
  sale: S.Sale; selectedId: string | undefined;
  onSelect: (item: S.SaleItem) => void; onQty: (item: S.SaleItem, qtyMilli: number) => void;
  onDiscount: (item: S.SaleItem) => void; onOptions: (item: S.SaleItem) => void; onCancel: (item: S.SaleItem) => void;
};

export default memo(ItemsPanel);

function ItemsPanel({ sale, selectedId, onSelect, onQty, onDiscount, onOptions, onCancel }: Props) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { list.current?.querySelector<HTMLElement>(`[data-item="${sale.lastItemId}"]`)?.scrollIntoView({ block: "nearest" }); }, [sale.lastItemId]);
  useEffect(() => { list.current?.querySelector<HTMLElement>(`[data-item="${selectedId}"]`)?.scrollIntoView({ block: "nearest" }); }, [selectedId]);
  return (
    <section aria-label="Itens da venda" className="flex min-h-0 flex-1 flex-col">
      {sale.items.length === 0 ? (
        <p className="m-auto px-6 py-4 text-center text-[13px] text-muted"><i className="pi pi-th-large mb-2 !block text-[26px]" />Escolha os produtos ao lado: clique, ou use as setas e o Espaço.</p>
      ) : (
        <ul ref={list} className="min-h-0 flex-1 overflow-y-auto px-1">
          {sale.items.map((item) => {
            const on = !item.cancelled && item.id === selectedId;
            const fixedQty = item.cancelled || !!item.command || item.unit === "KG";
            return (
              <li key={item.id} data-item={item.id} onClick={() => !item.cancelled && !selecting() && onSelect(item)}
                className={cx("mb-1 rounded-lg border px-2.5 py-2 text-[13px]", item.cancelled ? "border-transparent text-subtle line-through" : "cursor-pointer",
                  on ? "border-brand bg-brand-subtle/60" : !item.cancelled && "border-line-subtle hover:border-line-strong", item.id === sale.lastItemId && !item.cancelled && "row-new")}>
                <div className="flex items-start gap-2">
                  <span className="num w-5 shrink-0 pt-px text-right text-[11.5px] text-muted">{item.seq}</span>
                  <span className="min-w-0 flex-1 font-semibold text-strong">{item.description}{item.cancelled && <Tag spaced tone="danger">cancelado</Tag>}
                    {(item.discountCents > 0 || item.surchargeCents > 0) && <small className="block font-normal text-muted">{item.discountCents > 0 && `desconto ${brl(item.discountCents)} `}{item.surchargeCents > 0 && `acréscimo ${brl(item.surchargeCents)}`}</small>}
                  </span>
                  <span className="num shrink-0 font-bold text-strong">{brl(S.netOf(item))}</span>
                </div>
                {!item.cancelled && (
                  <div className="mt-1.5 flex items-center gap-1 pl-7">
                    {fixedQty ? <span className="num text-[12px] text-muted">{formatQty(item.qtyMilli, item.unit)}{item.unit === "KG" ? " kg" : " ×"} {brl(item.unitCents)}</span> : (
                      <span className="inline-flex items-center overflow-hidden rounded-md border border-line">
                        <button type="button" tabIndex={-1} aria-label="Menos um" disabled={item.qtyMilli <= 1000} onClick={(e) => { e.stopPropagation(); onQty(item, item.qtyMilli - 1000); }} className="grid h-6 w-[26px] place-items-center bg-sunken text-body hover:enabled:bg-hover disabled:opacity-40"><i className="pi pi-minus text-[10px]" /></button>
                        <span className="num min-w-[30px] text-center font-bold text-strong">{formatQty(item.qtyMilli, item.unit)}</span>
                        <button type="button" tabIndex={-1} aria-label="Mais um" onClick={(e) => { e.stopPropagation(); onQty(item, item.qtyMilli + 1000); }} className="grid h-6 w-[26px] place-items-center bg-sunken text-body hover:bg-hover"><i className="pi pi-plus text-[10px]" /></button>
                      </span>
                    )}
                    {!fixedQty && <span className="num ml-1 text-[11.5px] text-muted">× {brl(item.unitCents)}</span>}
                    <span className="ml-auto flex">
                      {([
                        [`Desconto (${keyOf("discount")})`, "pi pi-percentage", () => onDiscount(item), ""],
                        ...(item.command ? [] : [[`Variação, adicionais e observação (${keyOf("item-options")})`, "pi pi-pencil", () => onOptions(item), ""]]),
                        ["Cancelar item (Delete)", "pi pi-trash", () => onCancel(item), "hover:bg-danger-subtle hover:text-danger-text"],
                      ] as [string, string, () => void, string][]).map(([label, icon, run, extra]) => (
                        <button key={icon} type="button" tabIndex={-1} aria-label={label} title={label} onClick={(e) => { e.stopPropagation(); run(); }} className={cx("inline-grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-strong", extra)}><i className={icon} /></button>
                      ))}
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
