import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import type { DanfeQuestion, Product } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { type PayMethod, type Sale, totals } from "../../../shared/sale.ts";
import { Button, cx, Dialog, Input, Kbd, Table } from "../ui";

/**
 * Pergunta de um único valor. `onSubmit` devolve texto de erro (fica aberto) ou null (fecha). `onRemove` põe no rodapé
 * um botão rápido para tirar o que já está aplicado (o desconto ou o acréscimo do item), com o mesmo retorno.
 */
export function PromptDialog({ open, title, label, hint, initial = "", inputMode, onSubmit, onRemove, removeLabel = "Remover", onClose }: {
  open: boolean; title: string; label: string; hint?: ReactNode; initial?: string; inputMode?: "decimal" | "numeric" | "text";
  onSubmit: (text: string) => string | null; onRemove?: () => string | null; removeLabel?: string; onClose: () => void;
}) {
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (open) { setText(initial); setError(null); } }, [open, initial]);
  const submit = () => {
    const err = onSubmit(text);
    if (err) setError(err); else onClose();
  };
  const remove = () => {
    const err = onRemove?.() ?? null;
    if (err) setError(err); else onClose();
  };
  return (
    <Dialog open={open} title={title} onClose={onClose} width={380}
      footer={<>
        {onRemove && <Button variant="ghost" icon="pi pi-trash" className="mr-auto text-danger-text" onClick={remove}>{removeLabel}</Button>}
        <Button variant="secondary" onClick={onClose}>Cancelar <Kbd>Esc</Kbd></Button><Button onClick={submit}>Confirmar <Kbd>Enter</Kbd></Button>
      </>}>
      <label className="flex flex-col gap-1">
        <span className="label">{label}</span>
        <Input autoFocus value={text} inputMode={inputMode} invalid={!!error} autoComplete="off" onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => { setText(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } }} />
        {error ? <small role="alert" className="text-[12px] font-semibold text-danger-text">{error}</small>
          : hint ? <small className="text-[12px] text-muted">{hint}</small> : null}
      </label>
    </Dialog>
  );
}

export type Purpose = "discount" | "cancel-item" | "cancel-sale" | "cancel-order" | "cash";
const REASONS: Record<Purpose, string[]> = {
  "cancel-item": ["Cliente desistiu", "Lançado errado", "Produto em falta", "Troca de produto"],
  "cancel-sale": ["Cliente desistiu", "Venda lançada errada", "Pagamento recusado", "Teste"],
  "cancel-order": ["Cliente desistiu", "Pedido lançado errado", "Pagamento recusado"],
  discount: [],
  cash: ["Erro de contagem", "Troco conferido pelo gerente", "Retirada para pagamento", "Depósito no banco"],
};

/**
 * Autorização da operação: o motivo (obrigatório nos cancelamentos) e, para quem não é gerente, a senha do restaurante.
 * A senha é conferida no processo principal, sem rede; a tela só recebe o número da liberação.
 */
export function ApprovalDialog({ open, title, message, purpose, detail = "", reason: askReason, password: askPassword, confirmLabel, danger, onApproved, onClose }: {
  open: boolean; title: string; message?: ReactNode; purpose: Purpose; detail?: string; reason?: boolean; password: boolean; confirmLabel: string; danger?: boolean;
  onApproved: (grant: string | undefined, reason: string) => Promise<string | null> | string | null; onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setReason(""); setPassword(""); setError(null); setBusy(false); } }, [open]);
  const submit = async () => {
    if (busy) return;
    const why = reason.replace(/\s+/g, " ").trim();
    if (askReason && why.length < 3) return setError(purpose.startsWith("cancel") ? "Informe o motivo do cancelamento." : "Informe o motivo.");
    if (askPassword && !password) return setError("Digite a senha do restaurante.");
    setBusy(true);
    setError(null);
    try {
      let grant: string | undefined;
      if (askPassword) {
        const r = await window.starchef.approval.verify(password, purpose, detail).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
        setPassword("");
        if (!r.ok) return setError(r.error);
        grant = r.data;
      }
      const err = await onApproved(grant, why);
      if (err) setError(err); else onClose();
    } finally {
      setBusy(false);
    }
  };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
  return (
    <Dialog open={open} title={title} onClose={onClose} width={440}
      footer={<><Button variant="secondary" onClick={onClose}>Voltar <Kbd>Esc</Kbd></Button><Button variant={danger ? "danger" : "primary"} icon={askPassword ? "pi pi-lock-open" : undefined} loading={busy} onClick={() => void submit()}>{confirmLabel} <Kbd>Enter</Kbd></Button></>}>
      <div className="flex flex-col gap-3" data-approval={purpose}>
        {message && <div className="text-[13.5px] text-body">{message}</div>}
        {askReason && (
          <label className="flex flex-col gap-1">
            <span className="label">Motivo (obrigatório)</span>
            <Input autoFocus aria-label="Motivo do cancelamento" value={reason} maxLength={200} autoComplete="off" invalid={!!error && reason.trim().length < 3}
              onChange={(e) => { setReason(e.target.value); setError(null); }} onKeyDown={onEnter} />
            <span className="flex flex-wrap gap-1.5 pt-1">
              {REASONS[purpose].map((r) => (
                <button key={r} type="button" data-reason={r} onClick={() => { setReason(r); setError(null); (document.querySelector("[aria-label='Senha do restaurante']") as HTMLInputElement | null)?.focus(); }}
                  className={cx("h-7 rounded-full border px-2.5 text-[12px] font-semibold", reason === r ? "border-secondary bg-secondary-subtle text-secondary-text" : "border-line text-body hover:border-line-strong")}>{r}</button>
              ))}
            </span>
          </label>
        )}
        {askPassword && (
          <label className="flex flex-col gap-1">
            <span className="label">Senha do restaurante</span>
            <span className="relative">
              <i className="pi pi-lock absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
              <Input autoFocus={!askReason} type="password" aria-label="Senha do restaurante" value={password} autoComplete="off" className="pl-9"
                onChange={(e) => { setPassword(e.target.value); setError(null); }} onKeyDown={onEnter} />
            </span>
            <small className="text-[12px] text-muted">A senha de ações do caixa, cadastrada na loja no StarChef. Vale sem internet.</small>
          </label>
        )}
        {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
      </div>
    </Dialog>
  );
}

