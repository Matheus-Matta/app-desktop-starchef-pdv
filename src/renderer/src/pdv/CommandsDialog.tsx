/** F4 comandas e F3 mesas — uma página para cada: consultar, lançar, mandar à cozinha, mudar de mesa e cobrar na venda atual (parte ou tudo). */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Command, CommandItem, Product, Table as StoreTable } from "../../../shared/ipc.ts";
import { brl, formatQty, parseQty } from "../../../shared/money.ts";
import { configure, type ItemOptions } from "../../../shared/sale.ts";
import { Button, cx, Dialog, Empty, Input, Kbd, Table, Tag } from "../ui";
import { keyOf } from "../lib/pdvShortcuts.ts";
import { OptionsDialog } from "./OptionsDialog.tsx";
import { WeighDialog } from "./WeighDialog.tsx";

type Props = { open: boolean; /** Falso: a loja cancela sem senha. */ needPassword?: boolean; start: "commands" | "tables"; taken: ReadonlySet<string>; onCharge: (command: Command, items: CommandItem[]) => string | null; onClose: () => void };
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

/** Cartão em forma de mesa: o tampo com as cadeiras em volta; as comandas da mesa embaixo. */
function TableCard({ m, onOpen, children }: { m: StoreTable; onOpen: (commandId: string) => void; children?: React.ReactNode }) {
  const busy = m.commands.length > 0;
  const total = m.commands.reduce((a, c) => a + c.totalCents, 0);
  const chair = cx("absolute rounded-full", busy ? "bg-secondary/70" : "bg-line-strong");
  return (
    <div data-table={m.number} data-copy className={cx("flex flex-col gap-2 rounded-[12px] border-2 bg-card p-3 text-[13px] shadow-sm", busy ? "border-secondary" : "border-line-strong")}>
      <div className="flex items-center justify-between gap-2"><span className="eyebrow truncate">{m.sector || "Salão"}</span><Tag tone={busy ? "secondary" : "neutral"}>{busy ? "Ocupada" : "Livre"}</Tag></div>
      <div className="relative mx-auto my-1 h-[86px] w-[124px]">
        <span className={cx(chair, "top-0 left-1/2 h-2.5 w-12 -translate-x-1/2")} /><span className={cx(chair, "bottom-0 left-1/2 h-2.5 w-12 -translate-x-1/2")} />
        <span className={cx(chair, "top-1/2 left-0 h-10 w-2.5 -translate-y-1/2")} /><span className={cx(chair, "top-1/2 right-0 h-10 w-2.5 -translate-y-1/2")} />
        <button type="button" onClick={() => busy && onOpen(m.commands[0]!.id)} disabled={!busy} title={busy ? "Abrir a comanda da mesa" : undefined}
          className={cx("absolute inset-x-4 inset-y-4 grid place-items-center rounded-xl border-2 text-center", busy ? "border-secondary-hover bg-secondary text-on-secondary" : "border-line-strong bg-sunken text-strong")}>
          <span><small className="block text-[10px] font-bold tracking-wide uppercase opacity-80">Mesa</small><strong className="num text-[22px] leading-none font-black">{m.number}</strong></span>
        </button>
      </div>
      {busy ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap gap-1">{m.commands.map((c) => <button key={c.id} type="button" onClick={() => onOpen(c.id)} className="rounded-md border border-secondary-border bg-secondary-subtle px-2 py-0.5 text-[12px] font-bold text-secondary-text hover:border-secondary">Comanda {c.number}</button>)}</div>
          <div className="flex items-baseline justify-between"><small className="text-muted">{m.commands.length} {m.commands.length === 1 ? "comanda" : "comandas"}</small><strong className="num text-[16px] text-secondary-text">{brl(total)}</strong></div>
        </div>
      ) : <small className="text-center text-subtle">Sem comanda</small>}
      {children && <div className="flex justify-end gap-1.5">{children}</div>}
    </div>
  );
}

