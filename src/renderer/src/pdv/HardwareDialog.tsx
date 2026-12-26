/** F8 › Equipamentos — equipamentos deste terminal: balança, impressora/gaveta e leitor. Pode partir do cadastro do StarChef. */
import { useCallback, useEffect, useState } from "react";

import { type LabelFormat, parseCode } from "../../../shared/barcode.ts";
import type { HardwareSettings, Reference } from "../../../shared/ipc.ts";
import { formatQty } from "../../../shared/money.ts";
import { PRINTER_DEFAULTS, type PrinterSettings } from "../../../shared/printer.ts";
import { fromStarChefPrinter, fromStarChefScale, sourceMissing } from "../../../shared/devices.ts";
import { SCALE_BAUD_RATES, SCALE_PROTOCOLS, type ScaleLink, type ScaleSettings, type WeighEvent } from "../../../shared/scale.ts";
import { Button, cx, Dialog, Input, Tag } from "../ui";
import { StarChefPrinters } from "./StarChefPrinters.tsx";

const NEW_SCALE: ScaleSettings = { port: "", baudRate: 9600, protocol: "generic", mode: "passive", autoConfirm: false, toleranceGrams: 2, settleMs: 2000 };
const NEW_LABEL: LabelFormat = { prefix: "2", productDigits: 6, valueDigits: 5, kind: "price", checkDigit: true };
const TABS = [["scale", "Balança"], ["printer", "Impressora e gaveta"], ["cloud", "Impressoras do StarChef"], ["reader", "Leitor e etiquetas"], ["display", "Visor do cliente"]] as const;
type Tab = (typeof TABS)[number][0];
type Port = { path: string; label: string };

const Check = ({ label, checked, onChange, disabled, wide }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; wide?: boolean }) => (
  <label className={cx("flex items-center gap-2", wide && "col-span-2", disabled && "opacity-50")}>
    <input type="checkbox" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> {label}
  </label>
);
const Num = ({ label, value, onChange, disabled }: { label: string; value: number; onChange: (v: number) => void; disabled?: boolean }) => (
  <label>{label}<Input type="number" aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} /></label>
);
/** Porta salva que sumiu continua aparecendo: não troca de equipamento sem o operador ver. */
const PortSelect = ({ label, value, ports, none, onChange, disabled }: { label: string; value: string; ports: Port[]; none: string; onChange: (v: string) => void; disabled?: boolean }) => (
  <label>{label}
    <select className="input" aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{none}</option>
      {value !== "" && !ports.some((p) => p.path === value) && <option value={value}>{value} (não detectada)</option>}
      {ports.map((p) => <option key={p.path} value={p.path}>{p.label}</option>)}
    </select>
  </label>
);

/** Balança/impressora do cadastro do StarChef ou personalizada (configurada neste PDV). Ver shared/devices.ts. */
function Origin({ items, value, pick, what }: { items: { id: string; name: string; detail: string }[]; value: string | undefined; pick: (id: string) => void; what: string }) {
  const missing = sourceMissing(value, items);
  return (
    <div className="col-span-2 flex flex-col gap-1" data-origin={value ? "starchef" : "custom"}>
      <label>Origem da {what}
        <select className="input" aria-label={`Origem da ${what}`} value={value ?? ""} onChange={(e) => pick(e.target.value)}>
          <option value="">Personalizada (configurada neste PDV)</option>
          {value && missing && <option value={value}>Do StarChef (removida do cadastro)</option>}
          {items.map((x) => <option key={x.id} value={x.id}>{x.name} — StarChef ({x.detail})</option>)}
        </select>
      </label>
      <p className={cx("text-[12px]", missing ? "font-semibold text-warning-text" : "text-muted")}>{value
        ? missing ? "Não está mais no cadastro do StarChef: o PDV segue com a última cópia. Escolha outra ou passe para personalizada." : "Vem do cadastro do StarChef e acompanha as mudanças de lá. Sem internet, vale a última cópia guardada aqui."
        : items.length ? "Configurada só neste PDV. Para usar a do StarChef, escolha acima." : "Nenhuma no cadastro do StarChef desta loja: configure aqui."}</p>
    </div>
  );
}