export function ConfirmDialog({ open, title, message, confirmLabel, onConfirm, onClose }: {
  open: boolean; title: string; message: string; confirmLabel: string; onConfirm: () => void; onClose: () => void;
}) {
  return (
    <Dialog open={open} title={title} onClose={onClose} width={380}
      footer={<><Button variant="secondary" onClick={onClose}>Voltar <Kbd>Esc</Kbd></Button>
        <Button variant="danger" onClick={() => { onConfirm(); onClose(); }}>{confirmLabel}</Button></>}>
      <p className="text-[13.5px] text-body">{message}</p>
    </Dialog>
  );
}

/**
 * "Imprimir a NFC-e?" da loja com "Perguntar antes de imprimir a NFC-e" (StarChef). Perguntado ao concluir a venda,
 * enquanto a nota é emitida: Enter = o DANFE sai sozinho quando ela ficar pronta; Esc = não sai.
 * Espera os outros diálogos fecharem (`blocked`).
 */
export function DanfeQuestionDialog({ blocked, say }: { blocked: boolean; say: (tone: "success" | "danger", message: string) => void }) {
  const [queue, setQueue] = useState<DanfeQuestion[]>([]);
  // a pergunta que emite ainda não tem nota: a venda é que identifica
  const key = (x: DanfeQuestion) => x.docId || `venda:${x.saleId}`;
  useEffect(() => window.starchef.printer.onAskNote((q) => setQueue((l) => (l.some((x) => key(x) === key(q)) ? l : [...l, q]))), []);
  const q = queue[0];
  const next = useCallback(() => setQueue((l) => l.slice(1)), []);
  const skip = () => {
    if (!q) return;
    next();
    void window.starchef.printer.declinedNote(q.docId, q.issue ? q.saleId : undefined).catch(() => undefined);
  };
  const print = () => {
    if (!q) return;
    next();
    void window.starchef.printer.askedNote(q.docId, q.issue ? q.saleId : undefined).then((r) => say(r.ok ? "success" : "danger", !r.ok ? r.error : q.problem ? "Cupom não fiscal enviado à impressora." : r.data ? "NFC-e enviada à impressora." : q.issue ? "NFC-e emitida: sai na impressora assim que ficar pronta." : "A NFC-e sai na impressora assim que ficar pronta."));
  };
  return (
    <Dialog open={!!q && !blocked} title={q?.problem ? "NFC-e não emitida" : q?.issue ? "Emitir e imprimir a NFC-e?" : "Imprimir a NFC-e?"} onClose={skip} width={400}
      footer={<><Button variant="secondary" onClick={skip}>Não imprimir <Kbd>Esc</Kbd></Button>
        <Button variant="primary" onClick={print}>{q?.problem ? "Imprimir cupom" : "Imprimir"} <Kbd>Enter</Kbd></Button></>}>
      {q?.problem ? (
        <div className="flex flex-col gap-2 text-[13.5px] text-body">
          <p role="alert" className="rounded-lg bg-warning-subtle px-3 py-2 font-semibold text-warning-text">{q.problem}</p>
          <p>A venda foi gravada, mas a nota não pode ser emitida até o cadastro ser corrigido no StarChef (F8 › Nota fiscal mostra a nota bloqueada). Imprimir o cupom não fiscal para o cliente?</p>
        </div>
      ) : q?.issue ? (
        <p className="text-[13.5px] text-body">
          Esta loja emite a NFC-e só quando o cliente quer o cupom. Imprimir emite a nota agora e o DANFE sai assim que ela ficar pronta.
          Não imprimir deixa a venda sem nota (o botão Nota fiscal do pedido emite depois, se precisar).
        </p>
      ) : (
        <p className="text-[13.5px] text-body">
          NFC-e nº {q?.number}: o DANFE sai sozinho assim que a nota ficar pronta. Se não imprimir agora, Ctrl + P reimprime depois.
        </p>
      )}
    </Dialog>
  );
}

