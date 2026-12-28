/**
 * F4 comandas e F3 mesas — uma página para cada: consultar, lançar, mandar à cozinha, mudar de mesa e cobrar na venda
 * atual (parte ou tudo). A comanda aberta é uma tela de venda: os produtos em cartões (em qualquer layout da loja) e, na
 * barra lateral, os itens da comanda com Enviar à cozinha e Ir para pagamento.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Command, CommandItem, Product, Table as StoreTable, TableOrderView } from "../../../shared/ipc.ts";
import { brl, formatQty, parseQty } from "../../../shared/money.ts";
import { configure, type ItemOptions } from "../../../shared/sale.ts";
import { Button, cx, Dialog, Empty, Input, Kbd, Tag } from "../ui";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { useStable } from "../lib/stable.ts";
import { CommandLinesDialog } from "./CommandLinesDialog.tsx";
import { OptionsDialog } from "./OptionsDialog.tsx";
import ProductGrid, { type ProductGridHandle, useGridKeys } from "./ProductGrid.tsx";
import { TableOrderPage, VoidItemDialog } from "./TableOrderPage.tsx";
import { WeighDialog } from "./WeighDialog.tsx";

type Props = {
  open: boolean; start: "commands" | "tables"; taken: ReadonlySet<string>;
  /** Muda quando o catálogo é baixado de novo (a grade relê). */
  stamp: string | null;
  onCharge: (command: Command, items: CommandItem[]) => string | null;
  /** Depois de levar os itens para a venda: abrir o pagamento. */
  onPay: () => void;
  /** Pedido de mesa: a conta vai para a venda e abre o pagamento. Devolve o erro, ou null. */
  onTablePay: (tableId: string) => Promise<string | null>;
  onClose: () => void;
};
const HAS_LETTER = /[a-zà-ú]/i;
const NO_STEP = { n: 0, delta: 0 };
/** Mesa 2 antes da 10. */
const byNumber = (t: StoreTable[]) => [...t].sort((a, b) => a.number.localeCompare(b.number, "pt-BR", { numeric: true }));
type Answer<T> = { ok: true; data: T } | { ok: false; error: string };

/** Cartão em forma de comanda de papel: picote em cima, número grande, consumo embaixo. */
function CommandCard({ c, onOpen }: { c: Command; onOpen: () => void }) {
  return (
    <div role="button" tabIndex={0} data-command={c.number} data-copy onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) { e.preventDefault(); onOpen(); } }}
      className={cx("group relative flex min-h-[132px] cursor-pointer flex-col overflow-hidden rounded-[10px] border-2 bg-card text-left text-[13px] shadow-sm transition hover:-translate-y-0.5 hover:shadow-md focus:outline-2 focus:outline-brand",
        c.occupied ? "border-secondary" : "border-line-strong")}>
      <span className={cx("flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-bold tracking-wide uppercase", c.occupied ? "bg-secondary text-on-secondary" : "bg-sunken text-muted")}>
        <i className="pi pi-book text-[12px]" /> Comanda <span className="ml-auto">{c.occupied ? "Em uso" : "Livre"}</span>
      </span>
      <span className="flex flex-1 flex-col px-3 pt-2 pb-2.5">
        <strong className="num text-[30px] leading-none font-black text-strong">{c.number}</strong>
        <span className="mt-1 truncate text-[12px] text-muted">{[c.table && `Mesa ${c.table}`, c.customer].filter(Boolean).join(" · ") || (c.occupied ? "Balcão" : "Disponível")}</span>
        <span className="mt-auto border-t-2 border-dotted border-line-strong pt-1.5">
          {c.occupied ? <span className="flex items-baseline justify-between gap-1"><small className="text-[12px] text-muted">{c.items} {c.items === 1 ? "item" : "itens"}</small><span className="num text-[17px] font-extrabold text-secondary-text">{brl(c.totalCents)}</span></span>
            : <small className="text-[12px] text-subtle">Sem consumo</small>}
        </span>
      </span>
    </div>
  );
}

const busyTable = (m: StoreTable) => m.commands.length > 0 || m.order !== null;

