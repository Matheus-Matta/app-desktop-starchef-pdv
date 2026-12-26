/**
 * Balança Rápida (self-service por quilo). O cliente põe o prato; com o peso parado pelo tempo da loja, a tela pede o
 * cartão; lido no prazo, o prato entra na comanda e a etiqueta com o número dela sai na impressora deste PC.
 * As regras estão na máquina (shared/quickScale.ts); aqui só a balança, o leitor, o relógio e o desenho.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { QuickScaleInfo } from "../../../shared/ipc.ts";
import { brl, formatQty } from "../../../shared/money.ts";
import { QuickScaleMachine } from "../../../shared/quickScale.ts";
import type { WeighEvent } from "../../../shared/scale.ts";
import { Button, cx, Dialog, Input, Kbd } from "../ui";

/** Quanto o "Lançado na comanda" fica na tela antes do próximo prato (o prato lançado fica retido, não é cobrado de novo). */
const DONE_MS = 1500;

/** Bipe curto: o cliente não olha a tela o tempo todo. */
function beep(ok: boolean) {
  try {
    const a = new AudioContext(), o = a.createOscillator(), g = a.createGain();
    o.frequency.value = ok ? 880 : 220;
    g.gain.value = 0.08;
    o.connect(g).connect(a.destination);
    o.start();
    o.stop(a.currentTime + (ok ? 0.12 : 0.4));
    o.onended = () => void a.close();
  } catch { /* sem áudio: segue */ }
}

let chain: Promise<unknown> = Promise.resolve();