export function SearchDialog({ open, onPick, onClose }: { open: boolean; onPick: (p: Product) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  useEffect(() => { if (open) { setQ(""); setIndex(0); } }, [open]);
  const [results, setResults] = useState<Product[]>([]);
  /** A busca a que a lista pertence: o leitor dá Enter antes de a resposta do código inteiro chegar. */
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true; // resposta de uma busca anterior não sobrescreve a atual
    void window.starchef.catalog.search(q).then((r) => { if (alive) { shownFor.current = q; setResults(r.ok ? r.data : []); } }, () => undefined);
    return () => { alive = false; };
  }, [open, q]);
  const pick = (p?: Product) => { if (p) { onPick(p); onClose(); } };
  const picking = useRef(false);
  const enter = async () => {
    if (shownFor.current === q) return pick(results[index]);
    if (picking.current) return;
    picking.current = true;
    const r = await window.starchef.catalog.search(q).catch(() => null);
    picking.current = false;
    if (r?.ok) pick(r.data[0]);
  };
  return (
    <Dialog open={open} title="Buscar produto" onClose={onClose} width={560} scan="allow">
      <Input autoFocus placeholder="Descrição, código interno ou código de barras" value={q} autoComplete="off"
        onChange={(e) => { setQ(e.target.value); setIndex(0); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(i + 1, results.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
          else if (e.key === "Enter") { e.preventDefault(); void enter(); }
        }} />
      <div className="mt-2 max-h-[340px] overflow-y-auto rounded-lg border border-line"><Table cols={[["Código"], ["Produto"], ["Preço", "text-right"]]}>
        {results.length === 0 && <tr><td colSpan={3} className="text-center text-muted">Nenhum produto encontrado.</td></tr>}
        {results.map((p, i) => (
          <tr key={p.id} data-pick onClick={() => pick(p)} onMouseEnter={() => setIndex(i)} className={cx("cursor-pointer", i === index && "bg-brand-subtle")}>
            <td className="font-mono text-[12px] whitespace-nowrap text-muted">{p.code}</td><td className="font-semibold text-strong">{p.description}</td><td className="num text-right whitespace-nowrap">{brl(p.unitCents)}{p.unit === "KG" ? "/kg" : ""}</td>
          </tr>
        ))}
      </Table></div>
    </Dialog>
  );
}

export const METHOD_LABEL: Record<PayMethod, string> = { cash: "Dinheiro", pix: "PIX", credit: "Crédito", debit: "Débito", voucher: "Voucher" };

export function RecoverDialog({ open, parked, onPick, onClose }: { open: boolean; parked: Sale[]; onPick: (id: string) => void; onClose: () => void }) {
  return (
    <Dialog open={open} title="Retomar venda guardada" onClose={onClose} width={560}>
      {parked.length === 0 ? <p className="p-4 text-center text-[13px] text-muted">Nenhuma venda guardada.</p> : (
        <div className="max-h-[340px] overflow-y-auto rounded-lg border border-line"><Table cols={[["Itens"], ["Cliente"], ["Total", "text-right"], ["", "text-right"]]}>
          {parked.map((s, i) => (
            <tr key={s.id} className="cursor-pointer hover:bg-hover" onClick={() => { onPick(s.id); onClose(); }}>
              <td className="num font-semibold text-strong">{totals(s).count}</td><td className="text-muted">{s.service?.customerName ?? "—"}</td><td className="num text-right font-semibold whitespace-nowrap text-strong">{brl(totals(s).total)}</td>
              <td className="text-right"><Button size="sm" autoFocus={i === 0}>Retomar</Button></td>
            </tr>
          ))}
        </Table></div>
      )}
    </Dialog>
  );
}