/**
 * Cartão em forma de mesa: o tampo com uma cadeira por lugar em volta, preenchidas pelas pessoas sentadas. A mesa com
 * comanda abre a comanda; a livre ou com pedido de mesa abre o pedido da mesa (sem comanda).
 */
function TableCard({ m, onOpen, onTable, children }: { m: StoreTable; onOpen: (commandId: string) => void; onTable: () => void; children?: React.ReactNode }) {
  const busy = busyTable(m), guests = m.order?.guests ?? 0, seats = Math.min(Math.max(m.capacity, guests, 1), 12);
  const total = m.commands.reduce((a, c) => a + c.totalCents, 0) + (m.order?.totalCents ?? 0);
  const row = (from: number, n: number) => (
    <span className="flex justify-center gap-1.5">
      {Array.from({ length: n }, (_, k) => from + k).map((i) => <span key={i} className={cx("h-2.5 w-5 rounded-full", i < guests ? "bg-secondary" : i < m.capacity ? (busy ? "bg-secondary/30" : "bg-line-strong") : "border border-dashed border-line-strong")} />)}
    </span>
  );
  const top = Math.ceil(seats / 2);
  const open = () => (m.commands.length ? onOpen(m.commands[0]!.id) : onTable());
  return (
    <div data-table={m.number} data-copy className={cx("flex flex-col gap-2 rounded-[12px] border-2 bg-card p-3 text-[13px] shadow-sm", busy ? "border-secondary" : "border-line-strong")}>
      <div className="flex items-center justify-between gap-2"><span className="eyebrow truncate">{m.sector || "Salão"}</span><Tag tone={m.order?.charging ? "brand" : busy ? "secondary" : "neutral"}>{m.order?.charging ? "No pagamento" : busy ? "Ocupada" : "Livre"}</Tag></div>
      <div className="mx-auto my-1 flex w-[150px] flex-col gap-1.5" data-seats={`${Math.min(guests, seats)}/${m.capacity}`}>
        {row(0, top)}
        <button type="button" onClick={open} title={m.commands.length ? "Abrir a comanda da mesa" : busy ? "Abrir o pedido da mesa" : "Abrir a mesa: lançar sem comanda"}
          className={cx("grid h-[60px] place-items-center rounded-xl border-2 text-center transition-transform hover:-translate-y-0.5", busy ? "border-secondary-hover bg-secondary text-on-secondary" : "border-line-strong bg-sunken text-strong hover:border-secondary")}>
          <span><small className="block text-[10px] font-bold tracking-wide uppercase opacity-80">Mesa</small><strong className="num text-[22px] leading-none font-black">{m.number}</strong></span>
        </button>
        {row(top, seats - top)}
      </div>
      {m.commands.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap gap-1">{m.commands.map((c) => <button key={c.id} type="button" onClick={() => onOpen(c.id)} className="rounded-md border border-secondary-border bg-secondary-subtle px-2 py-0.5 text-[12px] font-bold text-secondary-text hover:border-secondary">Comanda {c.number}</button>)}</div>
          <div className="flex items-baseline justify-between"><small className="text-muted">{m.commands.length} {m.commands.length === 1 ? "comanda" : "comandas"}</small><strong className="num text-[16px] text-secondary-text">{brl(total)}</strong></div>
        </div>
      ) : m.order ? (
        <div className="flex items-baseline justify-between gap-2">
          <small className="text-muted">{guests} {guests === 1 ? "pessoa" : "pessoas"} · {m.capacity} lugares{!m.order.here && " · outro terminal"}</small>
          <strong className="num text-[16px] text-secondary-text">{brl(total)}</strong>
        </div>
      ) : <small className="text-center text-subtle">{m.capacity} lugares · livre</small>}
      {children && <div className="flex justify-end gap-1.5">{children}</div>}
    </div>
  );
}

