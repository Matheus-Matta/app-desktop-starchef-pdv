/**
 * Cancelar venda concluída: motivo obrigatório (vai à SEFAZ quando há nota) e a senha do restaurante, salvo loja que cancela sem senha.
 * Loja sem senha do restaurante cadastrada (e sem cancelar sem senha): a tela diz que é pelo StarChef, em vez de pedir uma senha que não existe. Só online.
 */
import { useEffect, useState } from "react";

import type { SaleSummary } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { Button, cx, Dialog, Input, Kbd } from "../ui";

const REASONS = ["Cliente desistiu da compra", "Venda lançada com erro", "Pagamento recusado pelo cliente"];

export function CancelOrderDialog({ sale, needPassword = true, noPassword = false, onDone, onClose }: { sale: SaleSummary | null; needPassword?: boolean; /** a loja não tem senha do restaurante cadastrada */ noPassword?: boolean; onDone: (message: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  /** Pede senha, mas a loja não tem: não há como autorizar aqui. */
  const blocked = needPassword && noPassword;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (sale) { setReason(""); setPassword(""); setError(null); } }, [sale]);
  const submit = async () => {
    if (!sale || busy) return;
    const why = reason.replace(/\s+/g, " ").trim();
    if (why.length < 15) return setError("Escreva o motivo com pelo menos 15 caracteres (exigência da SEFAZ).");
    if (blocked) return;
    if (needPassword && !password) return setError("Digite a senha do restaurante.");
    setBusy(true);
    setError(null);
    const r = await window.starchef.sales.cancel({ saleId: sale.id, reason: why, cashPassword: password }).catch(() => null);
    setPassword("");
    setBusy(false);
    if (!r?.ok) return setError(r ? r.error : "Processo principal sem resposta.");
    onDone(`Venda ${sale.number} cancelada. Devolva ${brl(sale.totalCents)} ao cliente.`);
    onClose();
  };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
  return (
    <Dialog open={sale !== null} title={sale ? `Cancelar venda ${sale.number} — ${brl(sale.totalCents)}` : ""} onClose={onClose} width={480}
      footer={<><Button variant="secondary" onClick={onClose}>Voltar <Kbd>Esc</Kbd></Button><Button variant="danger" loading={busy} disabled={blocked} onClick={() => void submit()}>Cancelar venda <Kbd>Enter</Kbd></Button></>}>
      <div className="flex flex-col gap-3 text-[13px]" data-cancel-order>
        {sale?.note === "authorized" && <p className="rounded-lg bg-warning-subtle px-3 py-2 font-semibold text-warning-text">A NFC-e também será cancelada na SEFAZ. O prazo costuma ser de 30 minutos.</p>}
        <label className="flex flex-col gap-1"><span className="label">Motivo (obrigatório, 15 a 255 caracteres)</span>
          <Input autoFocus aria-label="Motivo" maxLength={255} value={reason} onChange={(e) => { setReason(e.target.value); setError(null); }} onKeyDown={onEnter} />
          <span className="flex flex-wrap gap-1.5 pt-1">{REASONS.map((r) => <button key={r} type="button" data-reason={r} onClick={() => setReason(r)} className={cx("h-7 rounded-full border px-2.5 text-[12px] font-semibold", reason === r ? "border-secondary bg-secondary-subtle text-secondary-text" : "border-line text-body hover:border-line-strong")}>{r}</button>)}</span>
        </label>
        {blocked && <p role="alert" data-no-password className="rounded-lg bg-warning-subtle px-3 py-2 font-semibold text-warning-text">
          Esta loja não tem senha do restaurante cadastrada no StarChef: cancele esta venda pelo StarChef, ou peça ao gerente para cadastrar a senha (ou ligar “Cancelar item e pedido sem senha”) e sincronize este caixa (Ctrl + R).</p>}
        {needPassword && !blocked && <label className="flex flex-col gap-1"><span className="label">Senha do restaurante</span>
          <span className="relative">
            <i className="pi pi-lock absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
            <Input type="password" aria-label="Senha do restaurante" autoComplete="off" className="pl-9" value={password} onChange={(e) => { setPassword(e.target.value); setError(null); }} onKeyDown={onEnter} />
          </span>
          <small className="text-[12px] text-muted">A senha de ações do caixa, cadastrada na loja no StarChef.</small>
        </label>}
        {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
      </div>
    </Dialog>
  );
}