export function QuickScalePage({ open, onClose, say }: { open: boolean; onClose: () => void; say: (tone: "success" | "warning" | "danger", message: string) => void }) {
  const [info, setInfo] = useState<QuickScaleInfo | null>(null);
  const [productId, setProductId] = useState<string>("");
  const [event, setEvent] = useState<WeighEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [, render] = useState(0);
  const [history, setHistory] = useState<{ id: string; command: string; grams: number; totalCents: number; at: string; printError: string | null }[]>([]);
  const machine = useRef<QuickScaleMachine | null>(null);
  const session = useRef<string | null>(null);
  const lastEvent = useRef<WeighEvent | null>(null);
  const asks = useRef(0), askedAt = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const refresh = useCallback(() => render((n) => n + 1), []);

  const product = useMemo(() => info?.products.find((p) => p.id === productId) ?? null, [info, productId]);
  const productRef = useRef(product);
  productRef.current = product;

  // A estação: tempos da loja, balança e produto por quilo dela.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    setHistory([]);
    void window.starchef.quickScale.info().then((r) => {
      if (!alive) return;
      if (!r.ok) return setError(r.error);
      setInfo(r.data);
      setProductId(r.data.productId ?? "");
      machine.current = new QuickScaleMachine({ commandTimeoutS: r.data.commandTimeoutS, newId: () => crypto.randomUUID() });
      refresh();
    });
    return () => { alive = false; machine.current = null; setInfo(null); };
  }, [open, refresh]);

  // A sessão da balança fica aberta enquanto a estação estiver na tela.
  useEffect(() => {
    if (!open || !info) return;
    let alive = true;
    const off = window.starchef.scale.onWeigh((e) => {
      if (!alive || e.sessionId !== session.current) return;
      setEvent(e);
      lastEvent.current = e;
      if (e.state !== "no_response") asks.current = 0;
      const m = machine.current, before = m?.weighing ?? null;
      if (m && m.sample({ netGrams: e.netGrams, ready: e.canConfirm, at: Date.now() }, productRef.current)) { beep(true); setCode(""); }
      else if (before && !m?.weighing) { beep(false); setCode(""); } // o prato saiu antes do cartão: pesagem descartada
      refresh();
    });
    const opened = (chain = chain.then(async () => {
      if (!alive) return null;
      const r = await window.starchef.scale.start("quick-scale");
      if (!r.ok) { if (alive) setError(r.error); return null; }
      if (alive) session.current = r.data;
      return r.data;
    }).catch(() => null));
    const clock = setInterval(() => {
      const m = machine.current, now = Date.now();
      if (m?.tick(now)) { beep(false); setCode(""); }
      // Balança que só transmite quando o peso muda e emudeceu esperando o prato: pede a leitura (até 3 vezes), como o PDV
      // antigo. Com o prato lançado ainda nela, não: o peso dela é conhecido.
      const e = lastEvent.current;
      if (m?.state === "weight" && !m.holding && e?.state === "no_response" && asks.current < 3 && now - askedAt.current > 1500 && session.current) {
        asks.current += 1;
        askedAt.current = now;
        void window.starchef.scale.request(session.current).catch(() => undefined);
      }
      refresh();
    }, 250);
    // Leitor serial e leitor que cola na área de transferência: o cartão também chega por eles.
    const offSerial = window.starchef.barcode.onSerial((c) => { if (alive) void read(c); });
    const offClip = window.starchef.barcode.onClipboard((c) => { if (alive) void read(c); });
    return () => {
      alive = false;
      off();
      offSerial();
      offClip();
      clearInterval(clock);
      session.current = null;
      chain = opened.then((id) => (typeof id === "string" ? window.starchef.scale.cancel(id) : null)).catch(() => null);
    };
  }, [open, info]); // eslint-disable-line react-hooks/exhaustive-deps

  const read = async (raw: string) => {
    const m = machine.current;
    if (!m || !m.read(raw)) { beep(false); setCode(""); return; }
    const w = m.weighing!;
    setCode("");
    refresh();
    const r = await window.starchef.quickScale.weigh({ weighingId: w.id, code: m.command!, grams: w.grams, tareGrams: 0, productId: w.product.id }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) { m.failed(r.error, Date.now()); beep(false); refresh(); return; }
    m.launched(r.data.command);
    beep(true);
    setHistory((h) => [{ id: w.id, command: r.data.command, grams: w.grams, totalCents: w.totalCents, at: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }), printError: r.data.printError }, ...h.filter((x) => x.id !== w.id)].slice(0, 8));
    if (r.data.printError) say("warning", `Prato na comanda ${r.data.command}, mas a etiqueta não saiu: ${r.data.printError}`);
    refresh();
    setTimeout(() => { machine.current?.next(); refresh(); input.current?.focus(); }, DONE_MS);
  };

  // O leitor do cartão é um teclado: o campo fica sempre com o foco (lido fora da hora, só bipa).
  const state = machine.current?.state;
  useEffect(() => { if (open && info) input.current?.focus(); }, [open, info, state]);

  const m = machine.current, now = Date.now();
  const left = m?.remaining(now) ?? null;
  const shown = m?.weighing?.grams ?? (m?.holding ? 0 : Math.max(0, event?.netGrams ?? 0));
  const step = !m ? "" : m.state === "weight" ? (m.holding ? "Retire o prato da balança" : !product ? "Escolha o produto por quilo" : event && event.link.state !== "connected" ? event.message : event?.state === "unstable" ? "Aguardando o peso parar…" : "Coloque o prato na balança")
    : m.state === "command" ? "Passe o cartão da comanda" : m.state === "launching" ? "Lançando na comanda…" : m.state === "done" ? `Lançado na comanda ${m.command}` : "Não lançado: passe o cartão de novo";
  const tone = !m ? "" : m.state === "done" ? "bg-success-subtle text-success-text" : m.state === "failed" || m.holding ? "bg-warning-subtle text-warning-text" : m.state === "command" ? "bg-brand-subtle text-brand-text" : "bg-sunken text-strong";

  return (
    <Dialog open={open} title="Balança Rápida" onClose={onClose} width={1000} scan="allow"
      page={{ hint: info ? `${info.scaleName || "Balança deste PC"} · peso parado ${info.stabilityS} s · cartão em até ${info.commandTimeoutS} s` : "Self-service por quilo: pese e passe o cartão da comanda." }}>
      {error && <p role="alert" className="mb-3 rounded-lg bg-danger-subtle px-3 py-2 text-[13px] font-semibold text-danger-text">{error}</p>}
      {info && (
        <div className="grid grid-cols-[1fr_300px] gap-4">
          <section className="flex flex-col gap-3">
            <div className={cx("rounded-[14px] px-5 py-4 text-center", tone)} data-quick-step={m?.state}>
              <p className="text-[1.35rem] font-extrabold" role="status">{step}</p>
              {left !== null && <p className="num text-[13px] font-semibold">{left} s para ler o cartão</p>}
              {m?.state === "failed" && <p className="mt-1 text-[13px] font-semibold">{m.message}</p>}
              {m?.state === "weight" && m.message && <p className="mt-1 text-[13px] font-semibold">{m.message}</p>}
            </div>
            <div className="grid grid-cols-3 gap-3 text-center">
              <div className="rounded-[12px] border border-line p-3"><small className="eyebrow">Peso</small><strong className="num block text-[2.4rem] font-black text-strong" data-quick-weight>{formatQty(shown, "KG")} kg</strong></div>
              <div className="rounded-[12px] border border-line p-3"><small className="eyebrow">Preço do kg</small><strong className="num block text-[1.6rem] font-extrabold">{brl(m?.weighing?.product.unitCents ?? product?.unitCents ?? 0)}</strong></div>
              <div className="rounded-[12px] border border-line p-3"><small className="eyebrow">Total</small><strong className="num block text-[2.4rem] font-black text-brand-text" data-quick-total>{brl(m?.weighing?.totalCents ?? 0)}</strong></div>
            </div>
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void read(code); }}>
              <Input ref={input} autoFocus aria-label="Comanda" placeholder="Cartão da comanda (leitor ou número + Enter)" value={code} autoComplete="off"
                onChange={(e) => setCode(e.target.value.slice(0, 40))} className="flex-1 text-[1.1rem]" />
              <Button type="submit" disabled={!code.trim() || !m || (m.state !== "command" && m.state !== "failed")}>Lançar <Kbd>Enter</Kbd></Button>
            </form>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-[13px]">Produto
                <select aria-label="Produto por quilo" value={productId} disabled={!!m?.weighing} onChange={(e) => setProductId(e.target.value)} className="h-9 rounded-lg border border-line bg-card px-2">
                  <option value="">Escolha…</option>
                  {info.products.map((p) => <option key={p.id} value={p.id}>{p.description} · {brl(p.unitCents)}/kg</option>)}
                </select>
              </label>
              {m?.holding && <Button variant="secondary" onClick={() => { m.weighAgain(); refresh(); }}>É outro prato: pesar</Button>}
              {m?.weighing && m.state !== "launching" && <Button variant="secondary" onClick={() => { m.cancel(); setCode(""); refresh(); }}>Descartar pesagem</Button>}
            </div>
            {!info.scaleId && <p className="text-[12px] text-muted">Balança configurada só neste PC: o prato entra como item por quilo na comanda (sem o histórico da balança no StarChef).</p>}
          </section>
          <aside className="flex flex-col gap-2">
            <strong className="text-[13px] text-strong">Últimos pratos</strong>
            {history.length === 0 && <p className="text-[12.5px] text-muted">Nenhum ainda.</p>}
            {history.map((x) => (
              <div key={x.id} data-weighed={x.command} data-weighing={x.id} className="rounded-lg border border-line px-3 py-2 text-[12.5px]">
                <div className="flex justify-between font-bold"><span>Comanda {x.command}</span><span className="num">{brl(x.totalCents)}</span></div>
                <div className="flex justify-between text-muted"><span className="num">{formatQty(x.grams, "KG")} kg</span><span>{x.at}</span></div>
                {x.printError && <p className="text-warning-text">Etiqueta não saiu</p>}
              </div>
            ))}
          </aside>
        </div>
      )}
    </Dialog>
  );
}
