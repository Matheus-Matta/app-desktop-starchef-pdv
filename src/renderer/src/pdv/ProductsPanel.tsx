/** F7 — lista de produtos do catálogo local (desenho do STARRP): busca, categorias e tabela. Só para consultar: nada aqui entra na venda. */
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import type { ProductPage } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { cx, Empty, Table, Tag } from "../ui";

const PAGE = 100; // carrega mais ao rolar, até o último

export default function ProductsPanel({ input, stamp, text, setText, step, onClose }: {
  input: RefObject<HTMLInputElement | null>;
  /** Muda quando o catálogo é baixado de novo. */
  stamp: string | null;
  text: string; setText: (text: string) => void; step: { n: number; delta: number }; onClose: () => void;
}) {
  const [category, setCategory] = useState<string | null>(null);
  const [data, setData] = useState<ProductPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const loading = useRef(false);

  const load = useCallback(async (offset: number) => {
    const n = ++seq.current;
    loading.current = true;
    const r = await window.starchef.catalog.list({ text, category, offset, limit: PAGE }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (n !== seq.current) return; // resposta de uma busca antiga
    loading.current = false;
    setError(r.ok ? null : r.error);
    if (r.ok) setData((old) => (offset && old ? { ...r.data, items: [...old.items, ...r.data.items] } : r.data));
  }, [text, category]);
  useEffect(() => { void load(0); }, [load, stamp]);

  const items = data?.items ?? [];
  const more = data !== null && items.length < data.total;
  const next = () => { if (more && !loading.current) void load(items.length); };
  const grid = useRef<HTMLDivElement>(null);
  // Tela grande: carrega até a grade ter o que rolar.
  useEffect(() => { const g = grid.current; if (g && g.scrollHeight <= g.clientHeight + 300) next(); });

  // Ctrl / Shift tocados sozinhos: categoria seguinte / anterior, dando a volta ("Todos" vem antes da primeira).
  const cats = useRef<string[]>([]);
  cats.current = data?.categories ?? [];
  const seen = useRef(step.n);
  useEffect(() => {
    if (step.n === seen.current) return;
    seen.current = step.n;
    setCategory((now) => { const ids = [null, ...cats.current]; return ids[(Math.max(0, ids.indexOf(now)) + step.delta + ids.length) % ids.length] ?? null; });
  }, [step]);

  return (
    <section className="flex min-w-0 flex-1 flex-col gap-2.5 p-3" data-page data-products>
      <div className="flex h-[46px] shrink-0 items-center gap-2.5 rounded-[10px] border border-line bg-card px-3 transition-shadow focus-within:border-brand focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--ring)_20%,transparent)]">
        <button type="button" tabIndex={-1} aria-label="Voltar para a venda (Esc)" title="Voltar para a venda (Esc)" onClick={onClose} className="grid size-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-arrow-left" /></button>
        <input ref={input} data-search value={text} onChange={(e) => setText(e.target.value)} aria-label="Buscar produto na lista" autoComplete="off" spellCheck={false}
          placeholder="Consultar produto, código ou preço — ou leia o código de barras"
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.select(); } }}
          className="min-w-0 flex-1 bg-transparent text-[15px] font-medium text-strong outline-0 placeholder:text-subtle" />
        <i className="pi pi-search text-muted" />
        <span className="num text-[12px] whitespace-nowrap text-muted" data-products-count>{data?.total ?? 0} {data?.total === 1 ? "produto" : "produtos"}</span>
      </div>
      <div className="flex shrink-0 gap-1.5 overflow-x-auto pb-0.5">
        <Chip active={category === null} onClick={() => setCategory(null)}>Todos</Chip>
        {data?.categories.map((c) => <Chip key={c} active={category === c} onClick={() => setCategory(c)}>{c}</Chip>)}
      </div>
      <div ref={grid} className="min-h-0 flex-1 overflow-y-auto rounded-[10px] border border-line bg-card" onScroll={(e) => { const g = e.currentTarget; if (g.scrollHeight - g.scrollTop - g.clientHeight < 300) next(); }}>
        {error ? <Empty icon="pi pi-exclamation-triangle" title="Catálogo não carregado">{error}</Empty>
          : data && items.length === 0 ? (
            <Empty icon="pi pi-search" title={text || category ? "Nada encontrado" : "Nenhum produto"}>
              {text || category ? "Tente outro nome, código ou categoria." : "Cadastre produtos no StarChef para vender aqui."}
            </Empty>
          ) : (
            <Table cols={[["Código"], ["Cód. barras", "hidden 2xl:table-cell"], ["Produto"], ["Categoria", "hidden xl:table-cell"], ["Un"], ["Preço", "text-right"]]}>
              {items.map((p) => (
                <tr key={p.id} data-product={p.code} 
                  className={cx("hover:bg-hover", !p.counter && "text-subtle")}>
                  <td className="font-mono text-[12px] whitespace-nowrap">{p.code || "—"}</td>
                  <td className="hidden font-mono text-[12px] whitespace-nowrap text-muted 2xl:table-cell">{p.ean || "—"}</td>
                  <td className={cx("font-semibold", p.counter && "text-strong")}>{p.description}{!p.counter && <Tag spaced>Fora do balcão</Tag>}</td>
                  <td className="hidden text-muted xl:table-cell">{p.category || "—"}</td>
                  <td className="text-muted">{p.unit}</td>
                  <td className="num text-right font-bold whitespace-nowrap text-strong">
                    {p.requiresVariation && <small className="font-normal text-muted">a partir de </small>}{brl(p.unitCents + (p.requiresVariation && p.variations.length ? Math.min(...p.variations.map((v) => v.deltaCents)) : 0))}{p.unit === "KG" && <small className="font-normal text-muted"> / kg</small>}
                  </td>
                </tr>
              ))}
            </Table>
          )}
      </div>
    </section>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: string }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick}
      className={cx("h-8 shrink-0 rounded-full border px-3.5 text-[12.5px] font-semibold whitespace-nowrap transition-colors",
        active ? "border-brand bg-brand text-on-brand" : "border-line bg-card text-body hover:border-line-strong hover:text-strong")}>
      {children}
    </button>
  );
}
