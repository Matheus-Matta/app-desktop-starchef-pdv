/**
 * Layout restaurante: os produtos do balcão em cartões (desenho do STARRP), por categoria. As setas andam pela grade e o
 * Espaço lança o destacado (como no `pdv_desktop` do StarChef): dá para vender só pelo teclado, sem digitar o nome.
 * O campo de leitura da venda filtra a grade; o leitor de código continua lançando direto.
 */
import { forwardRef, memo, type RefObject, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

import type { Product, ProductPage } from "../../../shared/ipc.ts";
import { ARROWS, type GridArrow, moveHighlight } from "../../../shared/grid.ts";
import { brl } from "../../../shared/money.ts";
import { isTextField } from "../lib/shortcuts.ts";
import { cx, Empty } from "../ui";

const PAGE = 120;

export type ProductGridHandle = {
  /** Anda o destaque. */
  move: (arrow: GridArrow) => void;
  /** O destacado; sem destaque, o primeiro da grade (o Enter de um nome lança o primeiro achado). */
  current: (orFirst?: boolean) => Product | null;
  /** Os cartões na tela ainda são da busca anterior. */
  stale: () => boolean;
  /** O `current(true)` desta busca, esperando (até 1,5 s) os cartões dela chegarem. Texto trocado no meio: null. */
  firstFor: (text: string) => Promise<Product | null>;
};

type Props = {
  text: string;
  /** Ctrl / Shift soltos sozinhos: categoria seguinte / anterior (mesmo gesto da lista de produtos). */
  step: { n: number; delta: number };
  /** Muda quando o catálogo é baixado de novo. */
  stamp: string | null;
  onPick: (p: Product) => void;
  /** Colunas escolhidas no PC (PDV › Colunas); sem elas, quantas couberem. Mais colunas, cartões menores. */
  columns?: number | null;
};

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
const fromCents = (p: Product) => p.unitCents + (p.requiresVariation && p.variations.length ? Math.min(...p.variations.map((v) => v.deltaCents)) : 0);

/**
 * O cartão se mede pela PRÓPRIA largura (container query), e não pelo número de colunas: mais colunas do que a tela
 * comporta (cabem 3, o PC pede 5) e a foto, o nome, a descrição e o preço diminuem juntos, aos poucos, até um mínimo
 * legível. Na largura de sempre (230 px ou mais) fica igual ao desenho original. Estreito, some a linha de código e
 * categoria; muito estreito, a foto vai para cima do nome, para o nome ter a largura toda.
 */
const CARD = {
  box: "@container",
  body: "flex h-full min-h-[clamp(60px,42cqw,96px)] items-center gap-[clamp(6px,5cqw,12px)] p-[clamp(6px,4.4cqw,10px)] @max-[135px]:flex-col @max-[135px]:items-stretch",
  art: "size-[clamp(30px,30cqw,70px)] text-[length:clamp(11px,8.6cqw,20px)] @max-[135px]:size-[clamp(26px,26cqw,40px)]",
  name: "line-clamp-2 hyphens-auto text-[length:clamp(11.5px,calc(4px_+_4.2cqw),13.5px)] @max-[135px]:line-clamp-3",
  meta: "@max-[170px]:hidden",
  price: "text-[length:clamp(12.5px,calc(5px_+_4.8cqw),16px)] @max-[135px]:text-[length:clamp(11px,15cqw,13px)]",
} as const;

const ProductGrid = forwardRef<ProductGridHandle, Props>(function ProductGrid({ text, step, stamp, onPick, columns: fixed }, ref) {
  const [category, setCategory] = useState<string | null>(null);
  const [data, setData] = useState<ProductPage | null>(null);
  /** A busca a que os cartões na tela pertencem: até a nova chegar, o Enter não lança o primeiro da anterior. */
  const [dataFor, setDataFor] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<number | null>(null);
  const seq = useRef(0);
  const loading = useRef(false);
  const grid = useRef<HTMLDivElement>(null);
  const cards = useRef<HTMLDivElement>(null);

  const load = useCallback(async (offset: number) => {
    const n = ++seq.current;
    loading.current = true;
    const r = await window.starchef.catalog.list({ text, category, offset, limit: PAGE }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (n !== seq.current) return; // resposta de uma busca antiga
    loading.current = false;
    setError(r.ok ? null : r.error);
    if (r.ok) setDataFor(`${category ?? ""}|${text}`);
    if (r.ok) setData((old) => (offset && old ? { ...r.data, items: [...old.items, ...r.data.items] } : r.data));
  }, [text, category]);
  // Outra busca ou categoria: a grade recomeça sem destaque. Catálogo relido: mantém onde estava.
  useEffect(() => { setHighlight(null); }, [text, category]);
  useEffect(() => { void load(0); }, [load, stamp]);

  const items = data?.items ?? [];
  const more = data !== null && items.length < data.total;
  const next = useCallback(() => { if (more && !loading.current) void load(items.length); }, [more, load, items.length]);
  // Tela grande: carrega até a grade ter o que rolar.
  useEffect(() => { const g = grid.current; if (g && g.scrollHeight <= g.clientHeight + 300) next(); });

  const cats = useRef<string[]>([]);
  cats.current = data?.categories ?? [];
  const seen = useRef(step.n);
  useEffect(() => {
    if (step.n === seen.current) return;
    seen.current = step.n;
    setCategory((now) => { const ids = [null, ...cats.current]; return ids[(Math.max(0, ids.indexOf(now)) + step.delta + ids.length) % ids.length] ?? null; });
  }, [step]);

  /** Colunas que a grade desenha agora (a mesma conta do CSS): é o passo de ↑ ↓. */
  const columns = () => {
    const el = cards.current;
    return el ? getComputedStyle(el).gridTemplateColumns.split(" ").filter(Boolean).length : 1;
  };
  const fresh = dataFor === `${category ?? ""}|${text}`;
  const state = useRef({ items, highlight, next, more, fresh, text });
  state.current = { items, highlight, next, more, fresh, text };
  useImperativeHandle(ref, () => ({
    stale: () => !state.current.fresh,
    firstFor: async (wanted) => {
      for (const until = Date.now() + 1500; !state.current.fresh && state.current.text === wanted && Date.now() < until;) await new Promise((ok) => setTimeout(ok, 25));
      const { items: list, highlight: at, fresh: ok, text: now } = state.current;
      return ok && now === wanted ? list[at ?? 0] ?? null : null;
    },
    move: (arrow) => {
      const { items: list, highlight: at, next: loadMore, more: hasMore } = state.current;
      const cols = columns();
      const to = moveHighlight(at, list.length, cols, arrow);
      setHighlight(to);
      // Chegou à última linha carregada: traz a próxima página, para o ↓ seguir.
      if (to !== null && hasMore && to >= list.length - cols) loadMore();
    },
    current: (orFirst = false) => {
      const { items: list, highlight: at, fresh: ok } = state.current;
      if (!ok) return null;
      return (at !== null ? list[at] : orFirst ? list[0] : undefined) ?? null;
    },
  }), []);
  useEffect(() => {
    if (highlight === null) return;
    cards.current?.querySelector<HTMLElement>(`[data-index="${highlight}"]`)?.scrollIntoView({ block: "nearest" });
  }, [highlight]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-product-grid>
      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5">
        <Chip active={category === null} onClick={() => setCategory(null)}>Todos</Chip>
        {data?.categories.map((c) => <Chip key={c} active={category === c} onClick={() => setCategory(c)}>{c}</Chip>)}
        <span className="num ml-auto shrink-0 pl-2 text-[12px] whitespace-nowrap text-muted">{data?.total ?? 0} {data?.total === 1 ? "produto" : "produtos"}</span>
      </div>
      <div ref={grid} className="min-h-0 flex-1 overflow-y-auto" onScroll={(e) => { const g = e.currentTarget; if (g.scrollHeight - g.scrollTop - g.clientHeight < 300) next(); }}>
        {error ? <Empty icon="pi pi-exclamation-triangle" title="Catálogo não carregado">{error}</Empty>
          : data && items.length === 0 ? (
            <Empty icon="pi pi-search" title={text || category ? "Nada encontrado" : "Nenhum produto"}>
              {text || category ? "Tente outro nome, código ou categoria." : "Cadastre produtos no StarChef para vender aqui."}
            </Empty>
          ) : (
            <div ref={cards} role="listbox" aria-label="Produtos" data-columns={fixed ?? "auto"} className={cx("grid auto-rows-fr gap-2", !fixed && "grid-cols-[repeat(auto-fill,minmax(min(230px,100%),1fr))]")}
              style={fixed ? { gridTemplateColumns: `repeat(${fixed}, minmax(0, 1fr))` } : undefined}>
              {items.map((p, i) => {
                const on = i === highlight;
                return (
                  <div key={p.id} role="option" aria-selected={on} data-index={i} data-product={p.code} title={p.description}
                    onMouseDown={(e) => e.preventDefault() /* o foco fica no campo de leitura */}
                    onClick={() => { setHighlight(i); onPick(p); }}
                    className={cx("min-w-0 cursor-pointer overflow-hidden rounded-[10px] border bg-card text-left transition select-none active:scale-[0.985]", CARD.box,
                      on ? "border-brand shadow-[0_0_0_3px_color-mix(in_srgb,var(--ring)_25%,transparent)]" : "border-line hover:border-brand hover:shadow-sm")}>
                    <span className={CARD.body}>
                    <span className={cx("grid shrink-0 place-items-center rounded-[10px] border font-extrabold", CARD.art,
                      on ? "border-brand bg-brand text-on-brand" : "border-brand-border bg-brand-subtle text-brand-text")}>{initials(p.description)}</span>
                    <span className="flex min-w-0 flex-1 flex-col gap-[3px] self-stretch">
                      <strong className={cx("leading-snug font-bold break-words text-strong", CARD.name)}>{p.description}</strong>
                      <small className={cx("truncate text-[11.5px] text-muted", CARD.meta)}>{[p.code && `#${p.code}`, p.category || "Sem categoria", p.sector].filter(Boolean).join(" · ")}</small>
                      <span className={cx("num mt-auto flex flex-wrap items-baseline gap-x-1 font-extrabold text-brand", CARD.price)}>
                        {p.requiresVariation && <small className="text-[11px] font-semibold whitespace-nowrap">a partir de</small>}
                        <Price cents={fromCents(p)} kg={p.unit === "KG"} />
                      </span>
                    </span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
      </div>
    </div>
  );
});

/** "R$ 6,50" sempre junto; só no cartão mais estreito o valor pode descer inteiro para a linha de baixo do "R$". */
function Price({ cents, kg }: { cents: number; kg: boolean }) {
  const [currency, ...value] = brl(cents).split(/\s/);
  return <span className="whitespace-nowrap @max-[135px]:whitespace-normal">{currency} <span className="whitespace-nowrap">{value.join(" ")}{kg && <small className="text-[11px] font-semibold"> / kg</small>}</span></span>;
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: string }) {
  return (
    <button type="button" tabIndex={-1} aria-pressed={active} onMouseDown={(e) => e.preventDefault()} onClick={onClick}
      className={cx("h-8 shrink-0 rounded-full border px-3.5 text-[12.5px] font-semibold whitespace-nowrap transition-colors",
        active ? "border-brand bg-brand text-on-brand" : "border-line bg-card text-body hover:border-line-strong hover:text-strong")}>
      {children}
    </button>
  );
}

/**
 * O teclado da grade: setas andam o destaque, Espaço (com o campo vazio) lança o destacado. Na fase de captura, antes
 * do roteador de atalhos. Uma janela flutuante aberta (escolhas, balança, senha) fica com o teclado; a página onde a
 * grade mora (a comanda) não conta.
 */
export function useGridKeys(state: { on: boolean; grid: RefObject<ProductGridHandle | null>; input: RefObject<HTMLInputElement | null>; pick: (p: Product) => void; say: (msg: string) => void }) {
  const live = useRef(state);
  live.current = state;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = live.current;
      if (!k.on || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing || document.querySelector("[data-dialog]:not([data-page])")) return;
      const el = document.activeElement;
      const field = k.input.current;
      const arrow = ARROWS[e.key];
      if (arrow) {
        if (isTextField(el) && el !== field) return;
        e.preventDefault();
        k.grid.current?.move(arrow);
      } else if (e.key === " ") {
        if (isTextField(el) && !(el === field && field?.value === "")) return; // espaço de um nome digitado
        e.preventDefault();
        if (e.repeat) return;
        const p = k.grid.current?.current();
        if (p) k.pick(p); else k.say("Use as setas para destacar um produto; o Espaço lança o destacado.");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

// memorizada: só redesenha quando o texto, a categoria ou o catálogo mudam
export default memo(ProductGrid);
