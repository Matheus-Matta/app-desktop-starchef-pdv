/** F9 — o que já foi e o que falta enviar ao StarChef, com o motivo de cada pendência. Em páginas, pela data. */
import { useCallback, useEffect, useState } from "react";

import type { LanStatus, SyncPage, SyncQuery } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { Button, cx, Dialog, Empty, Table, Tag } from "../ui";
import { RetryScheduleBar } from "./RetrySchedule.tsx";

const TYPE: Record<string, string> = { "cash.opened": "Abertura de caixa", "cash.withdrawal": "Sangria", "cash.supply": "Suprimento", "cash.closed": "Fechamento de caixa", "cash.approval": "Autorização de caixa", "sale.completed": "Venda", "fiscal_document.updated": "Nota fiscal", "command.items": "Lançamento em comanda", "command.kitchen": "Cozinha da comanda", "command.note": "Observação de comanda", "command.void": "Cancelamento na comanda", "command.link": "Comanda na mesa", "command.transfer": "Troca de mesa", "table.order": "Pedido de mesa", "table.void": "Cancelamento na mesa", "table.release": "Mesa liberada" };
const STATUS: Record<SyncPage["items"][number]["status"], [string, string]> = { pending: ["Na fila", "brand"], sending: ["Enviando", "brand"], failed: ["Sem conexão", "warning"], blocked: ["Recusada", "danger"], sent: ["Enviada", "success"] };
const FILTERS: [NonNullable<SyncQuery["filter"]>, string][] = [["open", "Pendentes"], ["sent", "Enviadas"], ["all", "Todas"]];
const PAGE_SIZE = 50;
const fail = { ok: false as const, error: "Processo principal sem resposta." };

