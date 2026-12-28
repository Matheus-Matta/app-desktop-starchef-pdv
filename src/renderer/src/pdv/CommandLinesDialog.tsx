/**
 * Linhas da comanda da balança (como no PDV antigo): o que a comanda da pesagem da Balança Rápida imprime abaixo do
 * produto, preço do kg, peso e valor, para o atendente marcar à mão. "Adicionar item" põe um produto do cardápio,
 * "Adicionar título" um nome livre e "Adicionar linha em branco" só o traço. As em branco ficam sempre no fim, como saem
 * no papel. Vale para todas as balanças do restaurante: salva no StarChef.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import type { CommandLine } from "../../../shared/ipc.ts";
import { Button, cx, Dialog, Input, Kbd } from "../ui";

const MAX_LINES = 20, MAX_TITLE = 40;
const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const inPrintOrder = (lines: CommandLine[]) => [...lines.filter((l) => l.kind !== "blank"), ...lines.filter((l) => l.kind === "blank")];

/** O papel na largura da etiqueta (32), para ver como sai: nome cortado em 12, traço e os três quadrados. */
function preview(lines: CommandLine[], names: Map<string, string>): string[] {
  const boxes = "[  ] [  ] [  ]", nameW = 12, write = "_".repeat(32 - nameW - boxes.length - 2);
  const cut = (t: string) => (t.length <= nameW ? t : `${t.slice(0, nameW - 1).trimEnd()}.`);
  const rows = lines.flatMap((l) => l.kind === "blank" ? [`${"_".repeat(32 - boxes.length - 1)} ${boxes}`]
    : l.kind === "text" ? [`${cut(l.name).padEnd(nameW)} ${write} ${boxes}`]
    : names.has(l.productId) ? [`${cut(names.get(l.productId)!).padEnd(nameW)} ${write} ${boxes}`] : []);
  return rows.flatMap((r, i) => (i ? ["", r] : [r]));
}

