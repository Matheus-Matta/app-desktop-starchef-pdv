/**
 * F8 › Equipamentos › Impressoras do StarChef: as impressoras da loja com o setor de cada uma. Gerente ou administrador
 * edita e cria por aqui mesmo — a impressora USB só existe neste PC, e a lista do Windows está aqui. Testar imprime neste
 * PC antes de salvar; salvar vai ao StarChef (precisa de internet) e vale já neste terminal.
 */
import { useCallback, useEffect, useState } from "react";

import type { CloudPrinter, CloudPrinterInput, Sector } from "../../../shared/ipc.ts";
import { PRINTER_DEFAULTS } from "../../../shared/printer.ts";
import { Button, cx, Empty, Input, Tag } from "../ui";

type Port = { path: string; label: string };
const CONNECTIONS = [["windows", "Windows / USB"], ["network", "Rede (IP)"], ["serial", "Serial (COM)"]] as const;
const NEW: CloudPrinterInput = { name: "", connection: "windows", driver: "escpos", endpoint: "", host: "", port: 9100, sectorId: null, autoPrint: true, active: true, drawerPin: 2, drawerOnMs: 100, drawerOffMs: 400, baudRate: 9600 };
const where = (p: CloudPrinter) => (p.connection === "network" ? `${p.host}:${p.port}` : p.endpoint || "sem dispositivo");

