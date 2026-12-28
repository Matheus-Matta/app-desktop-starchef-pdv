/**
 * Balança Rápida (self-service por quilo), no desenho do PDV antigo (pdv_desktop › scale_workstation_page): três colunas.
 * À esquerda o peso, o prato e os extras com o total; no meio o cardápio dos extras (bebida, sobremesa), que pode ser
 * escondido; à direita a comanda: o número e o total GRANDES, para o cliente conferir de longe, o prazo do cartão e o
 * teclado de toque. Com o peso parado pelo tempo da loja, a tela pede o cartão; lido no prazo, o prato e os extras entram
 * na comanda e a etiqueta com o número dela sai na impressora deste PC.
 * As regras estão na máquina (shared/quickScale.ts); aqui só a balança, o leitor, o relógio e o desenho.
 */
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Product, QuickScaleInfo } from "../../../shared/ipc.ts";
import { brl, formatQty, lineTotal } from "../../../shared/money.ts";
import { BurstDetector } from "../../../shared/barcode.ts";
import { QuickScaleMachine } from "../../../shared/quickScale.ts";
import { configure, type ItemOptions } from "../../../shared/sale.ts";
import type { WeighEvent } from "../../../shared/scale.ts";
import { Button, cx, Dialog, Input, Kbd } from "../ui";
import { useStable } from "../lib/stable.ts";
import { OptionsDialog } from "./OptionsDialog.tsx";
import ProductGrid from "./ProductGrid.tsx";

/** Quanto o "Lançado na comanda" fica na tela antes do próximo prato (o prato lançado fica retido, não é cobrado de novo). */
const DONE_MS = 1500;
/** Últimos segundos do prazo do cartão em que a contagem vira alerta (o mesmo prazo, sem somar tempo). */
const FINAL_WARNING_S = 5;
const NO_STEP = { n: 0, delta: 0 };
/** Cardápio dos extras à mostra ou escondido, por terminal (como no PDV antigo). */
const CATALOG_KEY = "starchef.quickScale.catalog";
/** O produto por quilo escolhido neste PC: vale sobre o da balança no StarChef enquanto existir no catálogo. */
const PRODUCT_KEY = "starchef.quickScale.product";
/** "Ler comanda" ou "Comanda automática", por terminal (a escolha da estação no PDV antigo). */
const AUTO_KEY = "starchef.quickScale.auto";
/** O código do leitor aparece no campo da comanda por este tempo antes de ser lido (como se o Enter viesse dele). */
const SHOW_SCAN_MS = 80;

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

/** Um extra tocado no cardápio. O preço aqui é só para mostrar: o processo principal refaz pelo catálogo dele. */
type Extra = { key: string; product: Product; options: ItemOptions | null; quantity: number; description: string; unitCents: number };
const extraKey = (p: Product, o: ItemOptions | null) => `${p.id}|${JSON.stringify(o ?? null)}`;

let chain: Promise<unknown> = Promise.resolve();

/**
 * `status`: a barra do PDV (conexão, balança, aviso, relógio) no cabeçalho, já que a estação ocupa a tela toda.
 * `scaleOnly`: perfil Balança, sem Voltar para o PDV (o Esc pede para sair da sessão, por `onClose`).
 */