export function CommandsDialog({ open, needPassword = true, start, taken, onCharge, onClose }: Props) {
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
  const weighed = useMemo(() => (weighing?.options ? { ...weighing.product, ...configure(weighing.product, weighing.options) } : weighing?.product ?? null), [weighing]);
  const qtyInput = useRef<HTMLInputElement>(null);
  const working = useRef(false); // Enter repetido não lança duas vezes
  const [voiding, setVoiding] = useState<CommandItem | null>(null);
  const [auth, setAuth] = useState({ reason: "", cashPassword: "" });
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0); // resposta de uma consulta antiga não sobrescreve a atual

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
  const openCommand = useCallback(async (id: string) => {
    const n = ++seq.current;
    const d = await call(window.starchef.commands.items(id));
    if (!d || n !== seq.current) return;
    setCurrent(d);
    setPicked(new Set(d.items.filter((i) => i.chargeable).map((i) => i.id)));
  }, [call]);
  useEffect(() => {
    if (!open) return;
    setTab(start); setCurrent(null); setText(""); setNote(null); setError(null); setMoving(null); setVoiding(null); setWeighing(null); setChoosing(null);
    if (start === "tables") void loadTables(); else void loadList();
  }, [open, start, loadList, loadTables]);

  // Comanda lançada ou cobrada em outro lugar: a lista ou o mapa de mesas relê na hora (a comanda aberta fica como está).
  useEffect(() => (open && !current ? window.starchef.orders.onChange(() => void (tab === "tables" ? loadTables() : loadList())) : undefined), [open, current, tab, loadList, loadTables]);

  const find = async () => {
    const c = await call(window.starchef.commands.find(text));
    if (c) { setText(""); await openCommand(c.id); }
  };
  const launch = async (p: Product, options: ItemOptions | null, grams?: number) => {
    if (grams === undefined && p.unit === "KG" && !qty.trim()) return setWeighing({ product: p, options });
    const q = grams ?? (qty.trim() ? parseQty(qty) : 1000);
    if (!q || !current) return setError("Quantidade inválida.");
    if (await act(window.starchef.commands.launch(current.command.id, { productId: p.id, qtyMilli: q, options }), (d) => (d.offline ? `${p.description} guardado aqui: vai ao StarChef quando a conexão voltar.` : `${p.description} lançado.`))) { setProduct(""); setQty(""); }
  };
  const submitProduct = async () => {
    if (working.current || choosing || weighing) return;
    working.current = true;
    try { await findAndLaunch(); } finally { working.current = false; }
  };
  const findAndLaunch = async () => {
    const code = product.trim();
    if (!code) return;
    let p = await call(window.starchef.catalog.find(code));
    if (!p) {
      const found = (await call(window.starchef.catalog.search(code))) ?? [];
      if (found.length !== 1) return setError(found.length ? "Mais de um produto: digite o código." : "Produto não encontrado.");
      p = found[0]!;
    }
    if (p.variations.length || p.addons.length || p.allowsNotes) setChoosing(p);
    else await launch(p, null);
  };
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
  const charge = () => {
    if (!current) return;
    const items = current.items.filter((i) => picked.has(i.id) && !taken.has(i.id));
    if (items.length === 0) return setError("Escolha ao menos um item que ainda não esteja na venda.");
    const e = onCharge(current.command, items);
    if (e) setError(e); else onClose();
  };
  const back = () => { seq.current++; setCurrent(null); setVoiding(null); setError(null); void (tab === "tables" ? loadTables() : loadList()); };
  const shown = list.filter((c) => show === "all" || c.occupied === (show === "busy"));
  const title = current ? `Comanda ${current.command.number}${current.command.table ? ` — mesa ${current.command.table}` : ""}` : tab === "tables" ? "Mesas" : "Comandas";
  const shownTables = tables.filter((m) => show === "all" || (m.commands.length > 0) === (show === "busy"));
  const counts = tab === "tables" ? [tables.length, tables.filter((m) => m.commands.length).length] : [list.length, list.filter((c) => c.occupied).length];

  return (
    <>
      <Dialog open={open} title={title} scan={voiding ? undefined : "allow"} onClose={weighing ? () => setWeighing(null) : choosing ? () => setChoosing(null) : current ? back : onClose} width={1100} page={{ hint: current ? "Lançar, mandar à cozinha e cobrar." : tab === "tables" ? "As mesas da loja e as comandas em cada uma." : "Todas as comandas da loja. Clique para abrir." }}>
        {!current && (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              {([["all", tab === "tables" ? "Todas" : "Todas", counts[0]!], ["busy", tab === "tables" ? "Ocupadas" : "Em uso", counts[1]!], ["free", "Livres", counts[0]! - counts[1]!]] as const).map(([id, label, n]) => (
                <button key={id} type="button" aria-pressed={show === id} onClick={() => setShow(id)} className={cx("h-8 rounded-full border px-3 text-[12.5px] font-semibold whitespace-nowrap", show === id ? "border-secondary bg-secondary text-on-secondary" : "border-line-strong bg-card text-body hover:border-secondary")}>{label} ({n})</button>
              ))}
              <button type="button" data-action="refresh" aria-label="Atualizar" title="Atualizar (Ctrl + R)" disabled={busy} onClick={() => void (tab === "tables" ? loadTables() : loadList())} className="grid size-8 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className={busy ? "pi pi-spin pi-spinner" : "pi pi-refresh"} /></button>
              <Input autoFocus data-search className="ml-auto max-w-[240px]" aria-label="Comanda" placeholder="Leia ou digite a comanda" value={text} autoComplete="off" onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void find(); } }} />
            </div>
            {list.some((c) => c.offline) && <p className="mb-2 text-[12.5px] font-semibold text-warning-text"><i className="pi pi-wifi mr-1.5" />Sem conexão: comandas como estavam no último contato com o StarChef.</p>}
            {moving && <p className="mb-2 text-[13px] font-semibold text-brand-text">Transferir a mesa {moving.number}: escolha a mesa de destino. <button type="button" className="underline" onClick={() => setMoving(null)}>Desistir</button></p>}
            <div className={cx("grid gap-3", tab === "tables" ? "grid-cols-[repeat(auto-fill,minmax(200px,1fr))]" : "grid-cols-[repeat(auto-fill,minmax(176px,1fr))]")}>
              {tab === "commands" && shown.length === 0 && <p className="col-span-full p-4 text-center text-[13px] text-muted">{busy ? "Consultando…" : show === "busy" ? "Nenhuma comanda em uso." : "Nenhuma comanda."}</p>}
              {tab === "commands" && shown.map((c) => <CommandCard key={c.id} c={c} onOpen={() => void openCommand(c.id)} />)}
              {tab === "tables" && shownTables.length === 0 && <p className="col-span-full p-4 text-center text-[13px] text-muted">{busy ? "Consultando…" : "Nenhuma mesa."}</p>}
              {tab === "tables" && shownTables.map((m) => (
                <TableCard key={m.id} m={m} onOpen={(id) => void openCommand(id)}>
                  {moving && moving.id !== m.id && <Button size="sm" onClick={() => { const from = moving; setMoving(null); void act(window.starchef.commands.transferTable(from.id, m.id), `Mesa ${from.number} transferida para ${m.number}.`); }}>Para cá</Button>}
                  {!moving && m.commands.length > 0 && <Button size="sm" variant="secondary" icon="pi pi-arrow-right-arrow-left" onClick={() => setMoving(m)}>Transferir</Button>}
                </TableCard>
              ))}
            </div>
          </>
        )}
        {current && (
          <>
            <div className="mb-2 grid grid-cols-[1fr_90px_auto] gap-2">
              <Input autoFocus data-search aria-label="Produto da comanda" placeholder="Código ou nome do produto" value={product} autoComplete="off" onChange={(e) => setProduct(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitProduct(); } }} />
              <Input ref={qtyInput} aria-label="Quantidade da comanda" placeholder="Qtd / kg" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitProduct(); } }} />
              <Button loading={busy} onClick={() => void submitProduct()}>Lançar</Button>
            </div>
            <div className="overflow-auto rounded-lg border border-line"><Table cols={[["Cobrar"], ["Qtd", "text-right"], ["Item"], ["Situação"], ["Total", "text-right"], ["Ações", "text-right"]]}>
              {current.items.length === 0 && <tr><td colSpan={6}><Empty icon="pi pi-book" title="Comanda vazia" /></td></tr>}
              {current.items.map((i) => (
                <tr key={i.id} data-command-item>
                  <td><input type="checkbox" aria-label={`Cobrar ${i.description}`} disabled={!i.chargeable || taken.has(i.id)} checked={picked.has(i.id) && !taken.has(i.id)}
                    onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(i.id); else n.delete(i.id); setPicked(n); }} /></td>
                  <td className="num text-right whitespace-nowrap">{formatQty(i.qtyMilli, i.unit)}</td>
                  <td className="font-semibold text-strong">{i.description}{i.note && <small className="ml-2 font-normal text-muted">{i.note}</small>}</td>
                  <td><span className="inline-flex gap-1">{taken.has(i.id) && <Tag tone="brand">Na venda</Tag>}<Tag tone={i.sent ? "success" : "warning"}>{i.waiting ? "Sem rede" : i.sent ? "Cozinha" : "Não enviado"}</Tag></span></td>
                  <td className="num text-right font-semibold whitespace-nowrap">{brl(i.totalCents)}</td>
                  <td className="text-right"><Button size="sm" variant="ghost" disabled={i.waiting} onClick={() => { setVoiding(i); setAuth({ reason: "", cashPassword: "" }); }}>Cancelar</Button></td>
                </tr>
              ))}
            </Table></div>
            {voiding && (
              <div className={cx("mt-2 grid gap-2", needPassword ? "grid-cols-[2fr_1fr_auto]" : "grid-cols-[1fr_auto]")}>
                <Input autoFocus aria-label="Motivo" placeholder={`Motivo (obrigatório): ${voiding.description}`} value={auth.reason} onChange={(e) => setAuth({ ...auth, reason: e.target.value })} />
                {needPassword && <Input aria-label="Senha do restaurante" type="password" placeholder="Senha do restaurante" autoComplete="off" value={auth.cashPassword} onChange={(e) => setAuth({ ...auth, cashPassword: e.target.value })} />}
                <Button variant="danger" onClick={() => { const i = voiding; setVoiding(null); void act(window.starchef.commands.voidItem(current.command.id, i.id, auth), "Item cancelado."); setAuth({ reason: "", cashPassword: "" }); }}>Cancelar item</Button>
              </div>
            )}
            <div className="mt-3 flex items-center gap-2">
              <select aria-label="Mesa" disabled={current.command.offline} className="input max-w-[170px]" value={current.command.tableId ?? ""} onFocus={() => { if (tables.length === 0) void call(window.starchef.commands.tables()).then((d) => { if (d) setTables(byNumber(d)); }); }}
                onChange={(e) => void act(window.starchef.commands.linkTable(current.command.id, e.target.value || null), "Mesa alterada.")}>
                <option value="">Sem mesa</option>
                {current.command.tableId && !tables.some((m) => m.id === current.command.tableId) && <option value={current.command.tableId}>Mesa {current.command.table}</option>}
                {tables.map((m) => <option key={m.id} value={m.id}>Mesa {m.number}</option>)}
              </select>
              <Button variant="secondary" data-action="send-to-kitchen" disabled={!current.items.some((i) => !i.sent)} onClick={() => void act(window.starchef.commands.kitchen(current.command.id), (d) => (!d.offline ? "Enviada à cozinha." : d.printed ? "Impressa na cozinha por este terminal." : "Guardada: a cozinha só recebe quando a conexão voltar. Avise a cozinha."))}>Enviar à cozinha <Kbd>{keyOf("send-to-kitchen")}</Kbd></Button>
              <Button variant="success" className="ml-auto" disabled={!current.command.offline && current.items.some((i) => i.waiting)} onClick={charge}>Cobrar {brl(current.items.filter((i) => picked.has(i.id) && !taken.has(i.id)).reduce((a, i) => a + i.totalCents, 0))}</Button>
            </div>
          </>
        )}
        {current?.command.offline && <p className="mt-2 text-[12.5px] font-semibold text-warning-text">Sem conexão: os itens são os do último contato. Dá para lançar, mandar à cozinha e cobrar (o StarChef confere quando a conexão voltar; se outro caixa já cobrou, a venda aparece recusada no F9). Trocar de mesa e cancelar item esperam o StarChef.</p>}
        {note && !error && <p className="mt-2 text-[12.5px] font-semibold text-success-text">{note}</p>}
        {error && <p role="alert" className="mt-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}
      </Dialog>
      <OptionsDialog product={choosing} initial={null} onClose={() => setChoosing(null)} onConfirm={(o) => { const p = choosing!; setChoosing(null); void launch(p, o); }} />
      <WeighDialog product={weighed} base={weighing?.product ?? null} onClose={() => setWeighing(null)} onWeight={(p, grams) => void launch(p, weighing?.options ?? null, grams)}
        onManual={() => { setWeighing(null); setNote("Digite o peso em kg e tecle Enter."); setTimeout(() => qtyInput.current?.focus()); }} />
    </>
  );
}