export function CommandsDialog({ open, start, taken, stamp, onCharge, onPay, onTablePay, onClose }: Props) {
  const [table, setTable] = useState<TableOrderView | null>(null);
  const [tab, setTab] = useState<"commands" | "tables">("commands");
  const [list, setList] = useState<Command[]>([]);
  const [show, setShow] = useState<"all" | "busy" | "free">("all");
  const [tables, setTables] = useState<StoreTable[]>([]);
  const [moving, setMoving] = useState<StoreTable | null>(null);
  const [text, setText] = useState("");
  const [current, setCurrent] = useState<{ command: Command; items: CommandItem[] } | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [product, setProduct] = useState("");
  const [qty, setQty] = useState(""); // vazio: 1 unidade, ou pesar o produto por kg
  const [choosing, setChoosing] = useState<Product | null>(null);
  const [weighing, setWeighing] = useState<{ product: Product; options: ItemOptions | null } | null>(null);
  // A balança não respondeu e o operador vai digitar o peso: o produto (e a variação) escolhido espera o Enter.
  const [manual, setManual] = useState<{ product: Product; options: ItemOptions | null } | null>(null);
  const weighed = useMemo(() => (weighing?.options ? { ...weighing.product, ...configure(weighing.product, weighing.options) } : weighing?.product ?? null), [weighing]);
  const qtyInput = useRef<HTMLInputElement>(null);
  const productInput = useRef<HTMLInputElement>(null);
  const grid = useRef<ProductGridHandle>(null);
  const working = useRef(false); // Enter repetido não lança duas vezes
  const launchedAt = useRef(0); // Enter dobrado do leitor, logo depois de lançar, não abre o pagamento
  const [voiding, setVoiding] = useState<CommandItem | null>(null);
  const [noting, setNoting] = useState<{ item: CommandItem; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [linesOpen, setLinesOpen] = useState(false); // "Linhas da comanda" da pesagem (como no PDV antigo)
  const seq = useRef(0); // resposta de uma consulta antiga da lista não sobrescreve a atual
  // A comanda aberta tem o seu: a lista que relê por um aviso da rede no meio da abertura descartava a comanda (Enter sem efeito)
  const cmdSeq = useRef(0);

  const call = useCallback(async <T,>(p: Promise<Answer<T>>): Promise<T | null> => {
    setBusy(true);
    setError(null);
    const r = await p.catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    if (r.ok) return r.data;
    setError(r.error);
    return null;
  }, []);
  const loadList = useCallback(async () => {
    const n = ++seq.current;
    const d = await call(window.starchef.commands.list({}));
    if (d && n === seq.current) setList(d);
  }, [call]);
  const loadTables = useCallback(async () => {
    const n = ++seq.current;
    const d = await call(window.starchef.commands.tables());
    if (d && n === seq.current) setTables(byNumber(d));
  }, [call]);
  const marks = useRef({ current, picked });
  marks.current = { current, picked };
  /** `quiet`: releitura por aviso da rede — sem "ocupado" e sem apagar a mensagem de erro que o operador está lendo. */
  const openCommand = useCallback(async (id: string, quiet = false) => {
    const n = ++cmdSeq.current;
    const d = quiet
      ? await window.starchef.commands.items(id).then((r) => (r.ok ? r.data : null), () => null)
      : await call(window.starchef.commands.items(id));
    if (!d || n !== cmdSeq.current) return;
    if (quiet && marks.current.current?.command.id !== id) return; // o operador já saiu dela
    // Relida depois de lançar, anotar ou cancelar: o que o operador desmarcou (a conta é de outra pessoa) segue desmarcado.
    const { current: before, picked: marked } = marks.current;
    const off = new Set(before?.command.id === id ? before.items.filter((i) => i.chargeable && !marked.has(i.id)).map((i) => i.id) : []);
    setCurrent(d);
    setPicked(new Set(d.items.filter((i) => i.chargeable && !off.has(i.id)).map((i) => i.id)));
  }, [call]);
  // Fechou: a comanda aberta sai junto e as leituras a caminho não valem mais. Senão a próxima abertura (F3, F4) mostrava
  // por um instante a comanda de antes, com a releitura dela ligada aos avisos da rede.
  useEffect(() => { if (!open) { cmdSeq.current++; setCurrent(null); setTable(null); } }, [open]);
  useEffect(() => {
    if (!open) return;
    setTab(start); setCurrent(null); setTable(null); setText(""); setNote(null); setError(null); setMoving(null); setVoiding(null); setWeighing(null); setManual(null); setChoosing(null); setNoting(null); setProduct(""); setQty("");
    if (start === "tables") void loadTables(); else void loadList();
  }, [open, start, loadList, loadTables]);

  // Comanda lançada ou cobrada em outro lugar: a lista ou o mapa de mesas relê na hora (a comanda aberta fica como está).
  useEffect(() => (open && !current && !table ? window.starchef.orders.onChange(() => void (tab === "tables" ? loadTables() : loadList())) : undefined), [open, current, table, tab, loadList, loadTables]);
  // A comanda aberta travada pela rede (item de outro caixa a caminho do StarChef, reserva, cobrança em outro caixa)
  // relê sozinha a cada aviso: o aviso some quando o item chega, sem o operador sair e entrar de novo.
  const stuck = current && (current.command.hold || current.command.lan) ? current.command.id : null;
  useEffect(() => (open && stuck ? window.starchef.orders.onChange(() => void openCommand(stuck, true)) : undefined), [open, stuck, openCommand]);

  const find = async () => {
    const c = await call(window.starchef.commands.find(text));
    if (c) { setText(""); await openCommand(c.id); }
  };
  const launch = async (p: Product, options: ItemOptions | null, grams?: number) => {
    if (grams === undefined && p.unit === "KG" && !qty.trim()) return setWeighing({ product: p, options });
    const q = grams ?? (qty.trim() ? parseQty(qty) : 1000);
    if (!q || !current) return setError("Quantidade inválida.");
    if (await act(window.starchef.commands.launch(current.command.id, { productId: p.id, qtyMilli: q, options }), () => `${p.description} lançado.`)) { setProduct(""); setQty(""); }
    launchedAt.current = Date.now();
  };
  // Enter dado com a busca anterior ainda andando (operador rápido, PC ocupado): fica guardado e roda em seguida, com o
  // texto novo. Antes era descartado em silêncio e o produto digitado não entrava.
  const pendingEnter = useRef(false);
  const [queued, setQueued] = useState(0);
  const submitProduct = async () => {
    if (choosing || weighing) return;
    if (working.current) { pendingEnter.current = true; return; }
    working.current = true;
    try { await findAndLaunch(); } finally {
      working.current = false;
      // depois de redesenhar (efeito abaixo): o campo já limpo pelo lançamento não lança de novo
      if (pendingEnter.current) { pendingEnter.current = false; setQueued((n) => n + 1); }
    }
  };
  const submitLatest = useRef(submitProduct);
  submitLatest.current = submitProduct;
  useEffect(() => { if (queued) void submitLatest.current(); }, [queued]);
  /** O texto do campo agora (a busca de um nome espera os cartões: o operador pode ter digitado outro no meio). */
  const typed = useRef(product);
  typed.current = product;
  const findAndLaunch = async () => {
    if (manual && qty.trim()) {
      const g = parseQty(qty);
      if (!g) return setError("Peso inválido.");
      setManual(null);
      return launch(manual.product, manual.options, g);
    }
    const code = product.trim();
    if (!code) return;
    const shown = HAS_LETTER.test(code) ? await grid.current?.firstFor(code) : null; // um nome: o destacado da grade, ou o primeiro achado
    if (typed.current.trim() !== code) return; // trocou o texto no meio: esta busca não vale mais (nem o "não encontrado")
    if (shown) return choose(shown);
    let p = await call(window.starchef.catalog.find(code));
    if (!p) {
      if (typed.current.trim() !== code) return;
      const found = (await call(window.starchef.catalog.search(code))) ?? [];
      if (typed.current.trim() !== code) return;
      if (found.length !== 1) return setError(found.length ? "Mais de um produto: digite o código." : "Produto não encontrado.");
      p = found[0]!;
    }
    await choose(p);
  };
  /** Lança direto: só a variação obrigatória pergunta antes. Observação e adicionais ficam para a edição da linha. */
  const choose = async (p: Product) => {
    if (p.requiresVariation && p.variations.length) setChoosing(p);
    else await launch(p, null);
  };
  /** Clique ou Espaço num cartão: o mesmo caminho do código digitado (sem lançar duas vezes com o Espaço preso). */
  const onCard = useStable((p: Product) => void pickCard(p)); // o mesmo sempre: a grade é memo
  const pickCard = async (p: Product) => {
    if (working.current || choosing || weighing || !current) return;
    working.current = true;
    try { await choose(p); } finally { working.current = false; }
  };
  useGridKeys({ on: open && !!current && !voiding && !noting && !choosing && !weighing, grid, input: productInput, pick: (p) => void pickCard(p), say: setNote });
  const act = async <T,>(p: Promise<Answer<T>>, done: string | ((d: T) => string)) => {
    setBusy(true); setError(null);
    const r = await p.catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    if (!r.ok) { setError(r.error); return false; }
    setNote(typeof done === "string" ? done : done(r.data));
    if (current) await openCommand(current.command.id);
    else await loadTables();
    return true;
  };
  /** Leva os itens marcados para a venda atual; `pay`: em seguida abre o pagamento. */
  const charge = (pay: boolean) => {
    if (!current) return;
    const items = current.items.filter((i) => picked.has(i.id) && !taken.has(i.id));
    if (items.length === 0) {
      if (pay && current.items.some((i) => taken.has(i.id))) return onPay(); // já está tudo na venda: só pagar
      // nada cobrável por causa da comanda (em cobrança em outro caixa, reservar antes...): o motivo, não "escolha um item"
      return setError(current.command.hold && !current.items.some((i) => i.chargeable) ? current.command.hold : "Escolha ao menos um item que ainda não esteja na venda.");
    }
    const e = onCharge(current.command, items);
    if (e) setError(e); else if (pay) onPay(); else onClose();
  };
  const saveNote = async () => {
    if (!noting || !current) return;
    const { item, text: note } = noting;
    setNoting(null);
    await act(window.starchef.commands.editNote(current.command.id, item.id, note), () => "Observação salva.");
    setTimeout(() => productInput.current?.focus());
  };
  /** Enter com o campo do produto vazio: leva os itens para a venda e abre o pagamento. */
  const enter = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (product.trim() || qty.trim()) return void submitProduct();
    if (e.repeat || working.current || Date.now() - launchedAt.current < 700) return;
    charge(true);
  };
  const sendKitchen = () => current && void act(window.starchef.commands.kitchen(current.command.id), (d) => (d.printed ? "Enviada à cozinha e impressa nas impressoras do setor." : "Enviada à cozinha: sem impressora do setor neste terminal, o StarChef imprime quando receber a rodada."));
  const back = () => { cmdSeq.current++; setManual(null); setCurrent(null); setVoiding(null); setNoting(null); setError(null); setNote(null); setProduct(""); setQty(""); void (tab === "tables" ? loadTables() : loadList()); };
  const shown = list.filter((c) => show === "all" || c.occupied === (show === "busy"));
  const title = current ? `Comanda ${current.command.number}${current.command.table ? ` — mesa ${current.command.table}` : ""}` : tab === "tables" ? "Mesas" : "Comandas";
  const shownTables = tables.filter((m) => show === "all" || busyTable(m) === (show === "busy"));
  const counts = tab === "tables" ? [tables.length, tables.filter(busyTable).length] : [list.length, list.filter((c) => c.occupied).length];
  const openTable = async (id: string) => { const v = await call(window.starchef.tables.open(id)); if (v) setTable(v); };
  const closeTable = () => { setTable(null); void loadTables(); };

  return (
    <>
      <CommandLinesDialog open={open && linesOpen} onClose={() => setLinesOpen(false)} onSaved={(m) => { setError(null); setNote(m); }} />
      <TableOrderPage view={open ? table : null} stamp={stamp} onView={setTable} onBack={closeTable}
        onPay={async (id) => { const e = await onTablePay(id); if (!e) setTable(null); return e; }} />
      <Dialog open={open && !table} title={title} scan={voiding ? undefined : "allow"} onClose={voiding ? () => setVoiding(null) : weighing ? () => setWeighing(null) : choosing ? () => setChoosing(null) : noting ? () => setNoting(null) : current ? back : onClose} width={1100} page={{ full: !!current, hint: current ? "Escolha os produtos nos cartões (setas e Espaço) ou leia o código; envie à cozinha e cobre." : tab === "tables" ? "As mesas da loja: clique numa livre para lançar direto nela (sem comanda), com as pessoas sentadas." : "Todas as comandas da loja. Clique para abrir." }}>
        {!current && (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              {([["all", tab === "tables" ? "Todas" : "Todas", counts[0]!], ["busy", tab === "tables" ? "Ocupadas" : "Em uso", counts[1]!], ["free", "Livres", counts[0]! - counts[1]!]] as const).map(([id, label, n]) => (
                <button key={id} type="button" aria-pressed={show === id} onClick={() => setShow(id)} className={cx("h-8 rounded-full border px-3 text-[12.5px] font-semibold whitespace-nowrap", show === id ? "border-secondary bg-secondary text-on-secondary" : "border-line-strong bg-card text-body hover:border-secondary")}>{label} ({n})</button>
              ))}
              {tab === "commands" && <Button size="sm" variant="secondary" icon="pi pi-list" data-action="command-lines" title="O que a comanda da pesagem (Balança Rápida) imprime para marcar à mão" onClick={() => setLinesOpen(true)}>Linhas da comanda</Button>}
              <button type="button" data-action="refresh" aria-label="Atualizar" title="Atualizar (Ctrl + R)" disabled={busy} onClick={() => void (tab === "tables" ? loadTables() : loadList())} className="grid size-8 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className={busy ? "pi pi-spin pi-spinner" : "pi pi-refresh"} /></button>
              <Input autoFocus data-search className="ml-auto max-w-[240px]" aria-label="Comanda" placeholder="Leia ou digite a comanda" value={text} autoComplete="off" onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void find(); } }} />
            </div>
            {moving && <p className="mb-2 text-[13px] font-semibold text-brand-text">Transferir a mesa {moving.number}: escolha a mesa de destino. <button type="button" className="underline" onClick={() => setMoving(null)}>Desistir</button></p>}
            <div className={cx("grid gap-3", tab === "tables" ? "grid-cols-[repeat(auto-fill,minmax(200px,1fr))]" : "grid-cols-[repeat(auto-fill,minmax(176px,1fr))]")}>
              {tab === "commands" && shown.length === 0 && <p className="col-span-full p-4 text-center text-[13px] text-muted">{busy ? "Consultando…" : show === "busy" ? "Nenhuma comanda em uso." : "Nenhuma comanda."}</p>}
              {tab === "commands" && shown.map((c) => <CommandCard key={c.id} c={c} onOpen={() => void openCommand(c.id)} />)}
              {tab === "tables" && shownTables.length === 0 && <p className="col-span-full p-4 text-center text-[13px] text-muted">{busy ? "Consultando…" : "Nenhuma mesa."}</p>}
              {tab === "tables" && shownTables.map((m) => (
                <TableCard key={m.id} m={m} onOpen={(id) => void openCommand(id)} onTable={() => void openTable(m.id)}>
                  {moving && moving.id !== m.id && <Button size="sm" onClick={() => { const from = moving; setMoving(null); void act(window.starchef.commands.transferTable(from.id, m.id), `Mesa ${from.number} transferida para ${m.number}.`); }}>Para cá</Button>}
                  {!moving && m.commands.length > 0 && <Button size="sm" variant="secondary" icon="pi pi-arrow-right-arrow-left" onClick={() => setMoving(m)}>Transferir</Button>}
                </TableCard>
              ))}
            </div>
            {note && !error && <p className="mt-2 text-[12.5px] font-semibold text-success-text">{note}</p>}
            {error && <p role="alert" className="mt-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}
          </>
        )}
        {current && (() => {
          const live = current.items;
          const unsent = live.filter((i) => !i.sent && !i.from).length; // o lançado em outro caixa vai à cozinha por lá
          const toCharge = current.items.filter((i) => picked.has(i.id) && !taken.has(i.id));
          return (
            <div className="flex min-h-0 flex-1">
              <div className="flex min-w-0 flex-1 flex-col gap-2 p-3">
                <div className="grid shrink-0 grid-cols-[1fr_90px_auto] gap-2">
                  <Input ref={productInput} autoFocus data-search aria-label="Produto da comanda" placeholder="Código, nome ou leitor — filtra os cartões" value={product} autoComplete="off" onChange={(e) => { setProduct(e.target.value); setManual(null); }} onKeyDown={enter} />
                  <Input ref={qtyInput} aria-label="Quantidade da comanda" placeholder="Qtd / kg" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} onKeyDown={enter} />
                  <Button loading={busy} onClick={() => void submitProduct()}>Lançar</Button>
                </div>
                <ProductGrid ref={grid} text={product.trim()} step={NO_STEP} stamp={stamp} onPick={onCard} />
              </div>
              <aside aria-label="Itens da comanda" className="flex w-[340px] shrink-0 flex-col border-l border-line bg-sunken/40 xl:w-[400px]">
                <div className="flex shrink-0 items-center gap-2 border-b border-line-subtle px-3 py-2.5">
                  <span className="min-w-0 flex-1"><span className="eyebrow block">Comanda</span><strong className="num text-[22px] leading-none font-black text-strong">{current.command.number}</strong></span>
                  <select aria-label="Mesa" className="input max-w-[150px]" value={current.command.tableId ?? ""} onFocus={() => { if (tables.length === 0) void call(window.starchef.commands.tables()).then((d) => { if (d) setTables(byNumber(d)); }); }}
                    onChange={(e) => void act(window.starchef.commands.linkTable(current.command.id, e.target.value || null), "Mesa alterada.")}>
                    <option value="">Sem mesa</option>
                    {current.command.tableId && !tables.some((m) => m.id === current.command.tableId) && <option value={current.command.tableId}>Mesa {current.command.table}</option>}
                    {tables.map((m) => <option key={m.id} value={m.id}>Mesa {m.number}</option>)}
                  </select>
                </div>
                {current.items.length === 0 ? <div className="m-auto"><Empty icon="pi pi-book" title="Comanda vazia">Escolha os produtos ao lado: clique, ou use as setas e o Espaço.</Empty></div> : (
                  <ul className="min-h-0 flex-1 overflow-y-auto p-2">
                    {current.items.map((i) => (
                      <li key={i.id} data-command-item className="mb-1 flex items-start gap-2 rounded-lg border border-line-subtle bg-card px-2.5 py-2 text-[13px]">
                        <input type="checkbox" className="mt-0.5" aria-label={`Cobrar ${i.description}`} title="Cobrar este item" disabled={!i.chargeable || taken.has(i.id)} checked={picked.has(i.id) && !taken.has(i.id)}
                          onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(i.id); else n.delete(i.id); setPicked(n); }} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-start gap-2"><span className="min-w-0 flex-1 font-semibold text-strong">{i.description}</span><span className="num shrink-0 font-bold text-strong">{brl(i.totalCents)}</span></span>
                          {noting?.item.id === i.id ? (
                            <Input autoFocus className="mt-1 h-8" aria-label={`Observação de ${i.description}`} placeholder="Ex.: sem cebola — Enter salva" value={noting.text} maxLength={500}
                              onChange={(e) => setNoting({ item: i, text: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void saveNote(); } }} />
                          ) : i.note && <small className="block text-muted"><i className="pi pi-comment mr-1 text-[11px]" />{i.note}</small>}
                          <span className="mt-1 flex flex-wrap items-center gap-1">
                            <span className="num mr-1 text-[12px] text-muted">{formatQty(i.qtyMilli, i.unit)}{i.unit === "KG" ? " kg" : " un"}</span>
                            {taken.has(i.id) && <Tag tone="brand">Na venda</Tag>}
                            {i.from ? <Tag tone="brand">No {i.from}</Tag> : <Tag tone={i.sent ? "success" : i.lan === "store" ? "brand" : "warning"}>{i.lan === "store" ? "Confirmado na loja" : i.lan === "local" ? "Salvo neste caixa" : i.waiting ? "Sem rede" : i.sent ? "Cozinha" : "Não enviado"}</Tag>}
                            {i.late && <Tag tone="warning">Conferir: chegou durante a cobrança</Tag>}
                            {!i.sent && !i.from && <button type="button" aria-label={`Observação de ${i.description}`} title="Observação (só antes de ir para a cozinha)" onClick={() => setNoting(noting?.item.id === i.id ? null : { item: i, text: i.note })}
                              className="ml-auto inline-grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-strong"><i className="pi pi-pencil" /></button>}
                            <button type="button" aria-label={`Cancelar ${i.description}`} title={i.from ? `Cancele no ${i.from}` : "Cancelar item"} disabled={!!i.from} onClick={() => setVoiding(i)}
                              className={cx(i.sent && "ml-auto", "inline-grid size-7 place-items-center rounded-md text-muted hover:bg-danger-subtle hover:text-danger-text disabled:opacity-40")}><i className="pi pi-trash" /></button>
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex shrink-0 flex-col gap-2 border-t border-line-subtle p-3">
                  {current.command.hold && <p role="alert" data-command-hold className="rounded-lg bg-warning-subtle px-2.5 py-2 text-[12.5px] font-semibold text-warning-text">{current.command.hold}</p>}
                  {current.command.lan && (
                    <div className="flex flex-wrap items-center gap-2" data-command-lan={current.command.lan.mine ? "mine" : current.command.lan.holder ? "other" : "reserve"}>
                      {current.command.lan.needsReserve && <Button size="sm" loading={busy} onClick={() => void act(window.starchef.lan.reserve(current.command.id), "Comanda reservada para cobrar neste caixa.")}>Reservar para cobrar</Button>}
                      {current.command.lan.mine && <><Tag tone="brand">Reservada neste caixa</Tag>
                        <Button size="sm" variant="ghost" onClick={() => void act(window.starchef.lan.release(current.command.id), "Comanda liberada para os outros caixas.")}>Liberar comanda</Button></>}
                      {current.command.lan.holder && <Button size="sm" variant="ghost" title="Só se o outro caixa não cobrou: precisa de gerente" onClick={() => void act(window.starchef.lan.release(current.command.id, true), "Comanda liberada pelo gerente.")}>Liberar (o outro caixa não responde)</Button>}
                    </div>
                  )}
                  {note && !error && <p className="text-[12.5px] font-semibold text-success-text">{note}</p>}
                  {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
                  <div className="flex items-baseline justify-between rounded-lg bg-card px-3 py-2">
                    <span className="text-[12.5px] text-muted">{live.length} {live.length === 1 ? "item" : "itens"} · a cobrar</span>
                    <strong className="num text-[22px] font-extrabold text-strong">{brl(toCharge.reduce((a, i) => a + i.totalCents, 0))}</strong>
                  </div>
                  <Button variant="secondary" icon="pi pi-send" data-action="send-to-kitchen" title="Confirma os itens lançados e imprime nas impressoras de cada setor (também sem internet)" disabled={busy || unsent === 0} onClick={sendKitchen}>
                    Enviar à cozinha{unsent > 0 && ` (${unsent})`} <Kbd className="text-inherit">{keyOf("send-to-kitchen")}</Kbd>
                  </Button>
                  <span className="grid grid-cols-[auto_1fr] gap-2">
                    <Button variant="ghost" title="Leva os itens marcados para a venda, sem abrir o pagamento" onClick={() => charge(false)}>Só incluir</Button>
                    <Button variant="success" icon="pi pi-wallet" data-action="command-pay" onClick={() => charge(true)}>Ir para pagamento</Button>
                  </span>
                </div>
              </aside>
            </div>
          );
        })()}
      </Dialog>
      <VoidItemDialog item={voiding && { description: voiding.description, qtyMilli: voiding.qtyMilli, unit: voiding.unit, totalCents: voiding.totalCents }} onClose={() => setVoiding(null)}
        onConfirm={async (reason) => {
          if (!current || !voiding) return null;
          const r = await window.starchef.commands.voidItem(current.command.id, voiding.id, { reason, cashPassword: "" }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
          if (!r.ok) return r.error;
          setNote(`${voiding.description} cancelado: ${reason}.`);
          await openCommand(current.command.id);
          return null;
        }} />
      <OptionsDialog product={choosing} initial={null} onClose={() => setChoosing(null)} onConfirm={(o) => { const p = choosing!; setChoosing(null); void launch(p, o); }} />
      <WeighDialog product={weighed} base={weighing?.product ?? null} onClose={() => setWeighing(null)} onWeight={(p, grams) => void launch(p, weighing?.options ?? null, grams)}
        onManual={() => { if (weighing) setManual(weighing); setWeighing(null); setNote(`Digite o peso de ${weighing?.product.description ?? "produto"} em kg e tecle Enter.`); setTimeout(() => qtyInput.current?.focus()); }} />
    </>
  );
}
