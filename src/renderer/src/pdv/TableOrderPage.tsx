/**
 * O pedido da mesa (sem comanda), no mesmo formato da comanda aberta: os produtos em cartões à esquerda e, na barra
 * lateral, a mesa com as pessoas sentadas (as cadeiras se preenchem), os itens, Enviar à cozinha e Ir para pagamento.
 * Tudo grava neste terminal primeiro e vai ao StarChef pela fila: funciona sem internet.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import type { Product, TableOrderView } from "../../../shared/ipc.ts";
import { brl, formatQty, parseQty } from "../../../shared/money.ts";
import { configure, type ItemOptions, netOf, type SaleItem } from "../../../shared/sale.ts";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { useStable } from "../lib/stable.ts";
import { Button, cx, Dialog, Empty, Input, Kbd, Tag } from "../ui";
import { ApprovalDialog } from "./Dialogs.tsx";
import { OptionsDialog } from "./OptionsDialog.tsx";
import ProductGrid, { type ProductGridHandle, useGridKeys } from "./ProductGrid.tsx";
import { WeighDialog } from "./WeighDialog.tsx";

type Answer<T> = { ok: true; data: T } | { ok: false; error: string };
type Props = {
  view: TableOrderView | null; stamp: string | null;
  onView: (v: TableOrderView) => void;
  /** Leva a conta para a venda do PDV e abre o pagamento. Devolve o erro, ou null. */
  onPay: (tableId: string) => Promise<string | null>;
  onBack: () => void;
};
const HAS_LETTER = /[a-zà-ú]/i;
const NO_STEP = { n: 0, delta: 0 };
const MAX_CHAIRS = 12;

/** As cadeiras da mesa: uma por lugar, preenchidas pelas pessoas sentadas (gente além dos lugares aparece como +N). */
export function Chairs({ capacity, guests, size = "sm" }: { capacity: number; guests: number; size?: "sm" | "md" }) {
  const n = Math.min(Math.max(capacity, guests, 1), MAX_CHAIRS);
  const dot = size === "md" ? "size-3.5" : "size-2.5";
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-chairs={`${Math.min(guests, n)}/${capacity}`} title={`${guests} de ${capacity} lugares`}>
      {Array.from({ length: n }, (_, i) => <span key={i} className={cx(dot, "rounded-full border", i < guests ? "border-secondary-hover bg-secondary" : i < capacity ? "border-line-strong bg-card" : "border-dashed border-line-strong")} />)}
      {guests > n && <small className="text-[11px] font-bold text-secondary-text">+{guests - n}</small>}
    </span>
  );
}

/** O diálogo padrão de "Cancelar item" (o mesmo da venda): motivo obrigatório, sem senha. Mesa e comanda. */
export function VoidItemDialog({ item, onConfirm, onClose }: { item: { description: string; qtyMilli: number; unit: "UN" | "KG"; totalCents: number } | null; onConfirm: (reason: string) => Promise<string | null>; onClose: () => void }) {
  return (
    <ApprovalDialog open={item !== null} title="Cancelar item" purpose="cancel-item" detail={item?.description} reason password={false} danger confirmLabel="Cancelar item" onClose={onClose}
      message={item && <><strong className="text-strong">{item.description}</strong> — {formatQty(item.qtyMilli, item.unit)}{item.unit === "KG" ? " kg" : " ×"} {brl(item.totalCents)}</>}
      onApproved={(_grant, reason) => onConfirm(reason)} />
  );
}

