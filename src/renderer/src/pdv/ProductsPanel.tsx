/**
 * F7 — lista de produtos do catálogo local (desenho do STARRP): busca, categorias e tabela. Nada aqui entra na venda.
 * Quem tem "Gerenciar cardápio" (`canEdit`) edita nome e preço pelo botão da linha (vai direto ao StarChef).
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import type { Product, ProductPage } from "../../../shared/ipc.ts";
import { brl, parseMoney } from "../../../shared/money.ts";
import { Button, cx, Dialog, Empty, Input, Kbd, Table, Tag } from "../ui";

const PAGE = 100; // carrega mais ao rolar, até o último

export default function ProductsPanel({ input, stamp, text, setText, step, onClose, canEdit = false, say }: {
  input: RefObject<HTMLInputElement | null>;
  /** Muda quando o catálogo é baixado de novo. */
  stamp: string | null;
  text: string; setText: (text: string) => void; step: { n: number; delta: number }; onClose: () => void;
  canEdit?: boolean; say?: (tone: "success" | "danger", message: string) => void;
}) {
  const [editing, setEditing] = useState<Product | null>(null);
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
            <Table cols={[["Código"], ["Cód. barras", "hidden 2xl:table-cell"], ["Produto"], ["Categoria", "hidden xl:table-cell"], ["Un"], ["Preço", "text-right"], ...(canEdit ? [["", "w-0"] as [string, string]] : [])]}>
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
                  {canEdit && (
                    <td className="text-right whitespace-nowrap">
                      <Button size="sm" variant="ghost" icon="pi pi-pencil" aria-label={`Editar ${p.description}`} onClick={() => setEditing(p)}>Editar</Button>
                    </td>
                  )}
                </tr>
              ))}
            </Table>
          )}
      </div>
      <EditProduct product={editing} onClose={() => setEditing(null)} onSaved={(p) => { setEditing(null); say?.("success", `${p.description} salvo no StarChef.`); void load(0); }} />
    </section>
  );
}

/** Nome e preço de venda. Com promoção ativa no StarChef, o preço da venda continua o promocional. */
function EditProduct({ product, onClose, onSaved }: { product: Product | null; onClose: () => void; onSaved: (p: Product) => void }) {
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!product) return;
    setName(product.description);
    setPrice((product.unitCents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2 }));
    setError(null);
  }, [product]);
  const save = async () => {
    if (!product || busy) return;
    const cents = parseMoney(price);
    if (cents === null) return setError("Informe um preço válido.");
    if (name.trim().length < 2) return setError("Informe o nome do produto.");
    setBusy(true); setError(null);
    const r = await window.starchef.catalog.update(product.id, { name: name.trim(), priceCents: cents }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    if (!r.ok) return setError(r.error);
    onSaved(r.data);
  };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); void save(); } };
  return (
    <Dialog open={product !== null} title="Editar produto" onClose={onClose} width={440}
      footer={<><Button variant="secondary" onClick={onClose}>Voltar <Kbd>Esc</Kbd></Button>
        <Button loading={busy} onClick={() => void save()}>Salvar no StarChef <Kbd>Enter</Kbd></Button></>}>
      <div className="flex flex-col gap-3">
        <p className="text-[12.5px] text-muted">Código {product?.code || "—"}{product?.ean ? ` · barras ${product.ean}` : ""}. Salva direto no StarChef e vale em todos os terminais na próxima sincronização.</p>
        <label className="flex flex-col gap-1"><span className="label">Nome</span>
          <Input autoFocus aria-label="Nome do produto" value={name} maxLength={180} autoComplete="off" onChange={(e) => { setName(e.target.value); setError(null); }} onKeyDown={onEnter} /></label>
        <label className="flex flex-col gap-1"><span className="label">Preço de venda (R$){product?.unit === "KG" ? " por kg" : ""}</span>
          <Input aria-label="Preço de venda" value={price} inputMode="decimal" autoComplete="off" className="num" onChange={(e) => { setPrice(e.target.value); setError(null); }} onKeyDown={onEnter} /></label>
        {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
      </div>
    </Dialog>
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
