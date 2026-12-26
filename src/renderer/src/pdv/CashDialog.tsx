/**
 * F6 — caixa, no desenho do STARRP. Gaveta só para administrador (o resto fecha às cegas).
 * Como no pdv_desktop: sangria, suprimento e divergência de abertura ou fechamento são autorizados com a SENHA DO RESTAURANTE
 * (conferida aqui, sem rede) e o comprovante sai na impressora. Reimpressão: o último de cada tipo e os de turnos anteriores.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { busyMessage, type CashClosing, type CashDetail, type CashDoc, type CashSummary, type Reference } from "../../../shared/ipc.ts";
import { brl, parseMoney } from "../../../shared/money.ts";
import { Button, cx, Dialog, Input, Kbd, Page, Table, Tag } from "../ui";
import { ApprovalDialog } from "./Dialogs.tsx";

export type CashOp = "open" | "supply" | "withdrawal" | "close";
const TITLE: Record<CashOp, string> = { open: "Abrir caixa", supply: "Suprimento", withdrawal: "Sangria", close: "Fechar caixa" };
const LABEL: Record<CashOp, string> = { open: "Fundo de troco (R$)", supply: "Valor colocado (R$)", withdrawal: "Valor retirado (R$)", close: "Dinheiro contado na gaveta (R$)" };
const DOC: Record<CashDoc, string> = { opening: "abertura", withdrawal: "sangria", supply: "suprimento", closing: "fechamento" };
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");
const fail = { ok: false as const, error: "Processo principal sem resposta." };

/** Imprime um comprovante; devolve o texto do aviso. */
export async function printCash(doc: CashDoc, id?: string): Promise<{ ok: boolean; text: string }> {
  const r = await window.starchef.cash.print(doc, id).catch(() => fail);
  return r.ok ? { ok: true, text: `Comprovante de ${DOC[doc]} enviado à impressora.` } : { ok: false, text: r.error };
}

