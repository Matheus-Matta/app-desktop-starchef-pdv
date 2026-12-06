/** F9 — o que já foi e o que falta enviar ao StarChef, com o motivo de cada pendência. */
import { useCallback, useEffect, useState } from "react";

import type { SyncItem } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { Button, Dialog, Empty, Table, Tag } from "../ui";

const TYPE: Record<string, string> = { "cash.opened": "Abertura de caixa", "cash.withdrawal": "Sangria", "cash.supply": "Suprimento", "cash.closed": "Fechamento de caixa", "cash.approval": "Autorização de caixa", "sale.completed": "Venda", "fiscal_document.updated": "Nota fiscal", "command.items": "Lançamento em comanda", "command.kitchen": "Cozinha da comanda", "command.note": "Observação de comanda", "table.order": "Pedido de mesa", "table.void": "Cancelamento na mesa", "table.release": "Mesa liberada" };
const STATUS: Record<SyncItem["status"], [string, string]> = { pending: ["Na fila", "brand"], sending: ["Enviando", "brand"], failed: ["Sem conexão", "warning"], blocked: ["Recusada", "danger"], sent: ["Enviada", "success"] };

export function SyncDialog({ open, operatorId, onClose }: { open: boolean; operatorId: string; onClose: () => void }) {
  const [items, setItems] = useState<SyncItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void window.starchef.sync.list().then((r) => { if (r.ok) setItems(r.data); else setError(r.error); });
  }, []);
  useEffect(() => {
    if (!open) return;
    setError(null);
    load();
    return window.starchef.sync.onChange(load);
  }, [open, load]);
  const now = async () => {
    setBusy(true);
    const r = await window.starchef.sync.now().catch(() => null);
    setBusy(false);
    if (r && !r.ok) setError(r.error);
    load();
  };
  const discard = async (id: string) => {
    const r = await window.starchef.sync.discard(id);
    if (!r.ok) setError(r.error);
    load();
  };
  const retry = async (id: string) => {
    const r = await window.starchef.sync.retry(id);
    if (!r.ok) setError(r.error);
    load();
  };
  const [note, setNote] = useState<string | null>(null);
  const redo = async (id: string) => {
    const r = await window.starchef.sync.redo(id).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setError(r.ok ? null : r.error);
    setNote(r.ok ? r.data : null);
    load();
  };
  const prioritize = async (id: string) => {
    const r = await window.starchef.sync.prioritize(id).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) setError(r.error);
    load();
  };
  const open_ = items.filter((i) => i.status !== "sent").length;
  return (
    <Dialog open={open} title={`Envio ao StarChef${open_ ? ` (${open_} pendente${open_ > 1 ? "s" : ""})` : ""}`} onClose={onClose} width={760} page={{ hint: "O que já foi e o que falta enviar.", full: true }}
      footer={<Button loading={busy} onClick={() => void now()}>Enviar agora</Button>}>
      {items.length === 0 ? <Empty icon="pi pi-cloud-upload" title="Nada para enviar" /> : (
        <div className="min-h-0 flex-1 overflow-auto">
          <Table min={680} cols={[["Data"], ["Operação"], ["Situação"], ["Motivo"], ["Total", "text-right"], ["Ações", "text-right"]]}>
            {items.map((i) => (
              <tr key={i.id} className="hover:bg-hover" data-sync={i.status}>
                <td className="num whitespace-nowrap">{new Date(i.createdAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</td>
                <td className="font-semibold text-strong">{TYPE[i.type] ?? i.type}{i.saleNumber ? ` ${i.saleNumber}` : ""}</td>
                <td className="whitespace-nowrap"><Tag tone={STATUS[i.status][1]}>{STATUS[i.status][0]}</Tag>{i.priority && <Tag spaced tone="brand">Prioridade</Tag>}</td>
                <td className="text-muted">{i.status !== "sent" && i.operatorId !== operatorId && !i.type.startsWith("command.") ? "Será enviada quando o operador que a fez entrar." : i.reason ?? ""}</td>
                <td className="num text-right font-semibold whitespace-nowrap text-strong">{i.totalCents !== null && brl(i.totalCents)}</td>
                <td className="text-right whitespace-nowrap">
                  {i.status === "blocked" && i.type === "command.items" && <Button variant="ghost" size="sm" title="O StarChef recusou: este item não existe na comanda" onClick={() => void discard(i.id)}>Descartar</Button>}
                  {i.status === "blocked" && i.type === "sale.completed" && i.operatorId === operatorId && (
                    <Button variant="ghost" size="sm" title="Produto mudou no StarChef: refaz com o cadastro de agora, mantendo o valor cobrado (a diferença vira desconto ou acréscimo)" onClick={() => void redo(i.id)}>Refazer</Button>
                  )}
                  {(i.status === "blocked" || i.status === "failed") && <Button variant="ghost" size="sm" onClick={() => void retry(i.id)}>Reenviar</Button>}
                  {i.status !== "sent" && i.status !== "sending" && (i.operatorId === operatorId || i.type.startsWith("command.")) && (
                    <Button variant="ghost" size="sm" icon="pi pi-angle-double-up" title="Fura a vez: vai antes das outras da mesma fila, já" onClick={() => void prioritize(i.id)}>Enviar agora</Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        </div>
      )}
      {error && <p role="alert" className="shrink-0 px-3 pt-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}
      {note && !error && <p role="status" className="shrink-0 px-3 pt-2 text-[12.5px] font-semibold text-success-text">{note}</p>}
      <p className="shrink-0 border-t border-line-subtle p-3 text-[12px] text-muted">Reenviar nunca duplica: cada venda e recebimento leva a mesma identificação em toda tentativa. Duas filas andam juntas: a do caixa (em ordem) e a dos pedidos; venda recusada não trava o fechamento. "Enviar agora" fura a vez na fila dela.</p>
    </Dialog>
  );
}
