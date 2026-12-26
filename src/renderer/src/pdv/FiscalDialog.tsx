/**
 * F8 › Nota fiscal — nota fiscal deste terminal. Vem do StarChef: emitente, regime, ambiente, perfis, o CSC (rota própria,
 * cifrado neste PC) e quem emite ("Emitir pelo Comunicador local", de cada PDV). Digitado aqui: certificado A1 e senha (vão para
 * o Comunicador Fiscal) e a série própria do terminal.
 * A nota sai pelo Comunicador Fiscal aberto à parte neste PC: o endereço e o token dele também ficam aqui.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import type { FiscalDoc, FiscalDocPage, FiscalStatusInfo } from "../../../shared/ipc.ts";
import { brl } from "../../../shared/money.ts";
import { Button, cx, Dialog, Input, Table, Tag } from "../ui";
import { RetryScheduleBar } from "./RetrySchedule.tsx";
import { VoidPanel } from "./VoidPanel.tsx";

const STATUS: Record<FiscalDoc["status"], [string, string]> = {
  pending: ["Na fila", "brand"], sending: ["Enviando", "brand"], authorized: ["Autorizada", "success"], contingency: ["Contingência", "warning"],
  uncertain: ["Conferindo", "warning"], rejected: ["Recusada", "danger"], blocked: ["Bloqueada", "danger"], cancelled: ["Cancelada", "neutral"],
};

const PAGE_SIZE = 50;
/** "14:02" hoje; "18/12 14:02" em outro dia. */
const when = (iso: string) => {
  const d = new Date(iso), today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString("pt-BR", today ? { hour: "2-digit", minute: "2-digit" } : { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
};
const MANAGED = { off: "Fechado", starting: "Abrindo…", running: "Aberto", error: "Com problema" } as const;
const SOURCE = { ok: "conferido", needs_manager: "falta um gerente entrar neste caixa", not_configured: "não cadastrado no StarChef", old_server: "StarChef sem a entrega do A1", refused: "recusado", unknown: "ainda não conferido" } as const;

/** Contingência tem 24 h para ser transmitida. */
const deadline = (d: FiscalDoc) => (d.status === "contingency" && d.contingencyAt ? ` · até ${new Date(Date.parse(d.contingencyAt) + 86_400_000).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}` : "");

/** Quem emite as vendas deste PDV (F8 › "Emitir pelo Comunicador local"): decidido em cada terminal, não no restaurante. */
const MODE = {
  terminal: "Quem emite: este terminal, pelo Comunicador local — inclusive em contingência. A nuvem não emite as vendas daqui.",
  cloud: "Quem emite: a nuvem (StarChef), o padrão. A venda vai paga e o StarChef emite a nota. Para emitir aqui, ligue \"Emitir pelo Comunicador local\" abaixo.",
  none: "Nota desligada: o provedor do StarChef é Manual (não transmite). Para emitir, ligue \"Emitir pelo Comunicador local\" abaixo.",
} as const;
const CLOUD_STATE: Record<string, [string, string]> = {
  issued: ["Autorizada", "success"], authorized: ["Autorizada", "success"], pending: ["Na SEFAZ", "warning"], processing: ["Na SEFAZ", "warning"],
  not_emitted: ["Não emitida", "warning"], configuration_error: ["Cadastro incompleto", "danger"], rejected: ["Recusada", "danger"], error: ["Erro", "danger"], cancelled: ["Cancelada", "neutral"],
};

export function FiscalDialog({ open, onSaved, onClose }: { open: boolean; onSaved: (message: string) => void; onClose: () => void }) {
  const [info, setInfo] = useState<FiscalStatusInfo | null>(null);
  const [cert, setCert] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [series, setSeries] = useState("");
  const [next, setNext] = useState("");
  const nextTouched = useRef(false);
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [conn, setConn] = useState<{ busy: boolean; message: string | null; ok: boolean }>({ busy: false, message: null, ok: false });

  // Comunicador lento: a releitura de 2 s não empilha consultas (só a de abrir e a depois de uma ação passam na frente).
  const reading = useRef(false);
  const load = useCallback(async (fill: boolean, tick = false) => {
    if (tick && reading.current) return;
    reading.current = true;
    const r = await window.starchef.fiscal.info(true).catch(() => null).finally(() => { reading.current = false; });
    if (!r?.ok) return setError(r ? r.error : "Processo principal sem resposta.");
    setInfo(r.data);
    // Notas saindo com a F8 aberta: o próximo número acompanha, a não ser que o operador o esteja trocando.
    if (fill) nextTouched.current = false;
    if (!nextTouched.current) setNext(String(r.data.nextNumber));
    if (!fill) return;
    setUrl(r.data.communicator?.url ?? "http://127.0.0.1:8030");
    setSeries(r.data.series ? String(r.data.series) : "");
    setEnabled(r.data.enabled);
  }, []);
  useEffect(() => {
    if (!open) return;
    setCert(null);
    setPassword("");
    setToken("");
    setConn({ busy: false, message: null, ok: false });
    setError(null);
    void load(true);
    const timer = setInterval(() => void load(false, true), 2000);
    return () => clearInterval(timer);
  }, [open, load]);

  const pick = async () => {
    const r = await window.starchef.fiscal.pickCertificate().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) return setError(r.error);
    if (r.data) setCert(r.data);
  };
  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await window.starchef.fiscal.save({ password, cscToken: "", cscId: "", series: Number(series), nextNumber: Number(next), enabled });
      if (!r.ok) return setError(r.error);
      setCert(null);
      setPassword("");
      onSaved(enabled ? "Nota fiscal configurada e ligada neste terminal." : "Nota fiscal configurada (desligada).");
      await load(true);
    } catch {
      setError("Processo principal sem resposta.");
    } finally {
      setBusy(false);
    }
  };
  const connect = async () => {
    if (conn.busy) return;
    setConn({ busy: true, message: null, ok: false });
    const r = await window.starchef.fiscal.connect({ url, token }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) return setConn({ busy: false, message: r.error, ok: false });
    setToken("");
    setConn({ busy: false, ok: r.data.ok, message: r.data.ok ? `Conectado ao Comunicador Fiscal (${r.data.engine}).` : r.data.message });
    await load(false);
  };
  const managed = info?.managed, source = info?.certificateSource;
  const pickMode = async (mode: "managed" | "external") => {
    if (conn.busy || (mode === "managed") === managed?.active) return;
    setConn({ busy: true, message: null, ok: false });
    const r = await window.starchef.fiscal.communicatorMode(mode).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setConn(r.ok ? { busy: false, ok: r.data.ok, message: r.data.ok ? null : r.data.message } : { busy: false, ok: false, message: r.error });
    await load(false);
  };
  const [updating, setUpdating] = useState(false);
  // "Revalidar configuração": o que cada etapa achou
  const [checks, setChecks] = useState<string[] | null>(null);
  const [revalidating, setRevalidating] = useState(false);
  const revalidate = async () => {
    setRevalidating(true);
    const r = await window.starchef.fiscal.revalidate().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setRevalidating(false);
    if (!r.ok) return setError(r.error);
    setChecks(r.data);
    await load(false);
  };
  const checkUpdate = async () => {
    setUpdating(true);
    const r = await window.starchef.fiscal.communicatorUpdate().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setUpdating(false);
    if (!r.ok) setError(r.error);
    await load(false);
  };
  const repair = async () => {
    setConn({ busy: true, message: null, ok: false });
    const r = await window.starchef.fiscal.repair().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setConn(r.ok ? { busy: false, ok: r.data.ok, message: r.data.ok ? "Comunicador reaberto." : r.data.message } : { busy: false, ok: false, message: r.error });
    await load(false);
  };
  const [fetching, setFetching] = useState(false);
  const download = async () => {
    setFetching(true);
    const r = await window.starchef.fiscal.certificate().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setFetching(false);
    if (!r.ok) return setError(r.error);
    setError(null);
    if (r.data.status === "ok") onSaved("Certificado A1 do StarChef conferido neste caixa.");
    await load(false);
  };
  const chooseFolder = async (clear: boolean) => {
    const r = await window.starchef.fiscal.xmlFolder({ clear }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) return setError(r.error);
    if (clear) onSaved("A gravação automática dos XMLs foi desligada. O que já está na pasta continua lá.");
    else if (r.data.path) onSaved(r.data.error ? r.data.error : `XMLs sendo gravados em ${r.data.path}.`);
    await load(false);
  };
  // As notas, em páginas: tudo o que este terminal emitiu. Relidas junto da situação (a cada 2 s com a F8 aberta).
  const [list, setList] = useState<"issued" | "failed">("issued");
  const [pageNo, setPageNo] = useState(1);
  const [search, setSearch] = useState("");
  const [docs, setDocs] = useState<FiscalDocPage | null>(null);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [redoing, setRedoing] = useState(false);
  const loadDocs = useCallback(async () => {
    const r = await window.starchef.fiscal.documents({ list, page: pageNo, pageSize: PAGE_SIZE, search }).catch(() => null);
    if (r?.ok) setDocs(r.data);
  }, [list, pageNo, search]);
  useEffect(() => {
    if (!open) return;
    void loadDocs();
    const timer = setInterval(() => void loadDocs(), 2000);
    return () => clearInterval(timer);
  }, [open, loadDocs]);
  useEffect(() => { if (open) { setPageNo(1); setSearch(""); setNote(null); setConfirming(false); } }, [open]);
  const retry = async (id: string) => {
    const r = await window.starchef.fiscal.retry(id).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) return setError(r.error);
    await Promise.all([load(false), loadDocs()]);
  };
  const retryAll = async () => {
    setRedoing(true);
    const r = await window.starchef.fiscal.retryAll().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setRedoing(false);
    setConfirming(false);
    if (!r.ok) { setNote(null); return setError(r.error); }
    setError(null);
    setNote({ ok: r.data.skipped === 0, text: `${r.data.done} nota(s) refeita(s) com o cadastro de agora e de volta à fila.${r.data.skipped ? ` ${r.data.skipped} não: ${r.data.reasons.join(" · ")}${r.data.skipped > r.data.reasons.length ? " · …" : ""}` : ""}` });
    await Promise.all([load(false), loadDocs()]);
  };

  const [month, setMonth] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; });
  const exportXml = async () => {
    const r = await window.starchef.fiscal.exportXml(month).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) return setError(r.error);
    if (r.data) onSaved(`${r.data.files} XML(s) exportado(s)${r.data.missing ? `; ${r.data.missing} nota(s) sem XML aqui` : ""}.`);
  };
  const kit = info?.kit;
  const shown = docs?.items ?? [];
  const first = docs ? (docs.page - 1) * docs.pageSize + 1 : 0;
  return (
    <Dialog open={open} title="Nota fiscal (NFC-e)" onClose={onClose} width={900} page={{ hint: "Certificado, série e notas deste terminal. O CSC vem do StarChef." }} footer={<Button loading={busy} disabled={!kit} onClick={() => void save()}>Salvar</Button>}>
      <div className="flex flex-wrap gap-1.5" data-fiscal={info?.ready ? "ready" : "not-ready"}>
        <Tag tone={info?.emitter.ok ? "success" : "warning"}>{info?.emitter.ok ? `Comunicador: ${info.emitter.engine}` : "Comunicador desconectado"}</Tag>
        {info?.emitter.ok && info.emitter.engine === "simulador" && <Tag tone="danger">SEFAZ SIMULADA: notas de teste, não vão ao StarChef</Tag>}
        {kit && <Tag tone={kit.environment === "1" ? "danger" : "brand"}>{kit.environment === "1" ? "PRODUÇÃO" : "Homologação"}</Tag>}
        {info && <Tag tone={info.sefaz.state === "online" ? "success" : info.sefaz.state === "offline" ? "danger" : "neutral"}><span title={info.sefaz.message}>SEFAZ: {info.sefaz.state === "online" ? "em operação" : info.sefaz.state === "offline" ? "fora" : "não consultada"}</span></Tag>}
        {info?.kitVersion && <Tag tone="neutral">Cadastro fiscal v{info.kitVersion.version} de {new Date(info.kitVersion.at).toLocaleDateString("pt-BR")}</Tag>}
        {info?.contingencyDue && <Tag tone="danger">Contingência: transmitir até {new Date(info.contingencyDue).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}</Tag>}
        <Tag tone={info?.certificate ? (info.certificate.expired ? "danger" : "success") : "warning"}>{info?.certificate ? `A1 até ${info.certificate.until}` : "Sem certificado"}</Tag>
        <Tag tone={info?.csc ? "success" : "warning"}>{info?.csc ? "CSC do StarChef" : "Sem CSC no StarChef"}</Tag>
        {info?.emission && <Tag tone={info.emission === "cloud" ? "brand" : "neutral"}>{info.emission === "cloud" ? "Nota: pela nuvem (StarChef)" : info.emission === "terminal" ? "Nota: por este terminal" : "Nota: desligada"}</Tag>}
      </div>
      {info?.revoked && <p role="alert" data-revoked className="mt-2 rounded-lg bg-danger-subtle px-3 py-2 text-[13px] font-semibold text-danger-text">Este terminal foi revogado no StarChef: a emissão de NFC-e aqui foi desligada e o certificado saiu do comunicador. Para voltar a emitir, reative o terminal em StarChef › Terminais do PDV e ligue a emissão de novo.</p>}
      {info && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-hover px-3 py-2 text-[12.5px] text-body" data-fiscal-diagnosis>
          {info.emission === "terminal" && <span>Série <strong className="num text-strong">{info.series || "—"}</strong> · próximo nº <strong className="num text-strong">{info.nextNumber}</strong></span>}
          <span>{info.pending ? `${info.pending} nota(s) sem resolver` : "Nenhuma nota pendente"}{info.oldest && <> · a mais antiga: venda {info.oldest.saleNumber}{info.oldest.number ? ` (nº ${info.oldest.number})` : ""}, {STATUS[info.oldest.status as FiscalDoc["status"]]?.[0] ?? info.oldest.status} desde {when(info.oldest.at)}</>}</span>
          <span className="text-muted">Comunicador ok {info.communicatorOkAt ? `às ${when(info.communicatorOkAt)}` : "— ainda não"} · SEFAZ consultada {info.sefaz.at ? `às ${when(info.sefaz.at)}` : "— ainda não"}</span>
          <Button variant="ghost" size="sm" icon="pi pi-verified" className="ml-auto" loading={revalidating} onClick={() => void revalidate()}>Revalidar configuração</Button>
          {checks && <ul className="w-full list-disc pl-5 text-[12px]" data-revalidate>{checks.map((c) => <li key={c}>{c}</li>)}</ul>}
        </div>
      )}

      <section className="mt-3 rounded-lg border border-line p-3 text-[13px]" data-communicator={info?.emitter.ok ? "ok" : "off"} data-managed={managed?.active ? "on" : "off"}>
        <h3 className="eyebrow mb-1">Comunicador Fiscal</h3>
        {managed?.available && (
          <div role="radiogroup" aria-label="Qual comunicador" className="mb-2 flex flex-wrap gap-1.5">
            {([["managed", "O do StarChef (vem instalado)"], ["external", "Outro, instalado à parte"]] as const).map(([id, label]) => (
              <button key={id} type="button" role="radio" aria-checked={(id === "managed") === managed.active} data-mode={id} onClick={() => void pickMode(id)}
                className={cx("h-8 rounded-full border px-3 text-[12.5px] font-semibold", (id === "managed") === managed.active ? "border-secondary bg-secondary text-on-secondary" : "border-line-strong bg-card text-body hover:border-secondary")}>{label}</button>
            ))}
          </div>
        )}
        {managed?.active ? (
          <div className="flex flex-wrap items-center gap-2" data-managed-state={managed.state}>
            <Tag tone={managed.state === "running" ? "success" : managed.state === "error" ? "danger" : "warning"}>{MANAGED[managed.state]}</Tag>
            {managed.version && <span className="text-[12px] text-muted">versão {managed.version}</span>}
            {managed.port && <span className="num text-[12px] text-muted">127.0.0.1:{managed.port}</span>}
            <Button variant="ghost" size="sm" icon="pi pi-refresh" className="ml-auto" loading={conn.busy} onClick={() => void repair()}>Reparar</Button>
            <p className="w-full text-[12px] text-muted">Abre e fecha junto com o StarChef Desktop, só neste computador. Ninguém digita porta nem token.</p>
            {managed.update && managed.update.state !== "off" && (
              <div className="flex w-full flex-wrap items-center gap-2 text-[12px]" data-communicator-update={managed.update.state}>
                <span className={managed.update.state === "error" ? "text-danger-text" : managed.update.state === "updated" ? "text-success-text" : "text-muted"}>
                  {managed.update.message || (managed.update.state === "current" ? "Comunicador na versão mais nova" : managed.update.state === "checking" ? "Buscando versão nova do comunicador…" : "Atualiza sozinho a cada 6 horas")}
                  {managed.update.checkedAt && ` · buscado às ${new Date(managed.update.checkedAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`}
                </span>
                <Button variant="ghost" size="sm" icon="pi pi-cloud-download" className="ml-auto" loading={updating} onClick={() => void checkUpdate()}>Verificar atualização</Button>
              </div>
            )}
          </div>
        ) : (<>
        <p className="mb-2 text-[12px] text-muted">Abra o Comunicador Fiscal neste computador e deixe-o aberto. O endereço e o token estão na tela Acesso dele.</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="w-[220px]">Endereço<Input aria-label="Endereço do comunicador" value={url} autoComplete="off" placeholder="http://127.0.0.1:8030" onChange={(e) => setUrl(e.target.value)} /></label>
          <label className="min-w-[220px] flex-1">Token{info?.communicator?.token && <Tag spaced tone="success">guardado</Tag>}
            <Input type="password" aria-label="Token do comunicador" value={token} autoComplete="off" placeholder={info?.communicator?.token ? "•••••• (digite para trocar)" : "Cole o token"} onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void connect(); } }} /></label>
          <Button variant="secondary" icon="pi pi-link" loading={conn.busy} onClick={() => void connect()}>Salvar e testar</Button>
        </div>
        </>)}
        {(conn.message ?? (!info?.emitter.ok ? info?.emitter.message : null)) && (
          <p role="status" className={`mt-2 text-[12.5px] font-semibold ${conn.message ? (conn.ok ? "text-success-text" : "text-danger-text") : "text-warning-text"}`}>{conn.message ?? info?.emitter.message}</p>
        )}
      </section>

      {info && !kit && <p className="mt-3 text-[13px] text-warning-text">Esta loja não tem configuração fiscal de NFC-e ativa no StarChef, ou ela ainda não foi baixada.</p>}
      {kit && (
        <>
          <p className="mt-3 text-[13px] text-body">{kit.legalName} · {kit.cnpj} · {kit.uf}</p>
          {kit.missing.length > 0 && <p className="mt-1 text-[12.5px] font-semibold text-danger-text">Complete no cadastro do StarChef: {kit.missing.join(", ")}.</p>}
          {info?.emission && <p className="mt-1 text-[12.5px] text-muted" data-emission={info.emission}>{MODE[info.emission]}</p>}
          <div className="mt-3 grid grid-cols-2 gap-2 text-[13px]">
            <div className="col-span-2 flex flex-wrap items-center gap-2 rounded-md bg-hover px-2 py-1.5" data-certificate-source={source?.status ?? "unknown"}>
              <span className="font-semibold text-strong">Certificado A1 do StarChef:</span>
              {source?.status === "ok" && source.until ? <Tag tone="success">válido até {new Date(source.until).toLocaleDateString("pt-BR")}</Tag> : <Tag tone={source?.status === "ok" ? "success" : "warning"}>{SOURCE[source?.status ?? "unknown"]}</Tag>}
              {source?.at && <span className="text-[12px] text-muted">recebido em {new Date(source.at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}</span>}
              <Button variant="ghost" size="sm" icon="pi pi-cloud-download" className="ml-auto" loading={fetching} title="Só gerente ou administrador" onClick={() => void download()}>Baixar do StarChef</Button>
              {source?.message && <p className="w-full text-[12px] text-warning-text">{source.message}</p>}
            </div>
            <div className="col-span-2 flex items-end gap-2">
              <Button variant="secondary" icon="pi pi-file" onClick={() => void pick()}>{cert ?? "Escolher certificado A1 (.pfx)"}</Button>
              <label className="flex-1">Senha do certificado<Input type="password" autoComplete="off" aria-label="Senha do certificado" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            </div>
            <p className="col-span-2 text-[12px] text-muted">Sem o A1 no StarChef, escolha o arquivo aqui. O certificado e a senha vão para o Comunicador Fiscal e ficam só nele. O CSC{kit.cscId ? ` (ID ${kit.cscId})` : ""} vem do cadastro fiscal do StarChef e vai junto em cada nota.</p>
            <label>Série deste terminal<Input aria-label="Série" value={series} inputMode="numeric" disabled={info?.seriesFromServer} title={info?.seriesFromServer ? "Dada pelo StarChef: só deste PDV" : undefined} onChange={(e) => setSeries(e.target.value)} /></label>
            <label>Próximo número<Input aria-label="Próximo número" value={next} inputMode="numeric" onChange={(e) => { nextTouched.current = true; setNext(e.target.value); }} /></label>
            <p className="col-span-2 text-[12px] text-muted">{info?.seriesFromServer
              ? "Série dada pelo StarChef: só este PDV a usa, então dois terminais nunca repetem número."
              : `A série precisa ser só deste terminal. O StarChef já usa: ${kit.backendSeries.join(", ")}.`}</p>
            <label className="col-span-2 flex items-center gap-2"><input type="checkbox" aria-label="Emitir pelo Comunicador local" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Emitir pelo Comunicador local (este PDV emite a NFC-e das suas vendas, contingência inclusive; desligado, a nuvem emite)</label>
          </div>
        </>
      )}
      {error && <p role="alert" className="mt-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}

      <section className="mt-3 rounded-lg border border-line p-3 text-[13px]" data-xml-folder={info?.xmlFolder?.path ? "on" : "off"}>
        <h3 className="eyebrow mb-1">Pasta dos XMLs</h3>
        <p className="mb-2 text-[12px] text-muted">Cada nota é gravada sozinha, separada por mês e dia: <span className="font-mono">pasta\112026\26\</span>. Entram a autorizada, a de contingência (trocada pela autorizada depois), o cancelamento e a inutilização.</p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-strong" title={info?.xmlFolder?.path ?? ""}>{info?.xmlFolder?.path ?? "Nenhuma pasta escolhida"}</span>
          {info?.xmlFolder?.path && <Tag tone={info.xmlFolder.pending ? "warning" : "success"}>{info.xmlFolder.pending ? `${info.xmlFolder.pending} a gravar` : "Em dia"}</Tag>}
          <Button variant="secondary" icon="pi pi-folder-open" onClick={() => void chooseFolder(false)}>{info?.xmlFolder?.path ? "Trocar pasta" : "Escolher pasta"}</Button>
          {info?.xmlFolder?.path && <Button variant="ghost" onClick={() => void chooseFolder(true)}>Parar de gravar</Button>}
        </div>
        {info?.xmlFolder?.error && <p role="alert" className="mt-2 text-[12.5px] font-semibold text-danger-text">{info.xmlFolder.error}</p>}
      </section>

      <div className="mt-3 flex items-end gap-2 text-[13px]"><label>XMLs do mês<Input type="month" aria-label="Mês dos XMLs" value={month} onChange={(e) => setMonth(e.target.value)} /></label><Button variant="secondary" onClick={() => void exportXml()}>Exportar XMLs</Button></div>
      <div role="tablist" aria-label="Notas deste terminal" className="mt-4 mb-2 flex gap-1 border-b border-line">
        {([["issued", "Emitidas", docs?.counts.issued ?? 0], ["failed", "Com erro", docs?.counts.failed ?? 0]] as const).map(([id, label, n]) => (
          <button key={id} type="button" role="tab" aria-selected={list === id} data-list={id} onClick={() => { setList(id); setPageNo(1); setConfirming(false); }}
            className={cx("-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-semibold", list === id ? "border-brand text-brand-text" : "border-transparent text-muted hover:text-strong")}>
            {label}{n > 0 && <Tag tone={id === "failed" ? "danger" : "neutral"}>{n}</Tag>}
          </button>
        ))}
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
        <Input aria-label="Buscar nota" className="w-[230px]" inputMode="numeric" placeholder="Nº da venda ou da nota" value={search} onChange={(e) => { setSearch(e.target.value); setPageNo(1); }} />
        {list === "failed" && (docs?.counts.redo ?? 0) > 0 && (confirming
          ? <><Button variant="secondary" loading={redoing} data-action="fiscal-retry-all-confirm" onClick={() => void retryAll()}>Confirmar: refazer {docs!.counts.redo}</Button><Button variant="ghost" onClick={() => setConfirming(false)}>Voltar</Button></>
          : <Button variant="secondary" icon="pi pi-replay" data-action="fiscal-retry-all" title="Recusadas e bloqueadas: refaz cada uma com o cadastro de agora (baixado do StarChef antes) e volta à fila" onClick={() => setConfirming(true)}>Refazer todas ({docs!.counts.redo})</Button>)}
      </div>
      {list === "failed" && <div className="mb-2"><RetryScheduleBar open={open} kind="fiscal" /></div>}
      {list === "failed" && (docs?.counts.failed ?? 0) > 0 && <p className="mb-2 text-[12px] text-muted">Na fila, conferindo, recusadas e bloqueadas. A situação de cada uma também vai ao StarChef, para a retaguarda ver o erro. Corrija o produto ou o perfil no StarChef antes de refazer: o Refazer baixa o cadastro de agora.</p>}
      {note && <p role="status" className={cx("mb-2 text-[12.5px] font-semibold", note.ok ? "text-success-text" : "text-warning-text")}>{note.text}</p>}
      <div className="overflow-auto rounded-lg border border-line"><Table cols={[["Venda"], ["Nota"], ["Situação"], ["Detalhe"], ["Total", "text-right"], ["Ações", "text-right"]]}>
        {docs && shown.length === 0 && <tr><td colSpan={6} className="text-center text-muted">{search ? "Nenhuma nota com esse número." : list === "issued" ? "Nenhuma nota emitida neste terminal." : "Nenhuma nota com erro."}</td></tr>}
        {shown.map((d) => (
          <tr key={d.id} data-doc={d.status}>
            <td className="num font-bold text-strong">{d.saleNumber}</td><td className="num whitespace-nowrap">{d.number === null ? "sem número" : `${d.series}/${d.number}`}</td>
            <td><Tag tone={STATUS[d.status][1]}>{STATUS[d.status][0]}</Tag></td><td className="text-muted">{d.message}{deadline(d)}</td><td className="num text-right whitespace-nowrap">{brl(d.totalCents)}</td>
            <td className="text-right">{(d.status === "rejected" || d.status === "blocked") && <Button variant="ghost" size="sm" onClick={() => void retry(d.id)}>Refazer</Button>}</td>
          </tr>
        ))}
      </Table></div>
      {docs && (
        <div className="flex items-center gap-2 px-1 py-2 text-[12.5px] text-muted" data-pager={`${docs.page}/${docs.pages}`}>
          <span className="num">{docs.total ? `${first}–${first + shown.length - 1} de ${docs.total}` : "0 notas"}</span>
          <span className="ml-auto num">Página {docs.page} de {docs.pages}</span>
          <Button variant="ghost" size="sm" icon="pi pi-angle-double-left" aria-label="Primeira página" disabled={docs.page <= 1} onClick={() => setPageNo(1)} />
          <Button variant="ghost" size="sm" icon="pi pi-angle-left" aria-label="Página anterior" disabled={docs.page <= 1} onClick={() => setPageNo(docs.page - 1)} />
          <Button variant="ghost" size="sm" icon="pi pi-angle-right" aria-label="Próxima página" disabled={docs.page >= docs.pages} onClick={() => setPageNo(docs.page + 1)} />
          <Button variant="ghost" size="sm" icon="pi pi-angle-double-right" aria-label="Última página" disabled={docs.page >= docs.pages} onClick={() => setPageNo(docs.pages)} />
        </div>
      )}
      {(info?.cloud?.length ?? 0) > 0 && (
        <>
          <h3 className="eyebrow mt-4 mb-1">Notas pela nuvem (StarChef)</h3>
          <div className="overflow-auto rounded-lg border border-line"><Table cols={[["Venda"], ["Nota"], ["Situação"], ["Detalhe"]]}>
            {info!.cloud!.map((c) => (
              <tr key={`${c.saleNumber}-${c.at}`} data-cloud={c.state}>
                <td className="num font-bold text-strong">{c.saleNumber}</td><td className="num">{c.number || "—"}</td>
                <td><Tag tone={CLOUD_STATE[c.state]?.[1] ?? "neutral"}>{CLOUD_STATE[c.state]?.[0] ?? (c.state || "Pedida")}</Tag></td><td className="text-muted">{c.message}</td>
              </tr>
            ))}
          </Table></div>
        </>
      )}
      <VoidPanel open={open} />
    </Dialog>
  );
}