export function QuickScalePage({ open, onClose, say, status, scaleOnly = false }: {
  open: boolean; onClose: () => void; say: (tone: "success" | "warning" | "danger", message: string) => void; status?: ReactNode; scaleOnly?: boolean;
}) {
  const [info, setInfo] = useState<QuickScaleInfo | null>(null);
  const [productId, setProductId] = useState<string>("");
  const [event, setEvent] = useState<WeighEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [, render] = useState(0);
  const [history, setHistory] = useState<{ id: string; command: string; grams: number; totalCents: number; at: string; printError: string | null }[]>([]);
  const [extras, setExtras] = useState<Extra[]>([]);
  const [search, setSearch] = useState("");
  const [choosing, setChoosing] = useState<Product | null>(null);
  const [showCatalog, setShowCatalog] = useState(() => localStorage.getItem(CATALOG_KEY) !== "0");
  const [autoMode, setAutoMode] = useState(() => localStorage.getItem(AUTO_KEY) === "1");
  const [lastAuto, setLastAuto] = useState<string | null>(null);
  const machine = useRef<QuickScaleMachine | null>(null);
  const session = useRef<string | null>(null);
  const lastEvent = useRef<WeighEvent | null>(null);
  const asks = useRef(0), askedAt = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const extrasRef = useRef(extras);
  extrasRef.current = extras;
  const refresh = useCallback(() => render((n) => n + 1), []);
  /** A pesagem foi descartada (prazo, prato retirado, Cancelar) ou lançada: os extras eram desse prato. */
  const dropExtras = useCallback(() => setExtras([]), []);

  const product = useMemo(() => info?.products.find((p) => p.id === productId) ?? null, [info, productId]);
  const productRef = useRef(product);
  productRef.current = product;

  // A estação: tempos da loja, balança e produto por quilo dela.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    setHistory([]);
    setExtras([]);
    setSearch("");
    void window.starchef.quickScale.info().then((r) => {
      if (!alive) return;
      if (!r.ok) return setError(r.error);
      setInfo(r.data);
      const saved = localStorage.getItem(PRODUCT_KEY);
      setProductId(saved && r.data.products.some((p) => p.id === saved) ? saved : (r.data.productId ?? ""));
      machine.current = new QuickScaleMachine({ commandTimeoutS: r.data.commandTimeoutS, newId: () => crypto.randomUUID() });
      // A automática precisa da balança no StarChef (é ele quem escolhe a comanda): sem ela, esta estação lê o cartão.
      machine.current.auto = localStorage.getItem(AUTO_KEY) === "1" && !!r.data.scaleId;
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
      if (m && m.sample({ netGrams: e.netGrams, ready: e.canConfirm, at: Date.now() }, productRef.current)) { beep(true); setCode(""); if (m.state === "launching") void launch(); }
      else if (before && !m?.weighing) { beep(false); setCode(""); dropExtras(); } // o prato saiu antes do cartão: pesagem descartada
      refresh();
    });
    const opened = (chain = chain.then(async () => {
      if (!alive) return null;
      const r = await window.starchef.scale.start("quick-scale");
      if (!r.ok) { if (alive) setError(r.error); return null; }
      if (alive) session.current = r.data;
      return r.data;
    }).catch(() => null));
    // O relógio anda a cada 250 ms, mas só redesenha quando algo na tela muda (o segundo da contagem, a etapa): a estação
    // fica aberta o dia todo, e redesenhar a página inteira 4 vezes por segundo pesava num PC de caixa fraco.
    let shown = "";
    const clock = setInterval(() => {
      const m = machine.current, now = Date.now();
      if (m?.tick(now)) { beep(false); setCode(""); dropExtras(); }
      // Balança que só transmite quando o peso muda e emudeceu esperando o prato: pede a leitura (até 3 vezes), como o PDV
      // antigo. Com o prato lançado ainda nela, não: o peso dela é conhecido.
      const e = lastEvent.current;
      if (m?.state === "weight" && !m.holding && e?.state === "no_response" && asks.current < 3 && now - askedAt.current > 1500 && session.current) {
        asks.current += 1;
        askedAt.current = now;
        void window.starchef.scale.request(session.current).catch(() => undefined);
      }
      const seen = `${m?.state}|${m?.remaining(now)}|${m?.holding}|${m?.weighing?.id}|${m?.message}`;
      if (seen !== shown) { shown = seen; refresh(); }
    }, 250);
    // Leitor serial e leitor que cola na área de transferência: o cartão também chega por eles.
    const offSerial = window.starchef.barcode.onSerial((c) => { if (alive) scanned(c); });
    const offClip = window.starchef.barcode.onClipboard((c) => { if (alive) scanned(c); });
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

  /** Cartão lido (leitor, teclado ou toque): lança a pesagem nele. */
  const read = (raw: string) => {
    const m = machine.current;
    if (!m || !m.read(raw)) { beep(false); setCode(""); return; }
    setCode("");
    refresh();
    void launch();
  };
  /** Leitor (serial, área de transferência ou rajada de teclado fora do campo): o código aparece no campo e é lido. */
  const scanned = (raw: string) => {
    const c = raw.trim().slice(0, 40);
    if (!c) return;
    setCode(c);
    input.current?.focus();
    setTimeout(() => read(c), SHOW_SCAN_MS);
  };
  /** Lança a pesagem: na comanda lida, ou (automática) na que o StarChef escolher. */
  const launch = async () => {
    const m = machine.current;
    if (!m || m.state !== "launching" || !m.weighing) return;
    const w = m.weighing, sent = extrasRef.current, auto = m.command === null;
    const r = await window.starchef.quickScale.weigh({ weighingId: w.id, code: m.command ?? "", auto, grams: w.grams, tareGrams: 0, productId: w.product.id,
      extras: sent.map((x) => ({ productId: x.product.id, quantity: x.quantity, options: x.options })) })
      .catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) { m.failed(r.error, Date.now()); beep(false); if (!m.weighing) dropExtras(); refresh(); return; }
    m.launched(r.data.command);
    if (auto) setLastAuto(r.data.command);
    beep(true);
    const total = sent.reduce((t, x) => t + lineTotal(x.unitCents, x.quantity * 1000), w.totalCents);
    setHistory((h) => [{ id: w.id, command: r.data.command, grams: w.grams, totalCents: total, at: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }), printError: r.data.printError }, ...h.filter((x) => x.id !== w.id)].slice(0, 8));
    if (r.data.printError) say("warning", `Prato na comanda ${r.data.command}, mas a etiqueta não saiu: ${r.data.printError}`);
    refresh();
    setTimeout(() => { if (machine.current === m) { m.next(); dropExtras(); } refresh(); input.current?.focus(); }, DONE_MS);
  };

  // Extras: pelo cardápio, com a mesma janela de escolhas da comanda quando o produto tem variação ou adicional.
  const addExtra = useCallback((p: Product, o: ItemOptions | null) => {
    const chosen = o ? configure(p, o) : { description: p.description, unitCents: p.unitCents };
    const key = extraKey(p, o);
    setExtras((list) => (list.some((x) => x.key === key)
      ? list.map((x) => (x.key === key ? { ...x, quantity: Math.min(99, x.quantity + 1) } : x))
      : [...list, { key, product: p, options: o, quantity: 1, description: chosen.description, unitCents: chosen.unitCents }]));
  }, []);
  const pick = (p: Product) => {
    const st = machine.current?.state;
    if (st === "launching" || st === "done") return;
    if (p.unit === "KG") { beep(false); say("warning", `${p.description} é vendido por quilo: pese à parte, não entra como extra.`); return; }
    if (p.variations.length || p.addons.length) setChoosing(p);
    else addExtra(p, null);
  };
  /** O mesmo `onPick` sempre: a grade (memo) não se redesenha a cada mudança da estação. */
  const onPick = useStable(pick);
  const changeQty = (key: string, delta: number) => setExtras((list) => list.flatMap((x) => (x.key !== key ? [x] : x.quantity + delta <= 0 ? [] : [{ ...x, quantity: Math.min(99, x.quantity + delta) }])));
  const toggleCatalog = () => setShowCatalog((v) => { localStorage.setItem(CATALOG_KEY, v ? "0" : "1"); return !v; });

  // O leitor do cartão é um teclado: o campo da comanda fica com o foco (lido fora da hora, só bipa). Ao pedir o cartão,
  // volta para ele mesmo que o operador estivesse buscando um extra.
  const state = machine.current?.state;
  useEffect(() => { if (open && info && !choosing) input.current?.focus(); }, [open, info, state, choosing]);

  const keypad = (k: string) => {
    setCode((c) => (k === "C" ? "" : k === "back" ? c.slice(0, -1) : `${c}${k}`.slice(0, 40)));
    input.current?.focus();
  };
  const chooseAuto = (on: boolean) => {
    const m = machine.current;
    if (!m || m.weighing || (on && !info?.scaleId)) return;
    setAutoMode(on);
    localStorage.setItem(AUTO_KEY, on ? "1" : "0");
    m.auto = on;
    m.askCard = false;
    refresh();
  };

  // Teclado sem precisar clicar no campo (como no pagamento): dígito ou letra fora de um campo de texto vai para a
  // comanda; Enter lê. O leitor que digita como teclado com o foco em outro campo (a busca do cardápio): o código volta
  // a ficar só no campo da comanda e é lido. F2: na automática, esta passagem pede o cartão.
  const keys = useRef({ read, scanned, code, refresh });
  keys.current = { read, scanned, code, refresh };
  useEffect(() => {
    if (!open) return;
    const burst = new BurstDetector();
    let before: { el: HTMLInputElement; value: string } | null = null;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing || document.querySelector("[data-dialog]:not([data-page])")) return;
      const k = keys.current, field = input.current, el = document.activeElement;
      const typing = (el instanceof HTMLInputElement && el !== field && el.type !== "checkbox") || el instanceof HTMLTextAreaElement;
      if (e.key === "F2") {
        const m = machine.current;
        if (!m?.auto) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        m.toggleAskCard();
        k.refresh();
        return;
      }
      if (e.key.length === 1) {
        if (burst.char(e.key, e.timeStamp)) before = el instanceof HTMLInputElement && el !== field ? { el, value: el.value } : null;
        if (typing || el === field || !field) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        setCode((c) => `${c}${e.key}`.slice(0, 40));
        field.focus();
        return;
      }
      if (e.key !== "Enter" && e.key !== "Tab" && e.key !== "Backspace") return;
      if (e.key === "Backspace") {
        if (typing || el === field || !field) return;
        e.preventDefault();
        setCode((c) => c.slice(0, -1));
        field.focus();
        return;
      }
      const code = burst.end(e.timeStamp);
      if (el === field) return; // o envio do formulário do campo
      if (code) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (before?.el.isConnected) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(before.el, before.value); before.el.dispatchEvent(new Event("input", { bubbles: true })); }
        k.scanned(code);
      } else if (e.key === "Enter" && !typing && k.code.trim() && !(el instanceof HTMLButtonElement)) {
        e.preventDefault();
        k.read(k.code);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  const m = machine.current, now = Date.now();
  const left = m?.remaining(now) ?? null;
  const shown = m?.weighing?.grams ?? (m?.holding ? 0 : Math.max(0, event?.netGrams ?? 0));
  const plateCents = m?.weighing?.totalCents ?? 0;
  const extrasCents = extras.reduce((t, x) => t + lineTotal(x.unitCents, x.quantity * 1000), 0);
  const totalCents = plateCents + extrasCents;
  const reading = m?.state === "command" || m?.state === "failed";
  const stable = !!event && event.link.state === "connected" && event.state !== "unstable" && event.canConfirm;
  const step = !m ? "" : m.state === "weight" ? (m.holding ? "Retire o prato da balança" : !product ? "Escolha o produto por quilo" : event && event.link.state !== "connected" ? event.message : event?.state === "unstable" ? "Aguardando o peso parar…" : "Coloque o prato na balança")
    : m.state === "command" ? "Passe o cartão da comanda" : m.state === "launching" ? (m.command === null ? "Lançando na próxima comanda livre…" : "Lançando na comanda…") : m.state === "done" ? `Lançado na comanda ${m.command}` : "Não lançado: passe o cartão de novo";
  const tone = !m ? "bg-sunken text-muted" : m.state === "done" ? "bg-success-subtle text-success-text" : m.state === "failed" || m.holding ? "bg-warning-subtle text-warning-text" : m.state === "command" || m.state === "launching" ? "bg-brand-subtle text-brand-text" : "bg-sunken text-strong";
  const icon = !m ? "pi-spinner pi-spin" : m.state === "done" ? "pi-check-circle" : m.state === "failed" ? "pi-exclamation-triangle" : m.state === "launching" ? "pi-spinner pi-spin" : m.state === "command" ? "pi-id-card" : m.holding ? "pi-arrow-up" : "pi-box";
  const locked = m?.state === "launching" || m?.state === "done";
  /** Esta passagem é automática (sem cartão) e a estação está esperando o prato. */
  const autoWaiting = !!m?.autoNow && m.state === "weight";
  const timeout = info?.commandTimeoutS ?? 45, warn = left !== null && left <= FINAL_WARNING_S;

  return (
    <Dialog open={open} title="Balança Rápida" onClose={onClose} width={1000} scan="allow"
      page={{ full: true, hint: info ? `${info.scaleName || "Balança deste PC"} · peso parado ${info.stabilityS} s · cartão em até ${info.commandTimeoutS} s` : "Self-service por quilo: pese e passe o cartão da comanda.", aside: status, back: !scaleOnly }}>
      {error && <p role="alert" className="m-3 mb-0 rounded-lg bg-danger-subtle px-3 py-2 text-[13px] font-semibold text-danger-text">{error}</p>}
      {info && (
        <div className={cx("grid min-h-0 flex-1 gap-3 bg-sunken/50 p-3", showCatalog ? "grid-cols-[minmax(300px,1fr)_minmax(0,2fr)_minmax(300px,1fr)]" : "grid-cols-2")}>
          {/* ── Peso, prato e extras ─────────────────────────────────────────────── */}
          <Panel title="Balança rápida" subtitle="Peso e itens do prato" aside={(
            <IconButton icon={showCatalog ? "pi-eye-slash" : "pi-th-large"} label={showCatalog ? "Ocultar cardápio" : "Mostrar cardápio"} onClick={toggleCatalog} />
          )} footer={(
            <div className="flex flex-col gap-0.5">
              {m?.weighing && <span className="truncate text-[12px] font-semibold text-muted">{m.weighing.product.description}{extras.length ? ` + ${extras.reduce((n, x) => n + x.quantity, 0)} extra(s)` : ""}</span>}
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[13px] font-black tracking-[0.12em] text-strong">TOTAL</span>
                <strong className="num text-[2.4rem] leading-none font-black text-strong" data-quick-total>{brl(totalCents)}</strong>
              </div>
            </div>
          )}>
            <select aria-label="Produto por quilo" value={productId} disabled={!!m?.weighing} onChange={(e) => { setProductId(e.target.value); if (e.target.value) localStorage.setItem(PRODUCT_KEY, e.target.value); else localStorage.removeItem(PRODUCT_KEY); }}
              className="h-10 w-full min-w-0 rounded-lg border border-line bg-card px-2.5 text-[13px] font-semibold text-strong disabled:opacity-70">
              <option value="">Produto por quilo…</option>
              {info.products.map((p) => <option key={p.id} value={p.id}>{p.description} · {brl(p.unitCents)}/kg</option>)}
            </select>
            <div className={cx("relative overflow-hidden rounded-[14px] border border-brand-border/60 bg-linear-to-b from-brand-subtle to-card px-4 text-center transition-[padding]", reading ? "py-3" : "py-5")}>
              <span className="eyebrow">Peso</span>
              <strong className={cx("num block leading-tight font-black whitespace-nowrap text-brand-text transition-[font-size]", reading ? "text-[clamp(1.8rem,2.4vw,2.4rem)]" : "text-[clamp(2.2rem,3vw,3.4rem)]")} data-quick-weight>{formatQty(shown, "KG")} kg</strong>
              <div className="mx-auto mt-2 h-1.5 max-w-[260px] overflow-hidden rounded-full bg-line">
                <div className={cx("h-full rounded-full transition-all duration-500", m?.weighing || stable ? "w-full bg-success" : "w-1/3 animate-pulse bg-brand")} />
              </div>
              <p className="mt-1.5 text-[12px] text-muted">{m?.weighing ? `Peso registrado · ${brl(m.weighing.product.unitCents)}/kg` : stable ? "Peso estável." : `Aguardando leitura estável por ${info.stabilityS} s…`}</p>
            </div>

            <div className={cx("flex items-center gap-2.5 rounded-[12px] px-3.5 py-2.5", tone)} data-quick-step={m?.state}>
              <i className={cx("pi text-[1.15rem]", icon)} />
              <div className="min-w-0">
                <p className="text-[15px] leading-tight font-extrabold" role="status">{step}</p>
                {m?.message && (m.state === "weight" || m.state === "failed") && <p className="mt-0.5 text-[12.5px] font-semibold">{m.message}</p>}
              </div>
            </div>
            {m?.holding && (
              <div className="flex flex-col items-center gap-2 rounded-[12px] border border-dashed border-warning/50 px-3 py-2.5 text-center text-[12.5px] text-muted">
                O peso na balança é o do prato já lançado. Retire o prato; se é outro prato, de peso igual:
                <Button variant="secondary" size="sm" icon="pi pi-refresh" onClick={() => { m.weighAgain(); refresh(); }}>É outro prato: pesar</Button>
              </div>
            )}

            <div className="flex flex-col">
              <span className="eyebrow mb-1.5">Itens</span>
              {!m?.weighing && extras.length === 0 ? (
                <div className="flex flex-col items-center gap-1.5 rounded-[12px] border border-dashed border-line py-5 text-center text-[12.5px] text-muted">
                  <i className="pi pi-shopping-bag text-[1.4rem]" />
                  Coloque o prato na balança.{showCatalog && <><br />Os extras são tocados no cardápio ao lado.</>}
                </div>
              ) : (
                <ul className="flex flex-col divide-y divide-line-subtle rounded-[12px] border border-line bg-card">
                  {m?.weighing && (
                    <li className="flex items-center gap-3 px-3 py-2.5">
                      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-subtle text-brand-text"><i className="pi pi-gauge" /></span>
                      <span className="min-w-0 flex-1"><strong className="block truncate text-[13.5px] text-strong">{m.weighing.product.description}</strong>
                        <small className="num text-[11.5px] text-muted">{formatQty(m.weighing.grams, "KG")} kg × {brl(m.weighing.product.unitCents)}/kg</small></span>
                      <strong className="num text-[14px] text-strong">{brl(plateCents)}</strong>
                    </li>
                  )}
                  {extras.map((x) => (
                    <li key={x.key} className="flex flex-col gap-1 px-3 py-2" data-extra={x.product.code}>
                      <span className="flex items-baseline gap-2">
                        <strong className="min-w-0 flex-1 truncate text-[13.5px] text-strong" title={x.description}>{x.description}</strong>
                        <strong className="num shrink-0 text-[14px] text-strong">{brl(lineTotal(x.unitCents, x.quantity * 1000))}</strong>
                      </span>
                      <span className="flex items-center gap-2">
                        <small className="num min-w-0 flex-1 truncate text-[11.5px] text-muted" title={x.options?.note ?? undefined}>{brl(x.unitCents)} cada{x.options?.note ? ` · ${x.options.note}` : ""}</small>
                        <span className="flex shrink-0 items-center rounded-lg border border-line">
                          <QtyButton icon="pi-minus" label={`Menos ${x.description}`} disabled={locked} onClick={() => changeQty(x.key, -1)} />
                          <span className="num w-7 text-center text-[13.5px] font-black">{x.quantity}</span>
                          <QtyButton icon="pi-plus" label={`Mais ${x.description}`} disabled={locked || x.quantity >= 99} onClick={() => changeQty(x.key, 1)} />
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {!info.scaleId && <p className="text-[12px] text-muted">Balança configurada só neste PC: o prato entra como item por quilo na comanda (sem o histórico da balança no StarChef).</p>}

            <details className="group mt-auto" open={history.length > 0}>
              <summary className="eyebrow flex cursor-pointer list-none items-center gap-1.5 select-none"><i className="pi pi-history" />Últimos pratos ({history.length})</summary>
              <div className="mt-1.5 flex flex-col gap-1.5">
                {history.length === 0 && <p className="text-[12px] text-muted">Nenhum ainda.</p>}
                {history.map((x) => (
                  <div key={x.id} data-weighed={x.command} data-weighing={x.id} className="flex items-center gap-2 rounded-lg border border-line bg-card px-2.5 py-1.5 text-[12.5px]">
                    <strong className="num text-strong">Comanda {x.command}</strong>
                    <span className="num text-muted">{formatQty(x.grams, "KG")} kg · {x.at}</span>
                    {x.printError && <i className="pi pi-print text-warning-text" title="A etiqueta não saiu" />}
                    <strong className="num ml-auto text-strong">{brl(x.totalCents)}</strong>
                  </div>
                ))}
              </div>
            </details>
          </Panel>

          {/* ── Cardápio dos extras ──────────────────────────────────────────────── */}
          {showCatalog && (
            <Panel title="Cardápio" aside={(
              <Input aria-label="Buscar extra" placeholder="Buscar bebida, sobremesa…" value={search} autoComplete="off" onChange={(e) => setSearch(e.target.value.slice(0, 60))}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); if (e.key === "Escape") setSearch(""); input.current?.focus(); } }} className="h-9 max-w-[260px] text-[13px]" />
            )} body="flex min-h-0 flex-1 flex-col p-3">
              <ProductGrid text={search.trim()} step={NO_STEP} stamp={null} onPick={onPick} />
            </Panel>
          )}

          {/* ── Comanda ──────────────────────────────────────────────────────────── */}
          <Panel title="Comanda" subtitle={m?.command ? `Comanda ${m.command}` : m?.autoNow ? "Comanda automática" : code.trim() ? `Comanda ${code.trim()}` : "Comanda não lida"} aside={(
            <div className="flex shrink-0 rounded-lg border border-line bg-card p-0.5" role="radiogroup" aria-label="Modo da comanda">
              {([[false, "Ler", "pi-id-card", "Ler comanda: o cliente passa o cartão depois de pesar"], [true, "Automática", "pi-sort-numeric-up", info?.scaleId ? "Comanda automática: o prato vai para a próxima comanda livre, em ordem crescente (o StarChef escolhe, sem repetir entre as balanças)" : "A comanda automática precisa da balança cadastrada no StarChef (F8 › Equipamentos)"]] as const).map(([on, label, ic, tip]) => (
                <button key={label} type="button" role="radio" aria-checked={(autoMode && !!info?.scaleId) === on} title={tip} disabled={!!m?.weighing || (on && !info?.scaleId)}
                  onMouseDown={(e) => e.preventDefault()} onClick={() => chooseAuto(on)}
                  className={cx("inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                    (autoMode && !!info?.scaleId) === on ? "bg-brand text-on-brand" : "text-muted hover:bg-hover hover:text-strong")}><i className={cx("pi text-[11px]", ic)} />{label}</button>
              ))}
            </div>
          )} footer={(
            <div className="flex flex-col gap-2">
              {m?.state === "launching" ? <Button size="lg" loading disabled className="w-full">Lançando…</Button>
                : m?.state === "done" ? <Button size="lg" variant="success" icon="pi pi-check" disabled className="w-full">Pedido lançado</Button>
                  : m?.auto && m.state === "failed" ? <Button size="lg" icon="pi pi-refresh" className="w-full" onClick={() => { if (m.retryAuto()) { refresh(); void launch(); } }}>Tentar de novo na automática</Button>
                    : <Button size="lg" icon="pi pi-check" className="w-full" disabled={!code.trim() || !reading} onClick={() => read(code)}>Finalizar na comanda</Button>}
              {m?.weighing && m.state !== "launching" && m.state !== "done" && (
                <Button variant="ghost" icon="pi pi-times" className="w-full" onClick={() => { m.cancel(); setCode(""); dropExtras(); refresh(); }}>Cancelar pesagem</Button>
              )}
            </div>
          )}>
            <div className="flex flex-col items-center text-center">
              {(m?.state === "launching" || m?.state === "done") && m.command && (
                <>
                  <span className="text-[13px] font-extrabold tracking-[0.3em] text-muted">COMANDA</span>
                  <strong className="num text-[5.5rem] leading-[1.02] font-black text-brand-text">{m.command}</strong>
                </>
              )}
              <span className="mt-1 text-[13px] font-extrabold tracking-[0.3em] text-muted">{m?.command && (m.state === "launching" || m.state === "done") ? "TOTAL" : "TOTAL A LANÇAR"}</span>
              <strong className={cx("num leading-tight font-black text-strong", reading ? "text-[2.5rem]" : "text-[2.9rem]")}>{brl(totalCents)}</strong>
              {m?.state === "launching" && <p className="mt-3 flex items-center gap-2 text-[15px] font-extrabold"><i className="pi pi-spin pi-spinner" />{m.command === null ? "Escolhendo a próxima comanda livre…" : "Finalizando. Não retire a comanda."}</p>}
              {m?.state === "done" && <p className="mt-3 flex items-center gap-2 text-[15px] font-extrabold text-success-text"><i className="pi pi-check-circle text-[1.6rem]" />Pedido lançado com sucesso.</p>}
            </div>

            {left !== null && (
              <div className="flex flex-col gap-1">
                <p className={cx("num text-center font-extrabold", warn ? "text-[15px] text-danger-text" : "text-[13px] text-muted")}>
                  {warn ? `A pesagem será cancelada em ${left} s. Leia a comanda.` : `${left} s para ler o cartão`}
                </p>
                <div className="h-1.5 overflow-hidden rounded-full bg-line">
                  <div className={cx("h-full rounded-full transition-[width] duration-300 ease-linear", warn ? "bg-danger" : "bg-brand")} style={{ width: `${Math.min(100, (left / timeout) * 100)}%` }} />
                </div>
              </div>
            )}
            {m?.state === "failed" && m.message && <p className="rounded-lg bg-danger-subtle px-3 py-2 text-center text-[13px] font-bold text-danger-text">{m.message}</p>}

            {m?.auto && m.state === "weight" && (
              <div className="flex flex-col items-center gap-2 rounded-[12px] border border-dashed border-line px-3 py-4 text-center" data-auto-command>
                {m.askCard ? (
                  <p className="text-[12.5px] text-muted">Esta passagem pede o cartão: o prato vai para a comanda lida (o segundo prato do mesmo cliente).</p>
                ) : (
                  <>
                    <i className="pi pi-sort-numeric-up text-[1.6rem] text-brand-text" />
                    <p className="text-[12.5px] text-muted">Comanda automática: pese o prato e ele entra na próxima comanda livre, em ordem crescente.</p>
                  </>
                )}
                {lastAuto && <p className="num text-[13px] font-bold text-strong">Última lançada: comanda {lastAuto}</p>}
                <Button size="sm" variant={m.askCard ? "primary" : "secondary"} icon="pi pi-id-card" onClick={() => { m.toggleAskCard(); refresh(); }}>
                  {m.askCard ? "Esta passagem pede a comanda" : "Pedir a comanda nesta passagem"} <Kbd>F2</Kbd>
                </Button>
              </div>
            )}

            <form className={cx("flex flex-col gap-2.5", ((!reading && m?.state !== "weight") || autoWaiting) && "hidden")} onSubmit={(e) => { e.preventDefault(); read(code); }}>
              {m?.state === "weight" && (
                <p className="flex flex-col items-center gap-1 py-2 text-center text-[12.5px] text-muted"><i className="pi pi-id-card text-[1.5rem]" />Pese o prato para liberar a leitura da comanda.</p>
              )}
              <Input ref={input} autoFocus aria-label="Comanda" placeholder="Código da comanda" value={code} autoComplete="off" inputMode="numeric"
                onChange={(e) => setCode(e.target.value.slice(0, 40))}
                className={cx("h-14 text-center text-[1.6rem] font-black tracking-wider placeholder:text-[1rem] placeholder:font-semibold placeholder:tracking-normal", !reading && "opacity-60")} />
              {reading && (
                <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Teclado da comanda">
                  {["1", "2", "3", "4", "5", "6", "7", "8", "9", "C", "0", "back"].map((k) => (
                    <button key={k} type="button" tabIndex={-1} aria-label={k === "back" ? "Apagar" : k === "C" ? "Limpar" : k} onMouseDown={(e) => e.preventDefault()} onClick={() => keypad(k)}
                      className="num grid h-11 place-items-center rounded-[10px] border border-line-strong bg-card text-[1.35rem] font-black text-strong transition-colors hover:border-brand-border hover:bg-hover active:scale-[0.97]">
                      {k === "back" ? <i className="pi pi-delete-left text-[1.2rem]" /> : k}
                    </button>
                  ))}
                </div>
              )}
              {!reading && <p className="text-center text-[11.5px] text-muted">Aproxime a comanda do leitor, ou digite o número e Enter.</p>}
            </form>
          </Panel>
        </div>
      )}
      <OptionsDialog product={choosing} initial={null} onClose={() => setChoosing(null)} onConfirm={(o) => { const p = choosing!; setChoosing(null); addExtra(p, o); }} />
    </Dialog>
  );
}

/** Uma coluna: cabeçalho, corpo que rola e rodapé de mesma altura nas três (o TOTAL e o botão de lançar se alinham). */
function Panel({ title, subtitle, aside, footer, body, children }: { title: string; subtitle?: string; aside?: ReactNode; footer?: ReactNode; body?: string; children: ReactNode }) {
  return (
    <section className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[14px] border border-line bg-card shadow-sm" aria-label={title}>
      <header className="flex h-[58px] shrink-0 items-center gap-2 border-b border-line-subtle bg-sunken/40 px-4">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[15.5px] font-black text-strong">{title}</h3>
          {subtitle && <p className="num truncate text-[12px] text-muted">{subtitle}</p>}
        </div>
        {aside}
      </header>
      <div className={body ?? "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 *:shrink-0"}>{children}</div>
      {footer && <footer className="flex min-h-[92px] shrink-0 flex-col justify-center border-t border-line-subtle bg-sunken/40 px-4 py-3">{footer}</footer>}
    </section>
  );
}

const IconButton = ({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) => (
  <button type="button" aria-label={label} title={label} onMouseDown={(e) => e.preventDefault()} onClick={onClick}
    className="grid size-9 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-strong"><i className={cx("pi", icon)} /></button>
);

const QtyButton = ({ icon, label, disabled, onClick }: { icon: string; label: string; disabled?: boolean; onClick: () => void }) => (
  <button type="button" tabIndex={-1} aria-label={label} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={onClick}
    className="grid size-8 place-items-center text-muted transition-colors hover:text-strong disabled:opacity-40"><i className={cx("pi text-[11px]", icon)} /></button>
);