export function TableOrderPage({ view, stamp, onView, onPay, onBack }: Props) {
  const [product, setProduct] = useState("");
  const [qty, setQty] = useState("");
  const [choosing, setChoosing] = useState<Product | null>(null);
  const [weighing, setWeighing] = useState<{ product: Product; options: ItemOptions | null } | null>(null);
  const weighed = useMemo(() => (weighing?.options ? { ...weighing.product, ...configure(weighing.product, weighing.options) } : weighing?.product ?? null), [weighing]);
  const [noting, setNoting] = useState<{ item: SaleItem; text: string } | null>(null);
  // A balança não respondeu e o operador vai digitar o peso: o produto (e a variação) escolhido espera o Enter.
  const [manual, setManual] = useState<{ product: Product; options: ItemOptions | null } | null>(null);
  const [voiding, setVoiding] = useState<SaleItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const productInput = useRef<HTMLInputElement>(null);
  const qtyInput = useRef<HTMLInputElement>(null);
  const grid = useRef<ProductGridHandle>(null);
  const working = useRef(false);
  const launchedAt = useRef(0);
  const open = view !== null;
  const pickRef = useRef<(p: Product) => void>(() => undefined); // a grade chama o de agora (definido depois do retorno antecipado)
  useGridKeys({ on: !!view && !view.charging && !voiding && !noting && !choosing && !weighing, grid, input: productInput, pick: (p) => pickRef.current(p), say: setNote });

  useEffect(() => { setProduct(""); setQty(""); setError(null); setNote(null); setVoiding(null); setNoting(null); setChoosing(null); setWeighing(null); setManual(null); }, [view?.table.id]);
  // O garçom lançou ou cancelou nesta mesa (ou outro caixa a cobrou): a conta na tela acompanha.
  const shown = useRef(view);
  shown.current = view;
  const follow = !!view?.saved && !view.charging && !busy && !voiding && !noting && !choosing && !weighing;
  useEffect(() => (follow ? window.starchef.orders.onChange(() => {
    const id = shown.current?.table.id;
    if (id) void window.starchef.tables.open(id).then((r) => { if (r.ok && shown.current?.table.id === id) onView(r.data); }, () => undefined);
  }) : undefined), [follow, onView]);

  const run = async <T,>(p: Promise<Answer<T>>, done?: (d: T) => string | null): Promise<T | null> => {
    setBusy(true); setError(null);
    const r = await p.catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    if (!r.ok) { setError(r.error); return null; }
    const m = done?.(r.data);
    if (m) setNote(m);
    return r.data;
  };
  const act = async (p: Promise<Answer<TableOrderView>>, done?: string) => { const v = await run(p, () => done ?? null); if (v) onView(v); return v; };

  // Enter dado com a busca anterior ainda andando: fica guardado e roda em seguida, com o texto novo (antes era descartado).
  const pendingEnter = useRef(false);
  const [queued, setQueued] = useState(0);
  const submitLatest = useRef<() => Promise<void>>(async () => {});
  useEffect(() => { if (queued) void submitLatest.current(); }, [queued]);
  /** O texto do campo agora (a busca de um nome espera os cartões: o operador pode ter digitado outro no meio). */
  const typed = useRef(product);
  typed.current = product;
  // O mesmo `onPick` sempre (a grade é memo); antes do retorno sem mesa, como todo hook.
  const onCard = useStable((p: Product) => void once(() => choose(p)));
  if (!view) return <Dialog open={false} title="Mesa" onClose={onBack}>{null}</Dialog>;
  const id = view.table.id, sale = view.sale, items = sale.items.filter((i) => !i.cancelled);
  const sentQty = (i: SaleItem) => sale.kitchen?.[i.id] ?? 0;
  const unsent = items.filter((i) => i.productId && sentQty(i) < i.qtyMilli).length;
  const total = items.reduce((a, i) => a + netOf(i), 0);
  const locked = view.charging;

  const launch = async (p: Product, options: ItemOptions | null, grams?: number) => {
    if (grams === undefined && p.unit === "KG" && !qty.trim()) return setWeighing({ product: p, options });
    const q = grams ?? (qty.trim() ? parseQty(qty) : 1000);
    if (!q) return setError("Quantidade inválida.");
    if (await act(window.starchef.tables.launch(id, { productId: p.id, qtyMilli: q, options }), `${p.description} lançado na mesa.`)) { setProduct(""); setQty(""); }
    launchedAt.current = Date.now();
  };
  const choose = async (p: Product) => { if (p.requiresVariation && p.variations.length) setChoosing(p); else await launch(p, null); };
  const once = async (fn: () => Promise<unknown>) => {
    if (working.current || choosing || weighing || locked) return;
    working.current = true;
    try { await fn(); } finally { working.current = false; }
  };
  const submitProduct = async () => {
    if (choosing || weighing || locked) return;
    if (working.current) { pendingEnter.current = true; return; }
    await once(findAndLaunch);
    // depois de redesenhar (efeito abaixo): o campo já limpo pelo lançamento não lança de novo
    if (pendingEnter.current) { pendingEnter.current = false; setQueued((n) => n + 1); }
  };
  submitLatest.current = submitProduct;
  const findAndLaunch = async () => {
    if (manual && qty.trim()) {
      const g = parseQty(qty);
      if (!g) return setError("Peso inválido.");
      setManual(null);
      return launch(manual.product, manual.options, g);
    }
    const code = product.trim();
    if (!code) return;
    const shown = HAS_LETTER.test(code) ? await grid.current?.firstFor(code) : null;
    if (typed.current.trim() !== code) return; // trocou o texto no meio: esta busca não vale mais (nem o "não encontrado")
    if (shown) return choose(shown);
    let p = await run(window.starchef.catalog.find(code));
    if (!p) {
      if (typed.current.trim() !== code) return;
      const found = (await run(window.starchef.catalog.search(code))) ?? [];
      if (typed.current.trim() !== code) return;
      if (found.length !== 1) return setError(found.length ? "Mais de um produto: digite o código." : "Produto não encontrado.");
      p = found[0]!;
    }
    await choose(p);
  };
  const pay = async () => {
    if (items.length === 0) return setError("A mesa ainda não tem consumo.");
    setBusy(true); setError(null);
    const e = await onPay(id);
    setBusy(false);
    if (e) setError(e);
  };
  const enter = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (product.trim() || qty.trim()) return void submitProduct();
    if (e.repeat || working.current || Date.now() - launchedAt.current < 700) return;
    void pay();
  };
  const guests = (n: number) => void act(window.starchef.tables.guests(id, Math.max(0, Math.min(99, n))));
  const kitchen = async () => {
    const d = await run(window.starchef.tables.kitchen(id), (x) => (x.printed ? "Enviado à cozinha e impresso nas impressoras dos setores." : "Enviado à cozinha: o StarChef imprime (nenhuma impressora do setor ao alcance deste terminal)."));
    if (d) onView(d.view);
  };
  const saveNote = async () => {
    if (!noting) return;
    const { item, text } = noting;
    setNoting(null);
    await act(window.starchef.tables.note(id, item.id, text), "Observação salva.");
    setTimeout(() => productInput.current?.focus());
  };
  const release = async () => { if (await run(window.starchef.tables.release(id))) onBack(); };
  pickRef.current = (p) => void once(() => choose(p));

  return (
    <>
      <Dialog open={open} title={`Mesa ${view.table.number}`} scan={voiding ? undefined : "allow"} width={1100}
        onClose={weighing ? () => setWeighing(null) : choosing ? () => setChoosing(null) : noting ? () => setNoting(null) : voiding ? () => setVoiding(null) : onBack}
        page={{ full: true, hint: "Pedido da mesa, sem comanda: escolha os produtos, ajuste as pessoas, envie à cozinha e cobre. Funciona sem internet." }}>
        <div className="flex min-h-0 flex-1" data-table-order={view.table.number}>
          <div className="flex min-w-0 flex-1 flex-col gap-2 p-3">
            <div className="grid shrink-0 grid-cols-[1fr_90px_auto] gap-2">
              <Input ref={productInput} autoFocus data-search aria-label="Produto da mesa" disabled={locked} placeholder="Código, nome ou leitor — filtra os cartões" value={product} autoComplete="off" onChange={(e) => { setProduct(e.target.value); setManual(null); }} onKeyDown={enter} />
              <Input ref={qtyInput} aria-label="Quantidade da mesa" disabled={locked} placeholder="Qtd / kg" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} onKeyDown={enter} />
              <Button loading={busy} disabled={locked} onClick={() => void submitProduct()}>Lançar</Button>
            </div>
            <ProductGrid ref={grid} text={product.trim()} step={NO_STEP} stamp={stamp} onPick={onCard} />
          </div>
          <aside aria-label="Itens da mesa" className="flex w-[340px] shrink-0 flex-col border-l border-line bg-sunken/40 xl:w-[400px]">
            <div className="flex shrink-0 flex-col gap-2 border-b border-line-subtle px-3 py-2.5">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1"><span className="eyebrow block">{view.table.sector || "Mesa"}</span><strong className="num text-[22px] leading-none font-black text-strong">Mesa {view.table.number}</strong></span>
                {view.offline && <Tag tone="warning">Sem conexão</Tag>}
                {locked ? <Tag tone="brand">No pagamento</Tag> : <Tag tone={view.saved ? "secondary" : "neutral"}>{view.saved ? "Ocupada" : "Livre"}</Tag>}
              </div>
              <div className="flex items-center gap-2" data-guests={view.guests}>
                <span className="text-[12.5px] font-semibold text-muted">Pessoas</span>
                <button type="button" aria-label="Menos uma pessoa" disabled={locked || busy || view.guests === 0} onClick={() => guests(view.guests - 1)} className="grid size-8 place-items-center rounded-lg border border-line-strong bg-card text-strong hover:border-secondary disabled:opacity-40"><i className="pi pi-minus" /></button>
                <strong className="num w-7 text-center text-[20px] text-strong" aria-live="polite">{view.guests}</strong>
                <button type="button" aria-label="Mais uma pessoa" disabled={locked || busy || view.guests >= 99} onClick={() => guests(view.guests + 1)} className="grid size-8 place-items-center rounded-lg border border-line-strong bg-card text-strong hover:border-secondary disabled:opacity-40"><i className="pi pi-plus" /></button>
                <span className="ml-auto"><Chairs capacity={view.table.capacity} guests={view.guests} size="md" /></span>
              </div>
            </div>
            {items.length === 0 ? <div className="m-auto"><Empty icon="pi pi-table" title="Mesa sem consumo">Escolha os produtos ao lado: clique, ou use as setas e o Espaço.</Empty></div> : (
              <ul className="min-h-0 flex-1 overflow-y-auto p-2">
                {items.map((i) => {
                  const sent = sentQty(i) > 0, text = i.options?.note ?? "";
                  return (
                    <li key={i.id} data-table-item={i.description} className="mb-1 flex items-start gap-2 rounded-lg border border-line-subtle bg-card px-2.5 py-2 text-[13px]">
                      <span className="min-w-0 flex-1">
                        <span className="flex items-start gap-2"><span className="min-w-0 flex-1 font-semibold text-strong">{i.description}</span><span className="num shrink-0 font-bold text-strong">{brl(netOf(i))}</span></span>
                        {noting?.item.id === i.id ? (
                          <Input autoFocus className="mt-1 h-8" aria-label={`Observação de ${i.description}`} placeholder="Ex.: sem cebola — Enter salva" value={noting.text} maxLength={500}
                            onChange={(e) => setNoting({ item: i, text: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void saveNote(); } }} />
                        ) : text && <small className="block text-muted"><i className="pi pi-comment mr-1 text-[11px]" />{text}</small>}
                        <span className="mt-1 flex flex-wrap items-center gap-1">
                          <span className="num mr-1 text-[12px] text-muted">{formatQty(i.qtyMilli, i.unit)}{i.unit === "KG" ? " kg" : " un"}</span>
                          <Tag tone={sent ? "success" : "warning"}>{sent ? "Cozinha" : "Não enviado"}</Tag>
                          {!sent && !locked && <button type="button" aria-label={`Observação de ${i.description}`} title="Observação (só antes de ir para a cozinha)" onClick={() => setNoting(noting?.item.id === i.id ? null : { item: i, text })}
                            className="ml-auto inline-grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-strong"><i className="pi pi-pencil" /></button>}
                          {!locked && <button type="button" aria-label={`Cancelar ${i.description}`} title={sent ? "Cancelar item (já está na cozinha: sai o cupom de cancelamento)" : "Cancelar item"} onClick={() => setVoiding(i)}
                            className={cx(sent && "ml-auto", "inline-grid size-7 place-items-center rounded-md text-muted hover:bg-danger-subtle hover:text-danger-text")}><i className="pi pi-trash" /></button>}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="flex shrink-0 flex-col gap-2 border-t border-line-subtle p-3">
              {locked && <p className="text-[12px] font-semibold text-brand-text">A conta desta mesa está no pagamento (tela de venda). Conclua lá, ou use Voltar à mesa.</p>}
              {view.offline && <p className="text-[12px] font-semibold text-warning-text">Sem conexão: dá para lançar, mandar à cozinha (impresso aqui) e cobrar. O StarChef recebe quando a conexão voltar.</p>}
              {note && !error && <p className="text-[12.5px] font-semibold text-success-text">{note}</p>}
              {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
              <div className="flex items-baseline justify-between rounded-lg bg-card px-3 py-2">
                <span className="text-[12.5px] text-muted">{items.length} {items.length === 1 ? "item" : "itens"}{view.guests > 1 && total > 0 && ` · ${brl(Math.ceil(total / view.guests))} por pessoa`}</span>
                <strong className="num text-[22px] font-extrabold text-strong">{brl(total)}</strong>
              </div>
              <Button variant="secondary" icon="pi pi-send" data-action="send-to-kitchen" title="Imprime nas impressoras de cada setor (também sem internet)" disabled={locked || unsent === 0} loading={busy} onClick={() => void kitchen()}>
                Enviar à cozinha{unsent > 0 && ` (${unsent})`} <Kbd className="text-inherit">{keyOf("send-to-kitchen")}</Kbd>
              </Button>
              <span className="grid grid-cols-[auto_1fr] gap-2">
                <Button variant="ghost" icon="pi pi-sign-out" title="Mesa aberta por engano, sem consumo: fica livre" disabled={locked || items.length > 0 || !view.saved} onClick={() => void release()}>Liberar mesa</Button>
                <Button variant="success" icon="pi pi-wallet" data-action="table-pay" disabled={locked || items.length === 0} loading={busy} onClick={() => void pay()}>Ir para pagamento</Button>
              </span>
            </div>
          </aside>
        </div>
      </Dialog>
      <VoidItemDialog item={voiding && { description: voiding.description, qtyMilli: voiding.qtyMilli, unit: voiding.unit, totalCents: netOf(voiding) }} onClose={() => setVoiding(null)}
        onConfirm={async (reason) => {
          if (!voiding) return null;
          const i = voiding, sent = sentQty(i) > 0;
          const r = await window.starchef.tables.voidItem(id, i.id, { reason, cashPassword: "" }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
          if (!r.ok) return r.error;
          onView(r.data);
          setNote(sent ? `${i.description} cancelado: o setor recebe o cupom de cancelamento.` : `${i.description} cancelado: ${reason}.`);
          return null;
        }} />
      <OptionsDialog product={choosing} initial={null} onClose={() => setChoosing(null)} onConfirm={(o) => { const p = choosing!; setChoosing(null); void launch(p, o); }} />
      <WeighDialog product={weighed} base={weighing?.product ?? null} onClose={() => setWeighing(null)} onWeight={(p, grams) => void launch(p, weighing?.options ?? null, grams)}
        onManual={() => { if (weighing) setManual(weighing); setWeighing(null); setNote(`Digite o peso de ${weighing?.product.description ?? "produto"} em kg e tecle Enter.`); setTimeout(() => qtyInput.current?.focus()); }} />
    </>
  );
}