export function HardwareDialog({ open, link, canManage = false, onSaved, onClose }: {
  open: boolean; link: ScaleLink; /** Gerente ou administrador: edita as impressoras do StarChef. */ canManage?: boolean; onSaved: (s: HardwareSettings) => void; onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>("scale");
  const [scale, setScale] = useState<ScaleSettings | null>(null);
  const [printer, setPrinter] = useState<PrinterSettings | null>(null);
  const [labels, setLabels] = useState<LabelFormat[]>([]);
  const [clipboard, setClipboard] = useState(false);
  const [reader, setReader] = useState<{ port: string; baudRate: number }>({ port: "", baudRate: 9600 });
  const [readerOk, setReaderOk] = useState<boolean | null>(null);
  const [sample, setSample] = useState("");
  const [read, setRead] = useState<string | null>(null);
  const [visor, setVisor] = useState<{ enabled: boolean; monitors: number } | null>(null);
  const [supported, setSupported] = useState(true);
  const [ports, setPorts] = useState<Port[]>([]);
  const [queues, setQueues] = useState<string[]>([]);
  const [reference, setReference] = useState<Reference | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [test, setTest] = useState<{ id: string; event: WeighEvent | null } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = (text: string) => setMessage({ ok: false, text });
  const load = useCallback(async () => {
    const [s, p, q, r] = await Promise.all([window.starchef.hardware.settings(), window.starchef.hardware.ports(), window.starchef.printer.queues(), window.starchef.hardware.reference()]);
    if (!s.ok) return setMessage({ ok: false, text: s.error });
    setScale(s.data.scale);
    setPrinter(s.data.printer);
    setLabels(s.data.barcode.labels);
    setClipboard(s.data.barcode.clipboard);
    setReader(s.data.barcode.reader ?? { port: "", baudRate: 9600 });
    setReaderOk(s.data.readerConnected);
    setSupported(s.data.clipboardSupported);
    const d = await window.starchef.display.info();
    if (d.ok) setVisor(d.data);
    if (p.ok) setPorts(p.data);
    if (q.ok) setQueues(q.data);
    if (r.ok) setReference(r.data);
  }, []);
  useEffect(() => {
    if (!open) return;
    setMessage(null);
    setFrame(null);
    setSample("");
    setRead(null);
    void load();
    // Diagnóstico: último quadro recebido, só enquanto esta tela está aberta.
    const timer = setInterval(() => {
      void window.starchef.scale.status().then((r) => { if (r.ok) setFrame(r.data.lastFrame?.raw ?? null); });
    }, 500);
    return () => clearInterval(timer);
  }, [open, load]);

  // Fechar a tela ou trocar de aba encerra o teste: a balança volta a ficar livre para a venda.
  const testId = test?.id;
  useEffect(() => {
    if (!testId) return;
    const off = window.starchef.scale.onWeigh((e) => { if (e.sessionId === testId) setTest({ id: testId, event: e }); });
    return () => { off(); void window.starchef.scale.cancel(testId); };
  }, [testId]);
  useEffect(() => { if (!open || tab !== "scale") setTest(null); }, [open, tab]);

  /** Só mostra o que seria feito: não lança nada na venda. */
  const describe = useCallback(async (code: string, from: string) => {
    const c = parseCode(code, labels);
    if (c.type === "invalid") return setRead(`${from}: ${c.reason}`);
    const key = c.type === "label" ? c.productCode : code.trim();
    const r = await window.starchef.catalog.find(key).catch(() => null);
    const product = r?.ok ? r.data?.description ?? "produto não encontrado" : r ? r.error : "sem resposta";
    setRead(`${from}: ${code} → ${c.type === "label" ? `etiqueta de ${c.grams !== null ? `${formatQty(c.grams, "KG")} kg` : "preço"}, produto ${key}` : "código comum"} → ${product}`);
  }, [labels]);
  // Leitura serial com esta tela aberta é descartada da venda e cai aqui, para teste.
  useEffect(() => (open && tab === "reader" ? window.starchef.barcode.onBlocked((c) => void describe(c, "Serial")) : undefined), [open, tab, describe]);

  const save = async (): Promise<boolean> => {
    setMessage(null);
    const r = await window.starchef.hardware.save({ scale: scale?.port ? scale : null, barcode: { clipboard, labels, ...(reader.port ? { reader } : {}) }, printer: printer?.target ? printer : null }).catch(() => null);
    if (!r) fail("Processo principal sem resposta.");
    else if (!r.ok) fail(r.error);
    else {
      onSaved(r.data);
      return true;
    }
    return false;
  };
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); } catch { fail("Processo principal sem resposta."); } finally { setBusy(false); }
  };
  const testScale = () => run(async () => {
    setTest(null);
    if (!(await save())) return;
    const r = await window.starchef.scale.start("test");
    if (!r.ok) return fail(r.error);
    setTest({ id: r.data, event: null });
  });
  const testPrinter = (kind: "test" | "drawer") => run(async () => {
    if (!printer) return;
    const r = await window.starchef.printer[kind](printer);
    setMessage(r.ok ? { ok: true, text: kind === "test" ? "Teste enviado à impressora." : "Pulso enviado à gaveta." } : { ok: false, text: r.error });
  });

  const s = scale ?? NEW_SCALE, p = printer ?? PRINTER_DEFAULTS;
  const setS = (x: Partial<ScaleSettings>) => setScale({ ...s, ...x });
  const setP = (x: Partial<PrinterSettings>) => setPrinter({ ...p, ...x });
  const patchLabel = (i: number, x: Partial<LabelFormat>) => setLabels(labels.map((l, n) => (n === i ? { ...l, ...x } : l)));
  // Do StarChef: o cadastro manda (copiado aqui ao escolher, para valer sem internet). Personalizado: o que está nesta tela.
  const useScale = (id: string) => {
    if (!id) { const { source: _, ...rest } = s; return setScale(rest); }
    const c = reference?.scales.find((x) => x.id === id);
    if (c) setScale({ ...s, ...fromStarChefScale(c), source: c.id });
  };
  const usePrinter = (id: string) => {
    if (!id) { const { source: _, ...rest } = p; return setPrinter(rest); }
    const c = reference?.printers.find((x) => x.id === id);
    if (c) setPrinter({ ...p, ...fromStarChefPrinter(c), source: c.id });
  };
  const fromHub = (x: { source?: string }) => !!x.source;
  const ev = test?.event;

  return (
    <Dialog open={open} scan={tab === "reader" ? "allow" : undefined} title="Equipamentos" onClose={onClose} width={680} page={{ hint: "Balança, impressora, gaveta, leitor e visor deste computador." }}
      footer={tab === "cloud" ? undefined : <Button loading={busy} onClick={() => void run(async () => { if (await save()) onClose(); })}>Salvar</Button>}>
      <div role="tablist" className="mb-3 flex gap-1 border-b border-line">
        {TABS.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => { setTab(id); setMessage(null); }}
            className={cx("-mb-px border-b-2 px-3 py-2 text-[13px] font-semibold", tab === id ? "border-brand text-brand-text" : "border-transparent text-muted hover:text-strong")}>{label}</button>
        ))}
      </div>

      {tab === "cloud" && <StarChefPrinters canManage={canManage} queues={queues} ports={ports}
        onQueues={() => void window.starchef.printer.queues().then((r) => { if (r.ok) setQueues(r.data); }, () => undefined)} />}
      {tab === "scale" && (
        <div className="grid grid-cols-2 gap-2 text-[13px]">
          <div className="col-span-2"><Tag tone={link.state === "connected" ? "success" : link.state === "disconnected" ? "neutral" : "warning"}>{link.message}</Tag></div>
          <Origin what="balança" items={(reference?.scales ?? []).map((x) => ({ id: x.id, name: x.name, detail: `${x.port || "sem porta"}, ${x.protocol}` }))} value={s.source} pick={useScale} />
          <PortSelect label="Porta da balança" value={s.port} ports={ports} none="Sem balança" disabled={fromHub(s)} onChange={(port) => setS({ port })} />
          <label>Protocolo
            <select className="input" aria-label="Protocolo" value={s.protocol} disabled={fromHub(s)} onChange={(e) => setS({ protocol: e.target.value })}>
              {SCALE_PROTOCOLS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
          </label>
          <label>Baud rate
            <select className="input" value={s.baudRate} disabled={fromHub(s)} onChange={(e) => setS({ baudRate: Number(e.target.value) })}>{SCALE_BAUD_RATES.map((b) => <option key={b} value={b}>{b}</option>)}</select>
          </label>
          <label>Comunicação
            <select className="input" value={s.mode} onChange={(e) => setS({ mode: e.target.value === "active" ? "active" : "passive" })}>
              <option value="passive">Passiva: a balança envia</option><option value="active">Ativa: o PDV solicita o peso</option>
            </select>
          </label>
          <Num label="Tolerância (g)" value={s.toleranceGrams} onChange={(toleranceGrams) => setS({ toleranceGrams })} />
          <Num label="Tempo parado para estabilizar (ms)" value={s.settleMs} onChange={(settleMs) => setS({ settleMs })} />
          <Check wide label="Confirmar sozinho quando o peso ficar estável" checked={s.autoConfirm} onChange={(autoConfirm) => setS({ autoConfirm })} />
          <div className="col-span-2 flex items-center gap-3 rounded-lg border border-line bg-sunken px-3 py-2">
            <Button size="sm" variant="secondary" disabled={!s.port || busy} onClick={() => void testScale()}>Salvar e testar peso</Button>
            <span className="num text-[18px] font-bold text-strong" data-test-weight>{ev ? (ev.netGrams === null ? "—" : `${formatQty(ev.netGrams, "KG")} kg`) : ""}</span>
            <span className="min-w-0 flex-1 truncate text-muted">{ev?.message ?? ""}</span>
          </div>
          <p className="col-span-2 text-[12px] text-muted">Último quadro recebido: <code className="font-mono">{frame ?? "nenhum"}</code></p>
        </div>
      )}

      {tab === "printer" && (
        <div className="grid grid-cols-2 gap-2 text-[13px]">
          <Origin what="impressora" items={(reference?.printers ?? []).map((x) => ({ id: x.id, name: x.name, detail: x.connection === "network" ? `rede ${x.host}` : x.connection === "serial" ? `serial ${x.endpoint}` : x.endpoint || "Windows" }))} value={p.source} pick={usePrinter} />
          <label>Conexão
            <select className="input" aria-label="Conexão da impressora" value={p.connection} disabled={fromHub(p)} onChange={(e) => setP({ connection: e.target.value as PrinterSettings["connection"], target: "" })}>
              <option value="windows">Windows / USB</option><option value="network">Rede (TCP/IP)</option><option value="serial">Serial</option>
            </select>
          </label>
          {p.connection === "windows" && (
            <label>Impressora
              <select className="input" aria-label="Impressora" value={p.target} disabled={fromHub(p)} onChange={(e) => setP({ target: e.target.value })}>
                <option value="">Sem impressora</option>
                {p.target !== "" && !queues.includes(p.target) && <option value={p.target}>{p.target} (não encontrada)</option>}
                {queues.map((q) => <option key={q} value={q}>{q}</option>)}
              </select>
            </label>
          )}
          {p.connection === "network" && <><label>Endereço IP<Input aria-label="Endereço IP" value={p.target} disabled={fromHub(p)} placeholder="192.168.0.50" onChange={(e) => setP({ target: e.target.value.trim() })} /></label><Num label="Porta TCP" value={p.port} onChange={(port) => setP({ port })} /></>}
          {p.connection === "serial" && <>
            <PortSelect label="Porta da impressora" value={p.target} ports={ports} none="Sem impressora" disabled={fromHub(p)} onChange={(target) => setP({ target })} />
            <label>Baud rate<select className="input" value={p.baudRate} onChange={(e) => setP({ baudRate: Number(e.target.value) })}>{SCALE_BAUD_RATES.map((b) => <option key={b} value={b}>{b}</option>)}</select></label>
          </>}
          <label>Papel
            <select className="input" value={p.columns} onChange={(e) => setP({ columns: e.target.value === "32" ? 32 : 42 })}><option value={42}>80 mm (42 colunas)</option><option value={32}>58 mm (32 colunas)</option></select>
          </label>
          <span />
          <Check label="Cortar o papel" checked={p.cut} onChange={(cut) => setP({ cut })} />
          <Check label="Imprimir cupom ao concluir a venda" checked={p.autoReceipt} onChange={(autoReceipt) => setP({ autoReceipt })} />
          <Check label="Imprimir DANFE quando a nota sair" checked={p.autoDanfe} onChange={(autoDanfe) => setP({ autoDanfe })} />
          <Check label="Abrir a gaveta em venda com dinheiro" checked={p.drawer} onChange={(drawer) => setP({ drawer })} />
          {p.drawer && <>
            <label>Saída da gaveta<select className="input" value={p.drawerPin} disabled={fromHub(p)} onChange={(e) => setP({ drawerPin: e.target.value === "5" ? 5 : 2 })}><option value={2}>Pino 2 (primeira gaveta)</option><option value={5}>Pino 5 (segunda gaveta)</option></select></label>
            <Num label="Pulso (ms)" value={p.drawerOnMs} disabled={fromHub(p)} onChange={(drawerOnMs) => setP({ drawerOnMs })} />
          </>}
          <div className="col-span-2 flex gap-2">
            <Button size="sm" variant="secondary" disabled={!p.target || busy} onClick={() => void testPrinter("test")}>Imprimir teste</Button>
            <Button size="sm" variant="secondary" disabled={!p.target || busy || !canManage} title={canManage ? undefined : "Só gerente ou administrador abre a gaveta sem venda"} onClick={() => void testPrinter("drawer")}>Abrir gaveta</Button>
          </div>
          <p className="col-span-2 text-[12px] text-muted">A impressora precisa aceitar ESC/POS. Impressora comum (jato, laser, PDF) não serve para cupom.</p>
        </div>
      )}

      {tab === "reader" && (
        <div className="text-[13px]">
          <Check label="Aceitar códigos copiados enquanto a tela de venda estiver em uso" checked={clipboard} disabled={!supported} onChange={setClipboard} />
          <div className="mt-3 grid grid-cols-2 gap-2">
            <PortSelect label="Leitor em porta serial" value={reader.port} ports={ports} none="Sem leitor serial" onChange={(port) => setReader({ ...reader, port })} />
            <label>Baud rate do leitor<select className="input" value={reader.baudRate} onChange={(e) => setReader({ ...reader, baudRate: Number(e.target.value) })}>{SCALE_BAUD_RATES.map((b) => <option key={b} value={b}>{b}</option>)}</select></label>
            {readerOk !== null && <div className="col-span-2"><Tag tone={readerOk ? "success" : "warning"}>{readerOk ? "Leitor conectado" : "Leitor sem conexão: tentando de novo"}</Tag></div>}
          </div>
          <h3 className="eyebrow mt-4 mb-1">Testar leitura</h3>
          <Input aria-label="Testar leitura" placeholder="Leia um código aqui (não entra na venda)" value={sample} autoComplete="off" onChange={(e) => setSample(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" || (e.key === "Tab" && sample)) { e.preventDefault(); void describe(sample, "Teclado"); setSample(""); } }} />
          {read && <p className="mt-1 text-[12.5px]" data-read-test>{read}</p>}
          <h3 className="eyebrow mt-4 mb-1">Etiquetas de balança</h3>
          {labels.map((l, i) => (
            <div key={i} className="mb-1.5 grid grid-cols-[70px_80px_80px_110px_auto_auto] items-end gap-2 text-[12px]">
              <label>Prefixo<Input value={l.prefix} onChange={(e) => patchLabel(i, { prefix: e.target.value })} /></label>
              <Num label="Díg. produto" value={l.productDigits} onChange={(productDigits) => patchLabel(i, { productDigits })} />
              <Num label="Díg. valor" value={l.valueDigits} onChange={(valueDigits) => patchLabel(i, { valueDigits })} />
              <label>Contém
                <select className="input" value={l.kind} onChange={(e) => patchLabel(i, { kind: e.target.value === "weight" ? "weight" : "price" })}><option value="price">Preço</option><option value="weight">Peso (g)</option></select>
              </label>
              <Check label="EAN-13" checked={l.checkDigit} onChange={(checkDigit) => patchLabel(i, { checkDigit })} />
              <Button variant="ghost" size="sm" onClick={() => setLabels(labels.filter((_, n) => n !== i))}>Remover</Button>
            </div>
          ))}
          <Button variant="secondary" size="sm" onClick={() => setLabels([...labels, NEW_LABEL])}>Adicionar formato</Button>
        </div>
      )}
      {tab === "display" && (
        <div className="flex flex-col gap-2 text-[13px]">
          <Check label="Mostrar a venda ao cliente no segundo monitor" checked={visor?.enabled ?? false} onChange={(on) => void window.starchef.display.save(on).then((r) => (r.ok ? setVisor((v) => (v ? { ...v, enabled: on } : v)) : fail(r.error)))} />
          <p className="text-muted">{visor && visor.monitors > 1 ? `${visor.monitors} monitores encontrados.` : "Só um monitor encontrado: o visor aparece quando outro for ligado."}</p>
        </div>
      )}
      {message && <p role="alert" className={cx("mt-3 text-[12.5px] font-semibold", message.ok ? "text-success-text" : "text-danger-text")}>{message.text}</p>}
    </Dialog>
  );
}