export function SyncDialog({ open, operatorId, onClose }: { open: boolean; operatorId: string; onClose: () => void }) {
  const [data, setData] = useState<SyncPage>({ items: [], total: 0, page: 1, pageSize: PAGE_SIZE, pages: 1 });
  const [counts, setCounts] = useState({ pending: 0, blocked: 0 });
  const [filter, setFilter] = useState<NonNullable<SyncQuery["filter"]>>("open");
  const [order, setOrder] = useState<NonNullable<SyncQuery["order"]>>("newest");
  const [pageNo, setPageNo] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  // Rede da loja: os outros caixas (lan/). Só informa; a fila do StarChef é a de cada caixa.
  const [lan, setLan] = useState<LanStatus | null>(null);
  useEffect(() => {
    if (!open) return;
    const read = () => void window.starchef.lan.status().then((r) => setLan(r.ok ? r.data : null), () => setLan(null));
    read();
    const t = setInterval(read, 5_000);
    return () => clearInterval(t);
  }, [open]);
  const load = useCallback(() => {
    void window.starchef.sync.page({ filter, order, page: pageNo, pageSize: PAGE_SIZE }).then((r) => { if (r.ok) setData(r.data); else setError(r.error); });
    void window.starchef.sync.counts().then((r) => { if (r.ok) setCounts(r.data); });
  }, [filter, order, pageNo]);
  // Ao abrir: as pendentes, se houver; senão tudo. Sempre da primeira página.
  useEffect(() => {
    if (!open) return;
    setError(null);
    setNote(null);
    setPageNo(1);
    void window.starchef.sync.counts().then((r) => setFilter(r.ok && r.data.pending + r.data.blocked === 0 ? "all" : "open"));
  }, [open]);
  useEffect(() => {
    if (!open) return;
    load();
    return window.starchef.sync.onChange(load);
  }, [open, load]);
  const act = async (call: Promise<{ ok: true; data: unknown } | { ok: false; error: string }>) => {
    const r = await call.catch(() => fail);
    setError(r.ok ? null : r.error);
    setNote(r.ok && typeof r.data === "string" ? r.data : null);
    setConfirming(null);
    load();
  };
  const now = async () => {
    setBusy(true);
    await act(window.starchef.sync.now());
    setBusy(false);
  };
  const retryAll = async () => {
    setBusy(true);
    const r = await window.starchef.sync.retryAll().catch(() => fail);
    setBusy(false);
    setConfirming(null);
    setError(r.ok ? null : r.error);
    setNote(r.ok ? (r.data ? `${r.data} operação(ões) de volta à fila, da mais antiga para a mais nova. Enviando…` : "Nada pendente.") : null);
    // vê o envio andar desde a primeira
    setFilter("open");
    setOrder("oldest");
    setPageNo(1);
    load();
  };
  const pick = (f: typeof filter) => { setFilter(f); setPageNo(1); };
  const pending = counts.pending + counts.blocked;
  const { items, total, page, pages } = data;
  const first = total ? (page - 1) * data.pageSize + 1 : 0;
  return (
    <Dialog open={open} title={`Envio ao StarChef${pending ? ` (${pending} pendente${pending > 1 ? "s" : ""})` : ""}`} onClose={onClose} width={760} page={{ hint: "O que já foi e o que falta enviar.", full: true }}
      footer={<>
        {pending > 0 && (confirming === "all"
          ? <Button variant="secondary" loading={busy} data-action="retry-all-confirm" onClick={() => void retryAll()}>Confirmar: reenviar {pending}</Button>
          : <Button variant="secondary" icon="pi pi-replay" data-action="retry-all" title="Recusadas e esperando voltam à fila e vão em ordem, da mais antiga para a mais nova" onClick={() => setConfirming("all")}>Reenviar tudo</Button>)}
        <Button loading={busy} onClick={() => void now()}>Enviar agora</Button>
      </>}>
      {lan && (lan.on || lan.reason) && (
        <div className="mx-3 mb-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-line px-3 py-2 text-[12.5px]" data-lan>
          <strong className="mr-1 text-strong">Rede da loja</strong>
          {!lan.on ? <span className="text-muted">{lan.reason}</span> : lan.peers.length === 0 ? <span className="text-muted">nenhum outro caixa desta loja cadastrado ainda (aparecem depois de entrar neles com internet)</span>
            : lan.peers.map((p) => (
              <span key={p.id} title={p.address ?? undefined} data-lan-peer={p.connected ? "on" : "off"}><Tag tone={p.connected ? "success" : "neutral"}>
                {p.name}: {p.connected ? "conectado" : p.lastSeen ? `sem contato desde ${new Date(p.lastSeen).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}` : "sem contato"}
                {!p.connected && p.reportedAt && Date.now() - Date.parse(p.reportedAt) > 7 * 86_400_000 ? ` · sem falar com o StarChef há ${Math.floor((Date.now() - Date.parse(p.reportedAt)) / 86_400_000)} dias (saiu de uso? revogue em Terminais do PDV)` : ""}
              </Tag></span>
            ))}
          {!!lan.conflicts && <span className="flex w-full flex-wrap items-center gap-2 font-semibold text-danger-text" data-lan-conflicts>{lan.conflicts} venda(s) deste caixa tiveram a comanda liberada depois no grupo: confira na auditoria (lan.conflict) se os itens não foram cobrados de novo.
            <Button size="sm" variant="ghost" onClick={() => void act(window.starchef.lan.conflictsChecked())}>Marcar como conferido</Button></span>}
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 pb-2" data-sync-toolbar>
        {FILTERS.map(([id, label]) => (
          <button key={id} type="button" aria-pressed={filter === id} data-filter={id} onClick={() => pick(id)}
            className={cx("h-8 rounded-full border px-3 text-[12.5px] font-semibold whitespace-nowrap", filter === id ? "border-secondary bg-secondary text-on-secondary" : "border-line-strong bg-card text-body hover:border-secondary")}>
            {label}{id === "open" ? ` (${pending})` : ""}
          </button>
        ))}
        <Button variant="ghost" size="sm" className="ml-auto" icon={order === "newest" ? "pi pi-sort-amount-down" : "pi pi-sort-amount-up-alt"} data-order={order}
          title="Ordena pela data em que aconteceu" onClick={() => { setOrder(order === "newest" ? "oldest" : "newest"); setPageNo(1); }}>
          {order === "newest" ? "Mais recentes primeiro" : "Mais antigas primeiro"}
        </Button>
      </div>
      {items.length === 0 ? <Empty icon="pi pi-cloud-upload" title={filter === "open" ? "Nada para enviar" : "Nada por aqui"} /> : (
        <div className="min-h-0 flex-1 overflow-auto">
          <Table min={680} cols={[["Data"], ["Operação"], ["Situação"], ["Motivo"], ["Total", "text-right"], ["Ações", "text-right"]]}>
            {items.map((i) => (
              <tr key={i.id} className="hover:bg-hover" data-sync={i.status}>
                <td className="num whitespace-nowrap">{new Date(i.createdAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" })}</td>
                <td className="font-semibold text-strong">{TYPE[i.type] ?? i.type}{i.saleNumber ? ` ${i.saleNumber}` : ""}</td>
                <td className="whitespace-nowrap"><Tag tone={STATUS[i.status][1]}>{STATUS[i.status][0]}</Tag>{i.priority && <Tag spaced tone="brand">Prioridade</Tag>}</td>
                <td className="text-muted">{i.move ? <>{i.reason ? `${i.reason} ` : ""}O caixa desta venda já foi fechado: envie no caixa aberto.</>
                  : i.status !== "sent" && i.operatorId !== operatorId && !i.late && !i.type.startsWith("command.") && !i.type.startsWith("table.") && i.type !== "fiscal_document.updated" ? "Será enviada quando o operador que a fez entrar." : i.reason ?? ""}</td>
                <td className="num text-right font-semibold whitespace-nowrap text-strong">{i.totalCents !== null && brl(i.totalCents)}</td>
                <td className="text-right whitespace-nowrap">
                  {i.move && (confirming === i.id
                    ? <Button variant="danger" size="sm" data-action="move-cash-confirm" title="O valor entra no turno aberto no StarChef; a venda e o fechamento do turno dela aqui não mudam" onClick={() => void act(window.starchef.sync.moveToOpenCash(i.id))}>Confirmar</Button>
                    : <Button variant="ghost" size="sm" data-action="move-cash" icon="pi pi-arrow-right" title="O caixa desta venda já foi fechado: ela vai no caixa aberto agora, em seu nome" onClick={() => setConfirming(i.id)}>Enviar no caixa aberto</Button>)}
                  {i.status === "blocked" && (i.type.startsWith("command.") || i.type.startsWith("table.") || i.type.startsWith("cash.")) && <Button variant="ghost" size="sm" title={i.type.startsWith("cash.") ? "Caixa que nunca abriu no StarChef e já foi fechado aqui" : i.type === "command.items" ? "O StarChef recusou: este item não existe na comanda" : i.type.startsWith("table.") ? "O StarChef recusou: descartar deixa a mesa como está lá" : "O StarChef recusou: descartar deixa a comanda como está lá"} onClick={() => void act(window.starchef.sync.discard(i.id))}>Descartar</Button>}
                  {i.status === "blocked" && i.type === "sale.completed" && (i.operatorId === operatorId || i.late) && !i.move && (
                    <Button variant="ghost" size="sm" title="Produto mudou no StarChef: refaz com o cadastro de agora, mantendo o valor cobrado (a diferença vira desconto ou acréscimo)" onClick={() => void act(window.starchef.sync.redo(i.id))}>Refazer</Button>
                  )}
                  {(i.status === "blocked" || i.status === "failed") && <Button variant="ghost" size="sm" onClick={() => void act(window.starchef.sync.retry(i.id))}>Reenviar</Button>}
                  {i.status !== "sent" && i.status !== "sending" && (i.operatorId === operatorId || i.late || i.type.startsWith("command.") || i.type.startsWith("table.") || i.type === "fiscal_document.updated") && (
                    <Button variant="ghost" size="sm" icon="pi pi-angle-double-up" title="Fura a vez: vai antes das outras da mesma fila, já" onClick={() => void act(window.starchef.sync.prioritize(i.id))}>Enviar agora</Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        </div>
      )}
      <div className="flex shrink-0 items-center gap-2 border-t border-line-subtle px-3 py-2 text-[12.5px] text-muted" data-pager={`${page}/${pages}`}>
        <span className="num">{total ? `${first}–${first + items.length - 1} de ${total}` : "0 itens"}</span>
        <span className="ml-auto num">Página {page} de {pages}</span>
        <Button variant="ghost" size="sm" icon="pi pi-angle-double-left" aria-label="Primeira página" disabled={page <= 1} onClick={() => setPageNo(1)} />
        <Button variant="ghost" size="sm" icon="pi pi-angle-left" aria-label="Página anterior" disabled={page <= 1} onClick={() => setPageNo(page - 1)} />
        <Button variant="ghost" size="sm" icon="pi pi-angle-right" aria-label="Próxima página" disabled={page >= pages} onClick={() => setPageNo(page + 1)} />
        <Button variant="ghost" size="sm" icon="pi pi-angle-double-right" aria-label="Última página" disabled={page >= pages} onClick={() => setPageNo(pages)} />
      </div>
      {error && <p role="alert" className="shrink-0 px-3 pt-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}
      {note && !error && <p role="status" className="shrink-0 px-3 pt-2 text-[12.5px] font-semibold text-success-text">{note}</p>}
      <div className="shrink-0 border-t border-line-subtle px-3 pt-2"><RetryScheduleBar open={open} kind="sync" /></div>
      <p className="shrink-0 p-3 text-[12px] text-muted">Reenviar nunca duplica: cada venda e recebimento leva a mesma identificação em toda tentativa. Duas filas andam juntas: a do caixa (em ordem) e a dos pedidos; venda recusada não trava o fechamento. "Enviar agora" fura a vez na fila dela. Venda de um caixa já fechado vai no turno dela, mesmo com outro operador logado (o StarChef refaz o fechamento daquele turno); se ele não aceitar lá, a sua vai sozinha no caixa aberto e a de outro operador espera você decidir.</p>
    </Dialog>
  );
}