export function StarChefPrinters({ canManage, queues, ports, onQueues }: { canManage: boolean; queues: string[]; ports: Port[]; onQueues: () => void }) {
  const [list, setList] = useState<CloudPrinter[] | null>(null);
  const [sectors, setSectors] = useState<Sector[]>([]);
  const [form, setForm] = useState<CloudPrinterInput | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await window.starchef.printer.cloud().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (r.ok) { setList(r.data.printers); setSectors(r.data.sectors); } else { setList([]); setMessage({ ok: false, text: r.error }); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const set = (patch: Partial<CloudPrinterInput>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const edit = (p: CloudPrinter | null) => { setMessage(null); setForm(p ? { ...p } : { ...NEW, endpoint: queues[0] ?? "" }); onQueues(); };
  const test = async () => {
    if (!form) return;
    setBusy(true);
    const target = form.connection === "network" ? form.host : form.endpoint;
    const r = await window.starchef.printer.test({ ...PRINTER_DEFAULTS, connection: form.connection, target, port: form.port, baudRate: form.baudRate, drawerPin: form.drawerPin, drawerOnMs: form.drawerOnMs, drawerOffMs: form.drawerOffMs })
      .catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    setMessage(r.ok ? { ok: true, text: "Teste enviado. Saiu o papel? Então pode salvar." } : { ok: false, text: r.error });
  };
  const save = async () => {
    if (!form) return;
    setBusy(true);
    const r = await window.starchef.printer.saveCloud(form).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    if (!r.ok) return setMessage({ ok: false, text: r.error });
    setForm(null);
    setMessage({ ok: true, text: `${r.data.name} salva no StarChef. Já vale neste terminal; os outros recebem ao sincronizar.` });
    void load();
  };

  const note = message && <p role={message.ok ? "status" : "alert"} className={cx("text-[12.5px] font-semibold", message.ok ? "text-success-text" : "text-danger-text")}>{message.text}</p>;

  if (form) {
    const queueList = form.endpoint && !queues.includes(form.endpoint) && form.connection === "windows" ? [form.endpoint, ...queues] : queues;
    return (
      <div data-cloud-printer-form className="grid grid-cols-2 gap-2 text-[13px]">
        <label className="col-span-2">Nome<Input aria-label="Nome da impressora" value={form.name} maxLength={120} placeholder="Ex.: Cozinha, Bar, Caixa" onChange={(e) => set({ name: e.target.value })} /></label>
        <label>Setor
          <select className="input" aria-label="Setor da impressora" value={form.sectorId ?? ""} onChange={(e) => set({ sectorId: e.target.value || null })}>
            <option value="">Nenhum (caixa / todos)</option>
            {form.sectorId && !sectors.some((s) => s.id === form.sectorId) && <option value={form.sectorId}>Setor atual</option>}
            {sectors.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label>Conexão
          <select className="input" aria-label="Conexão da impressora" value={form.connection} onChange={(e) => set({ connection: e.target.value as CloudPrinterInput["connection"], endpoint: e.target.value === "windows" ? (queues[0] ?? "") : e.target.value === "serial" ? (ports[0]?.path ?? "") : "" })}>
            {CONNECTIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        {form.connection === "windows" && (
          <label className="col-span-2">Impressora do Windows (USB ou instalada neste PC)
            <span className="flex gap-2">
              <select className="input flex-1" aria-label="Impressora do Windows" value={form.endpoint} onChange={(e) => set({ endpoint: e.target.value })}>
                {queueList.length === 0 && <option value="">Nenhuma impressora instalada no Windows</option>}
                {queueList.map((q) => <option key={q} value={q}>{q}</option>)}
              </select>
              <Button variant="ghost" icon="pi pi-refresh" title="Ler de novo a lista do Windows" onClick={onQueues}>Atualizar lista</Button>
            </span>
          </label>
        )}
        {form.connection === "network" && (
          <>
            <label>IP<Input aria-label="IP da impressora" value={form.host} placeholder="192.168.0.50" onChange={(e) => set({ host: e.target.value.trim() })} /></label>
            <label>Porta TCP<Input aria-label="Porta TCP" type="number" min={1} max={65535} value={form.port} onChange={(e) => set({ port: Number(e.target.value) })} /></label>
          </>
        )}
        {form.connection === "serial" && (
          <>
            <label>Porta
              <select className="input" aria-label="Porta serial da impressora" value={form.endpoint} onChange={(e) => set({ endpoint: e.target.value })}>
                {!ports.some((p) => p.path === form.endpoint) && <option value={form.endpoint}>{form.endpoint || "Escolha a porta"}</option>}
                {ports.map((p) => <option key={p.path} value={p.path}>{p.label}</option>)}
              </select>
            </label>
            <label>Baud rate
              <select className="input" value={form.baudRate} onChange={(e) => set({ baudRate: Number(e.target.value) })}>{[9600, 19200, 38400, 57600, 115200].map((b) => <option key={b} value={b}>{b}</option>)}</select>
            </label>
          </>
        )}
        <label>Driver
          <select className="input" aria-label="Driver" value={form.driver} onChange={(e) => set({ driver: e.target.value as CloudPrinterInput["driver"] })}>
            <option value="escpos">ESC/POS (térmica)</option><option value="browser">Navegador</option>
          </select>
        </label>
        <label>Saída da gaveta
          <select className="input" value={form.drawerPin} disabled={form.driver !== "escpos"} onChange={(e) => set({ drawerPin: Number(e.target.value) === 5 ? 5 : 2 })}><option value={2}>Pino 2</option><option value={5}>Pino 5</option></select>
        </label>
        <label className="flex items-center gap-2"><input type="checkbox" aria-label="Imprimir automaticamente" checked={form.autoPrint} onChange={(e) => set({ autoPrint: e.target.checked })} /> Imprimir automaticamente (cupons do setor)</label>
        <label className="flex items-center gap-2"><input type="checkbox" aria-label="Ativa" checked={form.active} onChange={(e) => set({ active: e.target.checked })} /> Ativa</label>
        <div className="col-span-2">{note}</div>
        <div className="col-span-2 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => { setForm(null); setMessage(null); }}>Voltar</Button>
          <Button variant="secondary" icon="pi pi-print" loading={busy} disabled={form.driver !== "escpos"} onClick={() => void test()}>Testar neste PC</Button>
          <Button icon="pi pi-cloud-upload" loading={busy} data-action="save-cloud-printer" onClick={() => void save()}>Salvar no StarChef</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 text-[13px]">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-muted">As impressoras da loja no StarChef. Cada uma recebe os cupons do seu setor; o setor de cada produto aparece na lista de produtos (F7).</p>
        {canManage && <Button size="sm" icon="pi pi-plus" onClick={() => edit(null)}>Nova impressora</Button>}
      </div>
      {!canManage && <p className="text-[12.5px] text-muted"><i className="pi pi-lock mr-1" />Só gerente ou administrador altera as impressoras.</p>}
      {note}
      {list === null ? <p className="p-3 text-center text-muted">Consultando o StarChef…</p> : list.length === 0 ? <Empty icon="pi pi-print" title="Nenhuma impressora">{canManage ? "Use Nova impressora para cadastrar a deste PC." : "Cadastre no StarChef › Impressoras."}</Empty> : (
        <ul className="flex flex-col gap-1.5">
          {list.map((p) => (
            <li key={p.id} data-cloud-printer={p.name} className={cx("flex items-center gap-3 rounded-[10px] border border-line bg-card px-3 py-2", !p.active && "opacity-60")}>
              <i className="pi pi-print text-[18px] text-brand-text" />
              <span className="min-w-0 flex-1">
                <strong className="block truncate text-strong">{p.name}</strong>
                <small className="block truncate text-muted">{CONNECTIONS.find(([id]) => id === p.connection)?.[1]} · {where(p)}</small>
              </span>
              <Tag tone={p.sectorName ? "brand" : "neutral"}>{p.sectorName ? `Setor: ${p.sectorName}` : "Sem setor"}</Tag>
              {p.autoPrint && <Tag tone="success">Automática</Tag>}
              {!p.active && <Tag tone="warning">Desligada</Tag>}
              {canManage && <Button size="sm" variant="ghost" icon="pi pi-pencil" aria-label={`Editar ${p.name}`} onClick={() => edit(p)}>Editar</Button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