export function CommandLinesDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: (message: string) => void }) {
  const [lines, setLines] = useState<CommandLine[]>([]);
  const [products, setProducts] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState<null | "product" | "text">(null);
  const [term, setTerm] = useState("");
  const [title, setTitle] = useState("");
  const [hit, setHit] = useState(0);
  const changed = useRef(false);

  useEffect(() => {
    if (!open) return;
    setLoading(true); setError(""); setAdding(null); changed.current = false;
    void window.starchef.commands.lines().then((r) => {
      setLoading(false);
      if (!r.ok) return setError(r.error);
      setLines(inPrintOrder(r.data.lines));
      setProducts(r.data.products);
    });
  }, [open]);

  const names = useMemo(() => new Map(products.map((p) => [p.id, p.name])), [products]);
  const full = lines.length >= MAX_LINES;
  const chosen = useMemo(() => new Set(lines.flatMap((l) => (l.kind === "product" ? [l.productId] : []))), [lines]);
  const found = useMemo(() => {
    const t = fold(term.trim());
    return products.filter((p) => !chosen.has(p.id) && (!t || fold(p.name).includes(t))).slice(0, 60);
  }, [products, chosen, term]);
  const firstBlank = lines.findIndex((l) => l.kind === "blank");
  const filled = firstBlank < 0 ? lines.length : firstBlank;

  const change = (next: CommandLine[]) => { changed.current = true; setLines(inPrintOrder(next)); setError(""); };
  const addProduct = (id: string) => { change([...lines, { kind: "product", productId: id }]); setAdding(null); setTerm(""); };
  const addTitle = () => {
    const name = title.replace(/\s+/g, " ").trim();
    if (!name) return;
    change([...lines, { kind: "text", name }]);
    setAdding(null); setTitle("");
  };
  const move = (from: number, to: number) => { const next = [...lines]; next.splice(to, 0, next.splice(from, 1)[0]!); change(next); };

  const save = async () => {
    setSaving(true); setError("");
    const r = await window.starchef.commands.saveLines(lines);
    setSaving(false);
    if (!r.ok) return setError(r.error);
    onSaved(r.data.length ? `Linhas da comanda salvas (${r.data.length}): saem na próxima pesagem, em todas as balanças.` : "Linhas da comanda retiradas: a comanda sai só com a pesagem.");
    onClose();
  };

  const label = (l: CommandLine) => (l.kind === "blank" ? null : l.kind === "text" ? l.name : names.get(l.productId) ?? null);

  return (
    <Dialog open={open} title="Linhas da comanda da balança" width={820}
      onClose={adding ? () => setAdding(null) : onClose}
      footer={<>
        <span className="mr-auto text-[12px] text-muted">{lines.length}/{MAX_LINES} linhas</span>
        <Button variant="secondary" onClick={onClose}>Cancelar <Kbd>Esc</Kbd></Button>
        <Button icon="pi pi-save" loading={saving} disabled={loading || !!adding} data-action="save-command-lines" onClick={() => void save()}>Salvar</Button>
      </>}>
      <p className="mb-3 text-[13px] text-muted">Saem na comanda da pesagem da Balança Rápida, abaixo do produto, preço do kg, peso e valor, para marcar à mão. Vale para todas as balanças do restaurante.</p>
      <div className="grid grid-cols-[1fr_300px] gap-4">
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon="pi pi-plus" disabled={loading || full} aria-pressed={adding === "product"} onClick={() => { setAdding(adding === "product" ? null : "product"); setTerm(""); setHit(0); }}>Adicionar item</Button>
            <Button size="sm" variant="secondary" icon="pi pi-pencil" disabled={loading || full} aria-pressed={adding === "text"} onClick={() => { setAdding(adding === "text" ? null : "text"); setTitle(""); }}>Adicionar título</Button>
            <Button size="sm" variant="secondary" icon="pi pi-minus" disabled={loading || full} data-action="add-blank-line" onClick={() => change([...lines, { kind: "blank" }])}>Adicionar linha em branco</Button>
          </div>

          {adding === "product" && (
            <div className="rounded-xl border border-line bg-sunken/50 p-2.5">
              <Input autoFocus aria-label="Buscar produto da linha" placeholder="Buscar produto do cardápio" value={term} autoComplete="off"
                onChange={(e) => { setTerm(e.target.value); setHit(0); }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") { e.preventDefault(); setHit((h) => Math.min(h + 1, found.length - 1)); }
                  else if (e.key === "ArrowUp") { e.preventDefault(); setHit((h) => Math.max(h - 1, 0)); }
                  else if (e.key === "Enter") { e.preventDefault(); if (found[hit]) addProduct(found[hit]!.id); }
                }} />
              <ul role="listbox" aria-label="Produtos" className="mt-2 max-h-[190px] overflow-y-auto">
                {found.length === 0 && <li className="p-2 text-[12.5px] text-muted">{products.length ? "Nenhum produto com esse nome (ou já está na lista)." : "Catálogo ainda não baixado: sincronize o terminal."}</li>}
                {found.map((p, i) => (
                  <li key={p.id} role="option" aria-selected={i === hit} data-line-product={p.id}
                    onMouseEnter={() => setHit(i)} onClick={() => addProduct(p.id)}
                    className={cx("cursor-pointer truncate rounded-lg px-2.5 py-1.5 text-[13px]", i === hit ? "bg-brand text-on-brand" : "text-body hover:bg-hover")}>{p.name}</li>
                ))}
              </ul>
            </div>
          )}
          {adding === "text" && (
            <div className="flex items-start gap-2 rounded-xl border border-line bg-sunken/50 p-2.5">
              <label className="flex flex-1 flex-col gap-1">
                <Input autoFocus aria-label="Título da linha" placeholder="Ex.: Coca-Cola, Sobremesa" maxLength={MAX_TITLE} value={title} autoComplete="off"
                  onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addTitle(); } }} />
                <small className="text-[11.5px] text-muted">No papel aparecem os primeiros 12 caracteres.</small>
              </label>
              <Button onClick={addTitle} disabled={!title.trim()}>Adicionar</Button>
            </div>
          )}

          <ol aria-label="Linhas da comanda" className="flex max-h-[330px] min-h-[200px] flex-col gap-1.5 overflow-y-auto">
            {loading && <li className="m-auto text-[13px] text-muted"><i className="pi pi-spin pi-spinner mr-2" />Consultando o StarChef…</li>}
            {!loading && lines.length === 0 && <li className="m-auto text-center text-[13px] text-muted">Nenhuma linha: a comanda sai só com a pesagem.</li>}
            {lines.map((l, i) => {
              const name = label(l);
              return (
                <li key={`${i}-${l.kind}`} data-command-line={l.kind} className="flex items-center gap-2 rounded-lg border border-line bg-card px-2.5 py-1.5">
                  <i className={cx("pi text-[12px] text-muted", l.kind === "product" ? "pi-box" : l.kind === "text" ? "pi-pencil" : "pi-minus")} />
                  <span className={cx("min-w-0 flex-1 truncate text-[13px]", name ? "text-strong" : "text-muted")}>
                    {l.kind === "blank" ? "Linha em branco (para escrever à mão)" : name ?? "Produto fora do cardápio (não sai no papel)"}
                  </span>
                  <button type="button" aria-label="Subir" title="Subir" disabled={l.kind === "blank" || i === 0} onClick={() => move(i, i - 1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-strong disabled:opacity-30"><i className="pi pi-arrow-up text-[11px]" /></button>
                  <button type="button" aria-label="Descer" title="Descer" disabled={l.kind === "blank" || i >= filled - 1} onClick={() => move(i, i + 1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-strong disabled:opacity-30"><i className="pi pi-arrow-down text-[11px]" /></button>
                  <button type="button" aria-label="Remover linha" title="Remover" onClick={() => change(lines.filter((_, j) => j !== i))} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-danger-text"><i className="pi pi-trash text-[11px]" /></button>
                </li>
              );
            })}
          </ol>
          {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
        </div>

        <aside aria-label="Como sai no papel" className="flex flex-col gap-1.5">
          <span className="label">Como sai no papel</span>
          <pre className="overflow-hidden rounded-lg border border-line bg-white p-3 font-mono text-[10.5px] leading-[1.35] text-black">{[
            "COMANDA 17", "-".repeat(32), "Self-service por kg", "Peso                 0,452 kg", "TOTAL                R$ 31,59", "-".repeat(32),
            ...(lines.length ? [...preview(lines, names), "-".repeat(32)] : []), "Apresente no caixa com a comanda.",
          ].join("\n")}</pre>
        </aside>
      </div>
    </Dialog>
  );
}
