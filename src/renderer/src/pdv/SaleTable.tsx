/**
 * Layout mercado: a tabela dos itens da venda. Fica fora do redesenho de cada tecla do campo de leitura (memorizada):
 * só muda quando a venda ou o item escolhido muda.
 */
import { memo, type RefObject } from "react";

import { brl, formatQty } from "../../../shared/money.ts";
import * as S from "../../../shared/sale.ts";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { cx, selecting, Tag } from "../ui";

type Props = {
  items: S.SaleItem[]; lastItemId: string | null | undefined; targetId: string | undefined; lastRow: RefObject<HTMLTableRowElement | null>;
  onSelect: (item: S.SaleItem) => void; onQty: (item: S.SaleItem, qtyMilli: number) => void;
  onDiscount: (item: S.SaleItem) => void; onOptions: (item: S.SaleItem) => void; onCancel: (item: S.SaleItem) => void;
};

function SaleTable({ items, lastItemId, targetId, lastRow, onSelect, onQty, onDiscount, onOptions, onCancel }: Props) {
  return (
    <section className="min-h-0 flex-1 overflow-auto rounded-xl border border-line bg-card">
      <table className="w-full border-collapse text-[13.5px]">
        <thead className="sticky top-0 bg-sunken text-left text-[11px] font-bold tracking-wide text-muted uppercase">
          <tr>
            <th className="w-9 px-2 py-2 text-right">#</th><th className="hidden w-24 px-2 xl:table-cell">Código</th><th className="px-2">Descrição</th>
            <th className="hidden w-10 px-2 xl:table-cell">Un</th><th className="w-28 px-2 text-center">Qtd</th><th className="w-20 px-2 text-right xl:w-24">Unit.</th>
            <th className="hidden w-20 px-2 text-right 2xl:table-cell">Desc.</th><th className="hidden w-20 px-2 text-right 2xl:table-cell">Acr.</th><th className="w-24 px-2 text-right">Total</th><th className="w-28 px-2 text-right">Ações</th>
          </tr>
        </thead>
        <tbody>
          {items.length === 0 && (
            <tr><td colSpan={10} className="px-4 py-16 text-center text-muted">
              <i className="pi pi-barcode mb-2 !block text-[28px]" />Caixa livre — bipe o primeiro produto.
            </td></tr>
          )}
          {items.map((item) => {
            const isLast = item.id === lastItemId;
            return (
              <tr key={item.id} ref={isLast ? lastRow : undefined} onClick={() => !item.cancelled && !selecting() && onSelect(item)}
                className={cx("border-t border-line-subtle", isLast && !item.cancelled && "row-new bg-brand-subtle/60",
                  targetId === item.id && "outline-2 -outline-offset-2 outline-brand", item.cancelled && "text-subtle line-through")}>
                <td className="num px-2 py-1.5 text-right text-muted">{item.seq}</td>
                <td className="hidden px-2 font-mono text-[12px] xl:table-cell">{item.code}</td>
                <td className="px-2 font-semibold">{item.description}{item.cancelled && <Tag spaced tone="danger">cancelado</Tag>}{(item.discountCents > 0 || item.surchargeCents > 0) && <small className="block font-normal text-muted 2xl:hidden">{item.discountCents > 0 && `desconto ${brl(item.discountCents)} `}{item.surchargeCents > 0 && `acréscimo ${brl(item.surchargeCents)}`}</small>}</td>
                <td className="hidden px-2 text-muted xl:table-cell">{item.unit}</td>
                <td className="px-2 text-center">
                  {item.cancelled || item.command || item.unit === "KG" ? <span className="num">{formatQty(item.qtyMilli, item.unit)}{item.unit === "KG" && " kg"}</span> : (
                    <span className="inline-flex items-center overflow-hidden rounded-md border border-line align-middle">
                      <button type="button" tabIndex={-1} aria-label="Menos um" disabled={item.qtyMilli <= 1000} onClick={() => onQty(item, item.qtyMilli - 1000)} className="grid h-6 w-[26px] place-items-center bg-sunken text-body hover:enabled:bg-hover disabled:opacity-40"><i className="pi pi-minus text-[10px]" /></button>
                      <span className="num min-w-[34px] text-center font-bold text-strong">{formatQty(item.qtyMilli, item.unit)}</span>
                      <button type="button" tabIndex={-1} aria-label="Mais um" onClick={() => onQty(item, item.qtyMilli + 1000)} className="grid h-6 w-[26px] place-items-center bg-sunken text-body hover:bg-hover"><i className="pi pi-plus text-[10px]" /></button>
                    </span>
                  )}
                </td>
                <td className="num px-2 text-right">{brl(item.unitCents)}</td>
                <td className="num hidden px-2 text-right 2xl:table-cell">{item.discountCents ? `-${brl(item.discountCents)}` : ""}</td>
                <td className="num hidden px-2 text-right 2xl:table-cell">{item.surchargeCents ? `+${brl(item.surchargeCents)}` : ""}</td>
                <td className="num px-2 text-right font-bold text-strong">{brl(S.netOf(item))}</td>
                <td className="px-2 text-right whitespace-nowrap">
                  {!item.cancelled && ([
                    [`Desconto (${keyOf("discount")})`, "pi pi-percentage", () => onDiscount(item), ""],
                    [`Variação, adicionais e observação (${keyOf("item-options")})`, "pi pi-pencil", () => onOptions(item), ""],
                    ["Cancelar item (Delete)", "pi pi-trash", () => onCancel(item), "hover:bg-danger-subtle hover:text-danger-text"],
                  ] as [string, string, () => void, string][]).filter((a) => !(item.command && a[1].includes("pencil"))).map(([label, icon, run, extra]) => (
                    <button key={icon} type="button" tabIndex={-1} aria-label={label} title={label} onClick={run} className={cx("inline-grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-strong", extra)}><i className={icon} /></button>
                  ))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

export default memo(SaleTable);