/** Uma operação de caixa. Fechar com diferença pede a autorização antes do comprovante. */
export function CashOpDialog({ op, saleInProgress, needPassword, isAdmin, managerOnly = false, onDone, onClose }: {
  op: CashOp | null; saleInProgress: boolean; needPassword: boolean; isAdmin: boolean; /** loja sem senha do restaurante e operador sem cargo de gerente: a divergência fica para o gerente */ managerOnly?: boolean; onDone: (message: string) => void; onClose: () => void;
}) {
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [why, setWhy] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState<(CashClosing & { sessionId: string }) | null>(null);
  const [step, setStep] = useState<"form" | "divergence" | "done">("form");
  const [busy, setBusy] = useState(false);
  const [stations, setStations] = useState<Reference["stations"]>([]);
  const [station, setStation] = useState("");
  /** Os caixas chegam do processo principal, que espera a sincronização do login: até lá o Enter não abre. */
  const [loadingStations, setLoadingStations] = useState(false);
  const [printed, setPrinted] = useState<string | null>(null);
  /** Sangrias e suprimentos deste turno sem a senha do restaurante: o gerente aprova no StarChef (daqui não se sabe se já aprovou). */
  const [unapproved, setUnapproved] = useState(0);
  useEffect(() => {
    if (op !== "close" || needPassword) return setUnapproved(0);
    let alive = true;
    void window.starchef.cash.detail().then((r) => { if (alive && r.ok) setUnapproved(r.data.movements.filter((m) => !m.approved).length); }, () => undefined);
    return () => { alive = false; };
  }, [op, needPassword]);
  /** Liberação conferida e ainda não usada: o processo principal só a gasta quando a operação dá certo. */
  const kept = useRef<string | null>(null);
  const NO_STATION = "Você não está vinculado a nenhum caixa no StarChef. Peça ao gerente e entre de novo.";
  useEffect(() => { if (op) { setValue(""); setReason(""); setWhy(""); setPassword(""); setError(null); setClosing(null); setStep("form"); setPrinted(null); kept.current = null; } }, [op]);
  useEffect(() => {
    if (op !== "open") return;
    let alive = true;
    setLoadingStations(true);
    void window.starchef.cash.stations().catch(() => fail).then((r) => {
      if (!alive) return;
      setLoadingStations(false);
      if (!r.ok) return setError(r.error);
      setStations(r.data);
      setStation((old) => (r.data.some((s) => s.id === old) ? old : r.data.length === 1 ? r.data[0]!.id : ""));
      if (r.data.length === 0) setError(NO_STATION);
    });
    return () => { alive = false; };
  }, [op]);
  const movement = op === "supply" || op === "withdrawal";
  /** Caixa escolhido aberto em outro terminal: a tela bloqueia antes de o StarChef recusar. */
  const chosen = stations.find((s) => s.id === station);
  const blocked = op === "open" && !loadingStations && chosen?.busy ? busyMessage(chosen.name, chosen.busy) : null;

  /** Senha do restaurante → liberação de uso único (conferida no processo principal, sem rede). */
  const grant = async (): Promise<string | null> => {
    if (why.replace(/\s+/g, " ").trim().length < 3) { setError("Escreva a justificativa."); return null; }
    if (!needPassword) return ""; // loja sem senha do restaurante: vale a observação (o StarChef confere o login)
    if (!password && kept.current) return kept.current; // a senha já conferida: só a operação foi recusada (valor, por exemplo)
    if (!password) { setError("Digite a senha do restaurante."); return null; }
    const r = await window.starchef.approval.verify(password, "cash", TITLE[op ?? "close"]).catch(() => fail);
    setPassword("");
    if (!r.ok) { setError(r.error); return null; }
    kept.current = r.data;
    return r.data;
  };
  const finishClosing = async (c: CashClosing & { sessionId: string }, approve: boolean) => {
    if (approve) {
      const g = await grant();
      if (g === null) return;
      const r = await window.starchef.cash.approve("closing", c.sessionId, g, why).catch(() => fail);
      if (!r.ok) return setError(r.error);
      kept.current = null;
      setPrinted("Divergência autorizada. Se o relatório de fechamento não sair na impressora, reimprima no Caixa (F6).");
    } else {
      const p = await printCash("closing", c.sessionId);
      setPrinted(p.ok ? "Relatório de fechamento enviado à impressora." : `Relatório não impresso: ${p.text}`);
    }
    setStep("done");
  };

  const submit = async () => {
    if (step === "done") return onClose();
    if (busy || !op || (op === "open" && loadingStations)) return;
    setBusy(true);
    setError(null);
    try {
      // sem poder autorizar (só gerente, e a loja sem senha): o relatório sai e a divergência fica para o gerente
      if (step === "divergence" && closing) return await finishClosing(closing, !managerOnly);
      const cents = parseMoney(value);
      if (cents === null) return setError("Informe um valor válido.");
      if (op === "close" && saleInProgress) return setError("Finalize, guarde ou cancele a venda atual antes de fechar o caixa.");
      if (op === "open") {
        if (!station) return setError(stations.length === 0 ? NO_STATION : "Escolha o caixa.");
        if (blocked) return;
        const r = await window.starchef.cash.open(cents, station);
        if (!r.ok) return setError(r.error);
        const gap = r.data.openingDifferenceCents;
        onDone(gap ? `Caixa aberto com ${brl(cents)}, mas o fundo não confere com o último fechamento (diferença de ${signed(gap)}): autorize a abertura para vender.` : `Caixa aberto com ${brl(cents)}.`);
        onClose();
      } else if (op === "close") {
        const r = await window.starchef.cash.close(cents);
        if (!r.ok) return setError(r.error);
        setClosing(r.data);
        onDone("Caixa fechado.");
        if (r.data.divergent) setStep("divergence"); // com diferença: só sai daqui autorizado (o comprovante sai depois)
        else { setPrinted("Se o relatório de fechamento não sair na impressora, reimprima no Caixa (F6)."); setStep("done"); }
      } else {
        const approval = needPassword ? await grant() : null;
        if (needPassword && !approval) return;
        const r = await window.starchef.cash.movementApproved(op, cents, reason, { grant: approval ?? undefined, justification: why });
        if (!r.ok) return setError(r.error);
        kept.current = null;
        onDone(`${TITLE[op]} de ${brl(cents)} registrado${needPassword ? " e autorizado com a senha do restaurante" : ": o gerente aprova no StarChef"}. Se o comprovante não sair na impressora, reimprima no Caixa (F6).`);
        onClose();
      }
    } catch {
      setError("Processo principal sem resposta.");
    } finally {
      setBusy(false);
    }
  };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
  const auth = (
    <>
      <label className="flex flex-col gap-1"><span className="label">Justificativa (obrigatória)</span>
        <Input aria-label="Justificativa" value={why} maxLength={300} autoComplete="off" onChange={(e) => { setWhy(e.target.value); setError(null); }} onKeyDown={onEnter} /></label>
      {needPassword && <label className="flex flex-col gap-1"><span className="label">Senha do restaurante</span>
        <span className="relative"><i className="pi pi-lock absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
          <Input type="password" aria-label="Senha do restaurante" value={password} autoComplete="off" className="pl-9" onChange={(e) => { setPassword(e.target.value); setError(null); }} onKeyDown={onEnter} /></span>
        <small className="text-[12px] text-muted">A senha de ações do caixa da loja. Vale sem internet; o StarChef recebe a autorização quando a conexão voltar.</small></label>}
    </>
  );
  const title = step === "divergence" ? "Divergência no fechamento" : step === "done" ? "Caixa fechado" : op ? TITLE[op] : "";
  const main = step === "done" ? "Concluir" : step === "divergence" ? (managerOnly ? "Deixar para o gerente" : "Autorizar divergência") : op ? TITLE[op] : "";

  return (
    <Dialog open={op !== null} title={title} onClose={step === "divergence" ? () => setError(managerOnly ? "Toque em Deixar para o gerente para concluir o fechamento." : "Autorize a divergência para concluir o fechamento.") : onClose} width={440}
      footer={<>
        {step !== "done" && step !== "divergence" && <Button variant="secondary" onClick={onClose}>Voltar <Kbd>Esc</Kbd></Button>}
        <Button variant={op === "close" && step === "form" ? "danger" : "primary"} icon={step === "divergence" ? "pi pi-lock-open" : undefined} loading={busy || (op === "open" && loadingStations)} disabled={!!blocked} onClick={() => void submit()}>{main} <Kbd>Enter</Kbd></Button>
      </>}>
      {step === "done" && closing ? (
        <div className="flex flex-col gap-3" data-closing data-copy>
          {isAdmin && closing.expectedCents !== null ? (
            <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-[14px]">
              <dt className="text-muted">Esperado</dt><dd className="num text-right">{brl(closing.expectedCents)}</dd>
              <dt className="text-muted">Contado</dt><dd className="num text-right">{brl(closing.countedCents)}</dd>
              <dt className="font-bold">Diferença</dt>
              <dd className={cx("num text-right font-bold", (closing.differenceCents ?? 0) < 0 ? "text-danger-text" : "text-success-text")}>{brl(closing.differenceCents ?? 0)}</dd>
            </dl>
          ) : (
            <p className="text-[13.5px]">Contado: <strong className="num text-strong">{brl(closing.countedCents)}</strong>. A conferência com o esperado é do gerente: está no relatório de fechamento.</p>
          )}
          {printed && <p className="text-[12.5px] text-muted"><i className="pi pi-print mr-1.5" />{printed}</p>}
        </div>
      ) : step === "divergence" ? (
        <div className="flex flex-col gap-3" data-divergence>
          <p className="rounded-lg bg-warning-subtle px-3 py-2 text-[13px] font-semibold text-warning-text">
            O dinheiro contado não confere com o esperado{closing?.differenceCents != null ? ` (diferença de ${closing.differenceCents > 0 ? "+" : ""}${brl(closing.differenceCents)}: ${closing.differenceCents > 0 ? "sobra" : "falta"})` : ""}. {managerOnly ? "A loja não tem senha do restaurante: só um gerente autoriza (neste PDV ou no StarChef)." : needPassword ? "Escreva a justificativa e digite a senha do restaurante para autorizar." : "Escreva a justificativa para autorizar."} O relatório de fechamento sai na impressora em seguida.
          </p>
          {!managerOnly && auth}
          {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {op === "open" && loadingStations && <p className="flex items-center gap-2 rounded-lg border border-line bg-card px-3 py-2.5 text-[13px] text-muted"><i className="pi pi-spin pi-spinner" />Buscando seus caixas no StarChef…</p>}
          {op === "open" && !loadingStations && stations.length > 1 && (
            <label className="flex flex-col gap-1"><span className="label">Caixa</span>
              <select className="input" aria-label="Caixa" value={station} onChange={(e) => { setStation(e.target.value); setError(null); }}>
                <option value="">Escolher…</option>
                {stations.map((s) => <option key={s.id} value={s.id}>{s.name}{s.busy ? " (aberto em outro terminal)" : ""}</option>)}
              </select>
            </label>
          )}
          {op === "open" && !loadingStations && stations.length === 1 && !blocked && <p className="flex items-center gap-2 rounded-lg bg-brand-subtle px-3 py-2.5 text-brand-text"><i className="pi pi-wallet" /><strong>{stations[0]!.name}</strong></p>}
          {blocked && <p role="alert" className="flex items-start gap-2 rounded-lg bg-warning-subtle px-3 py-2.5 text-[13px] font-semibold text-warning-text"><i className="pi pi-lock mt-0.5" /><span>{blocked}</span></p>}
          <label className="flex flex-col gap-1">
            <span className="label">{op ? LABEL[op] : ""}</span>
            <Input autoFocus aria-label={op ? LABEL[op] : ""} value={value} inputMode="decimal" autoComplete="off" invalid={!!error} placeholder="0,00" className="h-12 text-[18px] font-bold"
              onChange={(e) => { setValue(e.target.value); setError(null); }} onKeyDown={onEnter} />
            {op === "close" && <small className="text-[12px] text-muted">Conte o dinheiro antes. Com diferença, pede a autorização{needPassword ? " com a senha do restaurante" : ""}.</small>}
            {op === "close" && unapproved > 0 && <p data-unapproved={unapproved} className="mt-1 rounded-lg bg-warning-subtle px-3 py-2 text-[12.5px] font-semibold text-warning-text"><i className="pi pi-exclamation-triangle mr-1.5" />
              {unapproved === 1 ? "Este turno tem 1 sangria ou suprimento feito" : `Este turno tem ${unapproved} sangrias ou suprimentos feitos`} sem a senha do restaurante: o gerente aprova no StarChef, e o fechamento lá só conta os aprovados. Confira com ele antes de fechar, senão a diferença do StarChef sai errada.</p>}
          </label>
          {movement && (
            <label className="flex flex-col gap-1"><span className="label">Motivo</span>
              <Input value={reason} maxLength={200} aria-label="Motivo" autoComplete="off" onChange={(e) => setReason(e.target.value)} onKeyDown={onEnter} /></label>
          )}
          {movement && needPassword && auth}
          {movement && !needPassword && <p className="text-[12px] text-muted"><i className="pi pi-info-circle mr-1" />A loja não tem senha do restaurante: o gerente aprova no StarChef.</p>}
          {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
        </div>
      )}
    </Dialog>
  );
}

export function CashPage({ cash, operator, isAdmin, needPassword, managerOnly = false, saleInProgress, onDone, onReport, onClose }: {
  cash: CashSummary | null; operator: string; isAdmin: boolean; needPassword: boolean; managerOnly?: boolean; saleInProgress: boolean; onDone: (message: string, ok?: boolean) => void; onReport: () => void; onClose: () => void;
}) {
  // Caixa fechado: já abre a abertura. Aberto o caixa, volta para a venda.
  const [op, setOp] = useState<CashOp | null>(cash ? null : "open");
  const [approving, setApproving] = useState<{ id: string; kind: "opening" | "closing" } | null>(null); // turno e o que será autorizado
  const gap = (a: typeof approving) => {
    const s = a && detail?.history.find((x) => x.id === a.id);
    const c = !s ? null : a!.kind === "closing" ? s.differenceCents : s.openingDifferenceCents ?? null;
    return c ? ` (diferença de ${signed(c)})` : "";
  };
  const [detail, setDetail] = useState<CashDetail | null>(null);
  const load = useCallback(() => void window.starchef.cash.detail().then((r) => { if (r.ok) setDetail(r.data); }, () => undefined), []);
  useEffect(load, [load, cash]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || op || document.querySelector("[data-dialog]:not([data-page])")) return;
      const next = ({ "1": "supply", "2": "withdrawal", "3": "close" } as Record<string, CashOp>)[e.key];
      if (next && cash) { e.preventDefault(); setOp(next); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [op, cash]);
  const reprint = async (doc: CashDoc, id?: string) => { const p = await printCash(doc, id); onDone(p.text, p.ok); };

  return (
    <Page label="Caixa" onClose={onClose} className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <header className="flex items-center gap-2.5">
        <button type="button" aria-label="Voltar (Esc)" title="Voltar (Esc)" onClick={onClose} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-arrow-left" /></button>
        <div><h2 className="panel-title">Caixa</h2>
          <p className="text-[13px] text-muted">{cash ? `${cash.station || "Caixa"} · turno aberto por ${operator}` : "Nenhum turno aberto neste terminal."}</p></div>
      </header>

      {/* Toda abertura esperando autorização, do turno aberto ou de um já fechado: sem ela, as vendas do turno não vão ao StarChef. */}
      {(detail?.history ?? []).filter((s) => s.openingPending || s.closingPending).map((s) => (
        <div key={s.id} className="flex flex-wrap items-center gap-3 rounded-[10px] border border-warning bg-warning-subtle px-3.5 py-2.5 text-[13px] text-warning-text" data-opening-pending={s.id}>
          <i className="pi pi-exclamation-triangle" />
          <span className="min-w-0 flex-1">{s.closingPending
            ? <><strong>Fechamento com diferença</strong> no turno aberto em {when(s.openedAt)}: o StarChef só libera o caixa (e as vendas dos turnos seguintes) depois da autorização.</>
            : <><strong>Abertura com diferença</strong> {s.id === cash?.id ? "neste turno" : `no turno aberto em ${when(s.openedAt)}`}, em relação ao último fechamento: o StarChef só recebe as vendas dele depois da autorização.</>}</span>
          {managerOnly ? <span className="shrink-0 text-[12px] font-semibold">Só um gerente autoriza (aqui ou no StarChef)</span> : <Authorize s={s} onClick={setApproving} />}
        </div>
      ))}

      {cash && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2" data-copy>
          <Stat label="Aberto em" value={when(cash.openedAt)} />
          <Stat label="Troco inicial" value={brl(cash.openingCents)} />
          {isAdmin ? <Stat label="Em dinheiro na gaveta agora" value={brl(cash.expectedCents)} brand /> : (
            <div className="flex flex-col gap-1 rounded-[10px] border border-dashed border-line-strong bg-card px-3.5 py-3" data-drawer-hidden>
              <span className="eyebrow">Dinheiro na gaveta</span>
              <strong className="flex items-center gap-1.5 text-[17px] text-strong"><i className="pi pi-eye-slash" /> Oculto</strong>
              <small className="text-[12px] text-muted">Só o administrador vê. No fechamento você conta e informa; a conferência é do gerente.</small>
            </div>
          )}
          <Stat label="Vendas no turno" value={detail ? `${detail.sales} · ${brl(detail.salesCents)}` : "—"} />
        </div>
      )}

      {cash && Boolean(detail?.movements.length) && (
        <Box title="Sangrias e suprimentos deste turno">
          <ul className="flex flex-col text-[13px]" data-copy>
            {detail!.movements.map((m) => (
              <li key={m.id} className="flex items-center gap-3 border-b border-line-subtle px-3.5 py-2 last:border-0">
                <strong className="text-strong">{m.kind === "supply" ? "Suprimento" : "Sangria"}</strong>
                <span className="min-w-0 truncate text-muted">{when(m.at)} · {m.reason || "Sem motivo"}</span>
                <Tag tone={m.approved ? "success" : "warning"}>{m.approved ? "Autorizada" : "Aguardando gerente"}</Tag>
                {!m.sent && <Tag tone="neutral">A enviar</Tag>}
                <span className={cx("num ml-auto font-semibold", m.kind === "withdrawal" ? "text-danger-text" : "text-strong")}>{m.kind === "withdrawal" ? "− " : "+ "}{brl(m.amountCents)}</span>
                <button type="button" title="Reimprimir o comprovante" aria-label="Reimprimir o comprovante" onClick={() => void reprint(m.kind, m.id)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-strong"><i className="pi pi-print" /></button>
              </li>
            ))}
          </ul>
        </Box>
      )}

      {cash ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
          <Action icon="pi pi-arrow-down-left" title="Suprimento" text="Colocar troco na gaveta" k="Alt+1" onClick={() => setOp("supply")} />
          <Action icon="pi pi-arrow-up-right" title="Sangria" text="Retirar dinheiro da gaveta" k="Alt+2" onClick={() => setOp("withdrawal")} />
          <Action icon="pi pi-chart-bar" title="Relatório" text="Vendas deste terminal" onClick={onReport} />
          <Action icon="pi pi-power-off" title="Fechar caixa" text="Contar a gaveta e encerrar o turno" k="Alt+3" danger onClick={() => setOp("close")} />
        </div>
      ) : (
        <div className="flex flex-col items-center gap-2.5 rounded-[10px] border border-line bg-card px-3 py-10 text-center text-muted">
          <i className="pi pi-lock text-[2rem]" />
          <p>Abra o caixa com o troco inicial para começar a vender.</p>
          <Button icon="pi pi-lock-open" onClick={() => setOp("open")}>Abrir caixa</Button>
        </div>
      )}
      <p className="text-[12.5px] text-muted"><i className="pi pi-info-circle mr-1.5" />{needPassword ? "Sangria, suprimento e divergência são autorizados com a senha do restaurante; o comprovante sai na impressora." : "A loja não tem senha do restaurante: sangria, suprimento e divergência esperam o gerente no StarChef."}</p>

      <Box title="Reimprimir comprovantes (o último de cada)">
        <div className="flex flex-wrap gap-2 p-3" data-reprint>
          {(["opening", "withdrawal", "supply", "closing"] as const).map((d) => <Button key={d} size="sm" variant="secondary" icon="pi pi-print" data-doc={d} onClick={() => void reprint(d)}>{({ opening: "Última abertura", withdrawal: "Última sangria", supply: "Último suprimento", closing: "Último fechamento" } as const)[d]}</Button>)}
        </div>
      </Box>

      {Boolean(detail?.history.length) && (
        <Box title="Últimos turnos deste terminal">
          <div className="overflow-x-auto"><Table cols={[["Aberto em"], ["Fechado em"], ["Troco inicial", "text-right"], ["Contado", "text-right"], ...(isAdmin ? [["Diferença", "text-right"] as [string, string]] : []), ["Situação", "text-right"], ["Reimprimir", "text-right"]]}>
            {detail!.history.map((s) => (
              <tr key={s.id} data-history={s.id} className={cx(s.id === cash?.id && "bg-brand-subtle")}>
                <td className="num whitespace-nowrap">{when(s.openedAt)}</td><td className="num whitespace-nowrap">{s.closedAt ? when(s.closedAt) : "em aberto"}</td>
                <td className="num text-right">{brl(s.openingCents)}</td><td className="num text-right">{s.countedCents === null ? "—" : brl(s.countedCents)}</td>
                {isAdmin && <td className={cx("num text-right", (s.differenceCents ?? 0) < 0 && "text-danger-text")}>{s.differenceCents === null ? "—" : brl(s.differenceCents)}</td>}
                <td className="text-right"><Tag tone={s.status === "open" ? "success" : "neutral"}>{s.status === "open" ? "Aberto" : "Fechado"}</Tag>{s.openingPending && <Tag spaced tone="warning">Abertura a autorizar</Tag>}{s.closingPending && <Tag spaced tone="warning">Fechamento a autorizar</Tag>}</td>
                <td className="!py-1 text-right whitespace-nowrap">
                  <Button size="sm" variant="ghost" icon="pi pi-print" onClick={() => void reprint("opening", s.id)}>Abertura</Button>
                  {s.status !== "open" && <Button size="sm" variant="ghost" icon="pi pi-print" onClick={() => void reprint("closing", s.id)}>Fechamento</Button>}
                  {(s.openingPending || s.closingPending) && !managerOnly && <Authorize s={s} onClick={setApproving} />}
                </td>
              </tr>
            ))}
          </Table></div>
        </Box>
      )}
      <CashOpDialog op={op} saleInProgress={saleInProgress} needPassword={needPassword} isAdmin={isAdmin} managerOnly={managerOnly} onClose={() => setOp(null)} onDone={(m) => { onDone(m); load(); if (op === "open") onClose(); }} />
      <ApprovalDialog open={approving !== null} title={approving?.kind === "closing" ? "Autorizar fechamento com diferença" : "Autorizar abertura com diferença"} purpose="cash" reason password={needPassword} confirmLabel="Autorizar" onClose={() => setApproving(null)}
        message={`${approving?.kind === "closing" ? "O valor contado no fechamento não confere com o esperado" : "O fundo de troco contado não confere com o último fechamento deste caixa"}${gap(approving)}. ${needPassword ? "Escreva a justificativa e digite a senha do restaurante." : "Escreva a observação para autorizar."}`}
        onApproved={async (grant, reason) => {
          const r = await window.starchef.cash.approve(approving!.kind, approving!.id, grant ?? "", reason).catch(() => fail);
          if (!r.ok) return r.error;
          onDone(`${approving?.kind === "closing" ? "Fechamento autorizado" : "Abertura autorizada"}. Se o comprovante não sair na impressora, reimprima abaixo.`);
          load();
          return null;
        }} />
    </Page>
  );
}

/** A diferença no aviso de autorização: sobra (+) ou falta (−). */
const signed = (c: number) => `${c > 0 ? "+" : ""}${brl(c)}: ${c > 0 ? "sobra" : "falta"}`;

/** Mesmo botão no aviso de cima e na lista de turnos. */
const Authorize = ({ s, onClick }: { s: { id: string; closingPending?: boolean }; onClick: (a: { id: string; kind: "opening" | "closing" }) => void }) => (
  <Button size="sm" icon="pi pi-lock-open" data-authorize={s.id} onClick={() => onClick({ id: s.id, kind: s.closingPending ? "closing" : "opening" })}>{s.closingPending ? "Autorizar fechamento" : "Autorizar abertura"}</Button>
);
const Stat = ({ label, value, brand }: { label: string; value: string; brand?: boolean }) => (
  <div className={cx("flex flex-col gap-1 rounded-[10px] border px-3.5 py-3", brand ? "border-secondary-border bg-secondary-subtle" : "border-line bg-card")}>
    <span className="eyebrow">{label}</span>
    <strong className={cx("num text-[17px]", brand ? "text-secondary-text" : "text-strong")}>{value}</strong>
  </div>
);
const Box = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="rounded-[10px] border border-line bg-card"><p className="eyebrow border-b border-line-subtle px-3.5 py-2.5">{title}</p>{children}</div>
);
const Action = ({ icon, title, text, k, danger, onClick }: { icon: string; title: string; text: string; k?: string; danger?: boolean; onClick: () => void }) => (
  <button type="button" onClick={onClick}
    className={cx("relative flex flex-col items-start gap-1 rounded-[10px] border border-line bg-card px-3.5 py-3 text-left transition-colors",
      danger ? "hover:border-danger hover:bg-danger-subtle" : "hover:border-brand-border hover:bg-hover")}>
    {k && <Kbd className="absolute top-2.5 right-2.5">{k}</Kbd>}
    <i className={cx(icon, "text-[18px]", danger ? "text-danger-text" : "text-brand")} />
    <strong className="text-[14px] text-strong">{title}</strong>
    <small className="text-[12px] text-muted">{text}</small>
  </button>
);
