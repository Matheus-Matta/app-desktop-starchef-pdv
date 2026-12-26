/** Variação, adicionais e observação. Devolve o produto já configurado: preço e descrição finais. */
import { type FormEvent, useEffect, useState } from "react";

import type { Product } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { configure, type ItemOptions, NO_OPTIONS } from "../../../shared/sale.ts";
import { Button, cx, Dialog, Input, Kbd } from "../ui";

export function OptionsDialog({ product, initial, onConfirm, onClose }: {
  product: Product | null; initial: ItemOptions | null; onConfirm: (options: ItemOptions) => void; onClose: () => void;
}) {
  const [o, setO] = useState<ItemOptions>(NO_OPTIONS);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!product) return;
    setO(initial ?? NO_OPTIONS);
    setError(null);
  }, [product, initial]);
  if (!product) return null;
  const preview = configure(product, o);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (product.requiresVariation && o.variationIds.length === 0) return setError(product.variations.length ? "Escolha uma variação." : "Este produto exige variação e não tem nenhuma ativa: corrija o cadastro no StarChef e sincronize.");
    if (preview.unitCents < 0) return setError("O preço ficaria negativo.");
    onConfirm(o);
  };
  const toggle = (id: string) => setO({ ...o, addonIds: o.addonIds.includes(id) ? o.addonIds.filter((x) => x !== id) : [...o.addonIds, id] });
  return (
    <Dialog open title={product.description} onClose={onClose} width={480}
      footer={<><span className="num mr-auto self-center text-[18px] font-bold text-strong" data-options-price>{brl(Math.max(0, preview.unitCents))}{product.unit === "KG" ? "/kg" : ""}</span>
        <Button onClick={() => submit()}>Confirmar <Kbd>Enter</Kbd></Button></>}>
      <form onSubmit={submit} className="flex flex-col gap-3 text-[13.5px]">
        {product.variations.length > 0 && (
          <fieldset>
            <legend className="eyebrow mb-1">Variação{product.requiresVariation ? " (obrigatória)" : ""}</legend>
            {product.variations.map((v, i) => (
              <label key={v.id} className={cx("flex items-center gap-2 rounded-lg px-2 py-1.5", o.variationIds.includes(v.id) ? "bg-brand-subtle" : "hover:bg-hover")}>
                <input type="radio" name="variation" autoFocus={i === 0} aria-label={v.name} checked={o.variationIds.includes(v.id)} onChange={() => { setO({ ...o, variationIds: [v.id] }); setError(null); }}
                  onClick={() => { if (!product.requiresVariation && o.variationIds.includes(v.id)) setO({ ...o, variationIds: [] }); /* opcional: clicar de novo tira */ }} />
                <span className="flex-1">{v.name}</span><span className="num text-muted">{v.deltaCents ? `${v.deltaCents > 0 ? "+" : "-"}${brl(Math.abs(v.deltaCents))}` : ""}</span>
              </label>
            ))}
          </fieldset>
        )}
        {product.addons.length > 0 && (
          <fieldset>
            <legend className="eyebrow mb-1">Adicionais</legend>
            {product.addons.map((a) => (
              <label key={a.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-hover">
                <input type="checkbox" aria-label={a.name} checked={o.addonIds.includes(a.id)} onChange={() => toggle(a.id)} />
                <span className="flex-1">{a.name}</span><span className="num text-muted">+{brl(a.priceCents)}</span>
              </label>
            ))}
          </fieldset>
        )}
        {product.allowsNotes && <label className="flex flex-col gap-1"><span className="label">Observação</span><Input aria-label="Observação" maxLength={120} autoComplete="off" value={o.note} onChange={(e) => setO({ ...o, note: e.target.value })} /></label>}
        {error && <small role="alert" className="font-semibold text-danger-text">{error}</small>}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}
