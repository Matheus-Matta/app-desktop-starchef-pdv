/**
 * Tela do PDV (frente de caixa). Regras de venda ficam em `shared/sale.ts`; aqui só layout e teclado.
 * Em telas estreitas o cabeçalho mostra primeiro o que pede atenção; o resto aparece a partir de 1280 px.
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { OrderDetail, Product, SaleSummary, SessionInfo, TerminalSync } from "../../../shared/ipc.ts";
import { brl, formatQty, parseMoney, parseQty } from "../../../shared/money.ts";
import * as S from "../../../shared/sale.ts";
import { couponUndo, discountUndo, documentUndo, feeUndo, paymentUndo } from "../../../shared/undo.ts";
import type { ScaleLink } from "../../../shared/scale.ts";
import { useScannerCapture } from "../lib/capture.ts";
import { keyOf, type Screen } from "../lib/pdvShortcuts.ts";
import { useStable } from "../lib/stable.ts";
import { isTextField, press, toggleSearch, useShortcuts } from "../lib/shortcuts.ts";
import { Button, Dialog, cx, Input, Kbd, selecting, Tag } from "../ui";
import Checkout from "./Checkout.tsx";
import ProductsPanel from "./ProductsPanel.tsx";
import ProductGrid, { type ProductGridHandle, useGridKeys } from "./ProductGrid.tsx";
import ItemsPanel from "./ItemsPanel.tsx";
import Rail, { type RailAction } from "./Rail.tsx";
import SummaryPanel from "./SummaryPanel.tsx";
import SaleTable from "./SaleTable.tsx";
import { CashOpDialog, CashPage } from "./CashDialog.tsx";
import { CancelOrderDialog } from "./CancelOrder.tsx";
import { OrderEditor } from "./OrderEditor.tsx";
import { HelpDialog } from "./HelpDialog.tsx";
import { ApprovalDialog, ConfirmDialog, DanfeQuestionDialog, PromptDialog, RecoverDialog, SearchDialog } from "./Dialogs.tsx";
import { OptionsDialog } from "./OptionsDialog.tsx";
import { CommandsDialog } from "./CommandsDialog.tsx";
import { ServiceDialog } from "./ServiceDialog.tsx";
import { UpdateDialog } from "./UpdateDialog.tsx";
import { printNote } from "./printNote.ts";
import { usePdv } from "./usePdv.ts";
import { WeighDialog } from "./WeighDialog.tsx";
import logo from "../assets/logo.png";

// Telas de uso eventual: carregadas só na primeira vez que abrem (a abertura do PDV fica mais leve)
/**
 * Carrega a tela de uso eventual; falhou (no `npm run dev` o arquivo vem do Vite pela rede do Chromium, que pode estar
 * reiniciando), tenta de novo duas vezes antes de deixar o erro para a tela de erro.
 */
const retry = <T,>(load: () => Promise<T>, left = 2): Promise<T> =>
  load().catch((e: unknown) => (left > 0 ? new Promise<T>((r) => setTimeout(() => r(retry(load, left - 1)), 700)) : Promise.reject(e)));
const CustomersPage = lazy(() => retry(() => import("./CustomersPage.tsx")).then((m) => ({ default: m.CustomersPage })));
const FiscalDialog = lazy(() => retry(() => import("./FiscalDialog.tsx")).then((m) => ({ default: m.FiscalDialog })));
const OrdersDialog = lazy(() => retry(() => import("./OrdersDialog.tsx")).then((m) => ({ default: m.OrdersDialog })));
const KitchenDialog = lazy(() => retry(() => import("./KitchenReports.tsx")).then((m) => ({ default: m.KitchenDialog })));
const ReportDialog = lazy(() => retry(() => import("./KitchenReports.tsx")).then((m) => ({ default: m.ReportDialog })));
const QuickScalePage = lazy(() => retry(() => import("./QuickScalePage.tsx")).then((m) => ({ default: m.QuickScalePage })));
const SyncDialog = lazy(() => retry(() => import("./SyncDialog.tsx")).then((m) => ({ default: m.SyncDialog })));
const LanDialog = lazy(() => retry(() => import("./LanDialog.tsx")).then((m) => ({ default: m.LanDialog })));
const HardwareDialog = lazy(() => retry(() => import("./HardwareDialog.tsx")).then((m) => ({ default: m.HardwareDialog })));

type Dlg = null | "customers" | "help" | "search" | "document" | "qty" | "discount" | "approveDiscount" | "openCash" | "surcharge" | "pay" | "recover" | "cancelSale" | "cash" | "hardware" | "fiscal" | "sync" | "commands" | "tables" | "cancelItem" | "orders" | "service" | "kitchen" | "report" | "more" | "update" | "lan" | "exit" | "quickScale" | { weight: Product; options?: S.ItemOptions } | { manual: Product; options?: S.ItemOptions } | { options: Product; qtyMilli?: number; itemId?: string; current?: S.ItemOptions | null };

/** Telas que ocupam o centro; as demais são diálogos (o cliente, F5, é diálogo). */
const PAGES = new Set<unknown>(["pay", "customers", "orders", "commands", "tables", "cash", "kitchen", "fiscal", "sync", "report", "hardware", "more", "update", "lan", "quickScale"]);
const HAS_LETTER = /[a-zà-ú]/i;
/** Código interno digitado (1, 2, 99…): abre a lista também. Código de barras (8+ dígitos, vindo do leitor) não abre. */
const SHORT_CODE = /^\d{1,6}$/;
/** Com o caixa fechado só estas telas abrem (configurar o terminal e abrir o caixa); o resto fica bloqueado, como no pdv_desktop. */
const WITHOUT_CASH = new Set<unknown>(["customers", "cash", "openCash", "more", "hardware", "fiscal", "kitchen", "sync", "report", "help", "exit", "update", "lan", "quickScale"]);

/** Caixa fechado: cobre a área de trabalho e pede para abrir o caixa. Enter ou F6 abre; F8 vai às configurações. */
function CashLock({ onOpen, onMore }: { onOpen: () => void; onMore: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const keys = useRef({ onOpen, onMore });
  keys.current = { onOpen, onMore };
  useEffect(() => {
    button.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector("[data-dialog]:not([data-lock])")) return;
      if (e.key === "Enter" || e.key === "F6") { e.preventDefault(); keys.current.onOpen(); } else if (e.key === "F8") { e.preventDefault(); keys.current.onMore(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div data-dialog data-lock role="dialog" aria-modal="true" aria-label="Caixa fechado" className="absolute inset-0 z-40 grid place-items-center bg-ground/95 p-4 animate-fade-up">
      <div className="flex w-[min(460px,100%)] flex-col items-center gap-2 rounded-2xl border border-line bg-card px-8 py-8 text-center shadow-panel short:py-5">
        <span className="mb-2 grid size-16 place-items-center rounded-2xl bg-secondary-subtle text-[30px] text-secondary"><i className="pi pi-lock" /></span>
        <h2 className="text-[24px] font-extrabold text-strong">Abra o caixa para iniciar</h2>
        <p className="text-[13.5px] text-muted">O PDV só registra vendas com o caixa aberto neste terminal. Informe o fundo de troco para começar.</p>
        <Button ref={button} size="lg" icon="pi pi-lock-open" className="mt-3 w-full" onClick={onOpen}>Abrir caixa <Kbd className="border-white/40 text-inherit">Enter</Kbd></Button>
        <Button variant="ghost" size="sm" icon="pi pi-cog" onClick={onMore}>Equipamentos e nota fiscal <Kbd>F8</Kbd></Button>
      </div>
    </div>
  );
}
/** Abertura com diferença esperando autorização: bloqueia o PDV e pede observação e senha do restaurante. */
function OpeningLock({ opening, hasPassword, managerOnly, onDone, onMore, onSync }: { opening: { id: string; openedAt: string; current: boolean; kind: "opening" | "closing"; differenceCents: number | null }; hasPassword: boolean; /** loja sem senha do restaurante e operador sem cargo de gerente: só o gerente autoriza */ managerOnly: boolean; onDone: () => void; onMore: () => void; onSync: () => void }) {
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setReason(""); setPassword(""); setError(null); first.current?.focus(); }, [opening.id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector("[data-dialog]:not([data-lock])")) return;
      if (e.key === "F8") { e.preventDefault(); onMore(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onMore]);
  const closing = opening.kind === "closing";
  const at = new Date(opening.openedAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const submit = async () => {
    if (busy) return;
    const why = reason.replace(/\s+/g, " ").trim();
    if (why.length < 3) return setError(`Escreva a observação (por que ${closing ? "a contagem" : "o troco"} não confere).`);
    if (hasPassword && !password) return setError("Digite a senha do restaurante.");
    setBusy(true);
    setError(null);
    try {
      let grant = ""; // loja sem senha do restaurante: vale a observação
      if (hasPassword) {
        const g = await window.starchef.approval.verify(password, "cash", closing ? "Autorizar fechamento" : "Autorizar abertura").catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
        setPassword("");
        if (!g.ok) return setError(g.error);
        grant = g.data;
      }
      const r = await window.starchef.cash.approve(opening.kind, opening.id, grant, why).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
      if (!r.ok) return setError(r.error);
      onDone();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-dialog data-lock role="dialog" aria-modal="true" aria-label={closing ? "Fechamento a autorizar" : "Abertura a autorizar"} data-opening-lock={opening.id} data-kind={opening.kind} className="absolute inset-0 z-40 grid place-items-center bg-ground/95 p-4 animate-fade-up">
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="flex w-[min(480px,100%)] flex-col gap-3 rounded-2xl border border-line bg-card px-8 py-7 shadow-panel short:py-5">
        <span className="mx-auto mb-1 grid size-16 place-items-center rounded-2xl bg-warning-subtle text-[30px] text-warning-text"><i className="pi pi-lock" /></span>
        <h2 className="text-center text-[22px] font-extrabold text-strong">{closing ? "Autorize o fechamento do caixa" : "Autorize a abertura do caixa"}</h2>
        {!!opening.differenceCents && (
          <p className="text-center text-[15px] font-bold text-strong" data-difference={opening.differenceCents}>
            Diferença: <span className={opening.differenceCents < 0 ? "text-danger-text" : "text-success-text"}>{opening.differenceCents > 0 ? "+" : ""}{brl(opening.differenceCents)} ({opening.differenceCents > 0 ? "sobra" : "falta"})</span>
          </p>
        )}
        <p className="text-center text-[13.5px] text-muted">
          {closing
            ? <>O valor contado no fechamento do turno aberto em {at} não confere com o esperado. O StarChef só libera o caixa (e as vendas dos turnos seguintes) depois da autorização, e o PDV fica bloqueado até lá.</>
            : <>O troco informado {opening.current ? "neste turno" : `no turno aberto em ${at}`} não confere com o último fechamento do caixa. O StarChef só recebe as vendas dele depois da autorização, e o PDV fica bloqueado até lá.</>}
        </p>
        {managerOnly ? (
          <p role="note" data-manager-only className="rounded-lg bg-warning-subtle px-3 py-2.5 text-center text-[13.5px] font-semibold text-warning-text">
            A loja não tem senha do restaurante: só um gerente autoriza. Um gerente entra neste PDV e autoriza aqui, ou aprova no StarChef — o PDV libera sozinho em seguida.
          </p>
        ) : (<>
        <label className="flex flex-col gap-1">
          <span className="label">Observação</span>
          <textarea ref={first} rows={2} aria-label="Observação" value={reason} maxLength={300} onChange={(e) => { setReason(e.target.value); setError(null); }}
            className="rounded-lg border border-line bg-field px-3 py-2 text-[14px] text-strong outline-none focus:border-brand" placeholder="Ex.: troco conferido pelo gerente" />
        </label>
        {hasPassword && (
          <label className="flex flex-col gap-1">
            <span className="label">Senha do restaurante</span>
            <Input type="password" aria-label="Senha do restaurante" autoComplete="off" value={password} onChange={(e) => { setPassword(e.target.value); setError(null); }} />
          </label>
        )}
        {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
        <Button type="submit" size="lg" icon="pi pi-lock-open" loading={busy} className="w-full">Autorizar</Button>
        </>)}
        <div className="flex justify-center gap-2">
          <Button type="button" variant="ghost" size="sm" icon="pi pi-sync" onClick={onSync}>Fila de envio</Button>
          <Button type="button" variant="ghost" size="sm" icon="pi pi-cog" onClick={onMore}>Mais opções <Kbd>F8</Kbd></Button>
        </div>
      </form>
    </div>
  );
}
const IN_MORE = new Set<unknown>(["hardware", "kitchen", "fiscal", "sync", "report", "more", "update", "lan", "quickScale"]);

/** Valor já aplicado no campo do diálogo ("12,50"); sem valor, campo vazio. */
const moneyField = (cents?: number) => (cents ? (cents / 100).toFixed(2).replace(".", ",") : "");
/** Vazio vale 0: confirmar o campo apagado tira o desconto ou o acréscimo. */
const moneyOf = (text: string) => (text.trim() === "" ? 0 : parseMoney(text));

/** A Balança Rápida estava aberta neste PC: o PDV volta direto nela (o operador da estação não precisa reabrir). */
const STATION_KEY = "starchef.quickScale.open";
/** Colunas da grade de produtos da venda, por PC (vazio: quantas couberem). */
const COLUMNS_KEY = "starchef.pdv.columns";
const COLUMN_CHOICES = [null, 2, 3, 4, 5, 6, 7, 8] as const;
const savedColumns = () => { const n = Number(localStorage.getItem(COLUMNS_KEY)); return COLUMN_CHOICES.includes(n as never) ? n : null; };

/** Quantas colunas de produtos na venda: a escolha fica neste PC. */
function ColumnsDialog({ open, value, onPick, onClose }: { open: boolean; value: number | null; onPick: (n: number | null) => void; onClose: () => void }) {
  return (
    <Dialog open={open} title="Colunas dos produtos" onClose={onClose} width={520}>
      <p className="mb-3 text-[13px] text-muted">Mais colunas deixam os cartões menores e mostram mais produtos de uma vez. Vale só neste computador.</p>
      <div className="grid grid-cols-4 gap-2" role="radiogroup" aria-label="Colunas">
        {COLUMN_CHOICES.map((n) => (
          <button key={n ?? "auto"} type="button" role="radio" aria-checked={value === n} data-columns-choice={n ?? "auto"} onClick={() => onPick(n)}
            className={cx("flex flex-col items-center gap-2 rounded-[10px] border p-2.5 transition-colors", value === n ? "border-brand bg-brand-subtle text-brand-text" : "border-line bg-card text-strong hover:border-brand-border hover:bg-hover")}>
            <span className="grid h-9 w-full gap-[3px]" style={{ gridTemplateColumns: `repeat(${n ?? 3}, minmax(0, 1fr))` }} aria-hidden>
              {Array.from({ length: (n ?? 3) * 2 }, (_, i) => <span key={i} className={cx("rounded-[3px]", value === n ? "bg-brand/60" : "bg-line-strong", n === null && "opacity-60")} />)}
            </span>
            <strong className="text-[13px]">{n === null ? "Automático" : `${n} colunas`}</strong>
          </button>
        ))}
      </div>
    </Dialog>
  );
}

const FEEDBACK_TONE = { info: "text-muted", success: "text-success-text", warning: "text-warning-text", danger: "text-danger-text" } as const;

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 15_000); return () => clearInterval(t); }, []);
  return <span className="num whitespace-nowrap"><span className="hidden 2xl:inline">{now.toLocaleDateString("pt-BR")} </span>{now.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}</span>;
}

const MORE = [
  ["hardware", "Equipamentos", "pi pi-desktop", "Balança, impressora, gaveta, leitor e visor", ""], ["fiscal", "Nota fiscal", "pi pi-receipt", "Certificado, CSC, série e notas", ""], ["kitchen", "Cozinha", "pi pi-print", "Cupons de cozinha e impressoras", ""],
  ["quickScale", "Balança Rápida", "pi pi-gauge", "Self-service por quilo: pesa e lança na comanda", ""],
  ["sync", "Envio ao StarChef", "pi pi-cloud-upload", "O que falta enviar e recusas", keyOf("notifications")], ["lan", "Rede da loja", "pi pi-sitemap", "Outros caixas da loja e se estão conectados", ""], ["report", "Relatório", "pi pi-chart-bar", "Vendas deste terminal", ""], ["update", "Atualização", "pi pi-sync", "Versão do app e buscar atualização", ""], ["help", "Ajuda", "pi pi-question-circle", "Todos os atalhos", keyOf("help")],
] as const;

/** O aviso do "Sincronizar terminal": o que veio, o que ficou com a cópia guardada e o que ainda falta enviar. */
export function syncMessage(r: TerminalSync): { tone: "success" | "warning"; text: string } {
  const at = new Date(r.at).toLocaleTimeString("pt-BR", { timeStyle: "short" });
  const left = r.pending > 0 ? ` ${r.pending} envio(s) ainda na fila.` : "";
  if (!r.online) return { tone: "warning", text: `Sem conexão com o StarChef: o terminal segue com o que está guardado (${r.products} produtos).${left}` };
  if (r.failed.length) return { tone: "warning", text: `Sincronizado às ${at}, menos: ${r.failed.map((f) => `${f.label} (${f.why})`).join("; ")}.${left}` };
  return { tone: "success", text: `Terminal sincronizado às ${at}: ${r.products} produtos, impressoras, balanças, comandas, mesas, pedidos e clientes.${left}` };
}

/**
 * Tudo chega sozinho (avisos do StarChef em segundos e buscas periódicas). O botão sincroniza agora, de uma vez: rede que
 * derrubou o canal, PDV que acabou de voltar, cadastro mudado no StarChef.
 */
function SyncTile({ onDone }: { onDone: () => void }) {
  const [state, setState] = useState<{ busy: boolean; message: string | null; ok: boolean }>({ busy: false, message: null, ok: true });
  const run = async () => {
    if (state.busy) return;
    setState({ busy: true, message: null, ok: true });
    const r = await window.starchef.catalog.syncAll().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    const m = r.ok ? syncMessage(r.data) : { tone: "warning" as const, text: r.error };
    setState({ busy: false, ok: m.tone === "success", message: m.text });
    onDone();
  };
  return (
    <button type="button" data-action="sync-terminal" disabled={state.busy} onClick={() => void run()} className="flex items-center gap-3 rounded-[10px] border border-line bg-card p-2.5 text-left transition hover:border-brand hover:shadow-sm disabled:opacity-70">
      <span className="grid size-12 shrink-0 place-items-center rounded-[10px] border border-brand-border bg-brand-subtle text-[20px] text-brand-text"><i className={cx("pi pi-sync", state.busy && "pi-spin")} /></span>
      <span className="min-w-0 flex-1"><strong className="block text-[13.5px] text-strong">Sincronizar terminal</strong>
        <small role="status" className={cx("text-[11.5px]", state.message ? (state.ok ? "text-success-text" : "text-warning-text") : "text-muted")}>{state.busy ? "Sincronizando com o StarChef…" : state.message ?? "Produtos, impressoras, balanças, comandas, mesas, pedidos e clientes"}</small></span>
    </button>
  );
}

function MoreDialog({ open, onClose, onPick, onCatalog }: { open: boolean; onClose: () => void; onPick: (id: (typeof MORE)[number][0]) => void; onCatalog: () => void }) {
  return (
    <Dialog open={open} title="Mais" onClose={onClose} width={1100} page={{ hint: "Configurações e telas usadas com menos frequência." }}>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
        <SyncTile onDone={onCatalog} />
        {MORE.map(([id, label, icon, hint, key]) => (
          <button key={id} type="button" onClick={() => onPick(id)} className="flex items-center gap-3 rounded-[10px] border border-line bg-card p-2.5 text-left transition hover:border-brand hover:shadow-sm">
            <span className="grid size-12 shrink-0 place-items-center rounded-[10px] border border-brand-border bg-brand-subtle text-[20px] text-brand-text"><i className={icon} /></span>
            <span className="min-w-0 flex-1"><strong className="block text-[13.5px] text-strong">{label}</strong><small className="text-[11.5px] text-muted">{hint}</small></span>{key && <Kbd>{key}</Kbd>}
          </button>
        ))}
      </div>
    </Dialog>
  );
}

export default function PdvPage({ session, theme, onToggleTheme }: { session: SessionInfo; theme: "light" | "dark"; onToggleTheme: () => void }) {
  const pdv = usePdv(session.canDiscount);
  const { sale } = pdv;
  /** Layout da loja (StarChef › Restaurante › Layout do PDV): grade de produtos em cartões, ou a frente de caixa de mercado. */
  const restaurant = session.layout !== "market";
  const grid = useRef<ProductGridHandle>(null);
  // Catálogo relido: a venda aberta acompanha o preço de agora (e avisa).
  const { reprice } = pdv;
  useEffect(() => { if (session.catalog.at) void reprice(); }, [session.catalog.at, reprice]);
  const [dlg, setDlgState] = useState<Dlg>(null);
  /**
   * Todo diálogo aberto por cima do pagamento volta para ele ao fechar (como o CPF e o cliente): desconto com senha,
   * quantidade, item, ajuda… Só as páginas (e o próprio pagamento) trocam de tela.
   */
  const setDlg = useCallback((next: Dlg | ((d: Dlg) => Dlg)) => setDlgState((cur) => {
    const d = typeof next === "function" ? next(cur) : next;
    if (cur === "pay" && d !== null && d !== "pay" && !PAGES.has(d)) ret.current = "pay";
    return d;
  }), []);
  const [view, setView] = useState<"sale" | "products">("sale");
  const isPage = PAGES.has(dlg);
  /** A Balança Rápida ocupa a tela toda: sem cabeçalho, menu lateral e rodapé do PDV (a barra dela mostra o essencial). */
  const station = dlg === "quickScale";
  const [askExit, setAskExit] = useState(false);
  const [columns, setColumns] = useState<number | null>(savedColumns);
  const [columnsOpen, setColumnsOpen] = useState(false);
  /** Sem caixa aberto a venda (e o que vende) fica bloqueada. */
  const locked = pdv.ready && !pdv.cash && !WITHOUT_CASH.has(dlg);
  const approvalLock = pdv.ready && !locked && pdv.openings.length > 0 && !WITHOUT_CASH.has(dlg);
  const hasCash = useRef(false);
  hasCash.current = !!pdv.cash;
  const search = useRef<HTMLInputElement>(null);
  const [lookup, setLookup] = useState("");
  const [category, setCategory] = useState({ n: 0, delta: 0 });
  const [lastCode, setLastCode] = useState<string | null>(null);
  const lastRead = useRef(-1000);
  /** Para onde o diálogo aberto de dentro do pagamento volta. */
  const ret = useRef<Dlg>(null);
  const [code, setCode] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const lastRow = useRef<HTMLTableRowElement>(null);
  const t = useMemo(() => S.totals(sale), [sale]);
  const feeBp = useRef(0);
  // Entra ao cobrar comanda; se o cliente já recusou nesta venda, continua fora.
  const withFee = (s: S.Sale) => (s.fee || feeBp.current <= 0 ? s : S.setFee(s, { bp: feeBp.current, on: true }));
  const taken = useMemo(() => new Set(sale.items.flatMap((i) => (i.command && !i.cancelled ? [i.command.itemId] : []))), [sale]);
  const close = useCallback(() => { setDlg(ret.current); ret.current = null; }, []);

  // Estação: o perfil Balança só tem ela; os demais voltam nela se o PC ficou na Balança Rápida da última vez.
  const restored = useRef(false);
  useEffect(() => {
    if (!pdv.ready) return;
    if (!restored.current) {
      restored.current = true;
      if (session.scaleOnly || localStorage.getItem(STATION_KEY) === "1") return setDlg("quickScale");
    }
    if (session.scaleOnly && dlg !== "quickScale") return setDlg("quickScale");
    if (dlg === "quickScale") localStorage.setItem(STATION_KEY, "1");
    else localStorage.removeItem(STATION_KEY);
  }, [pdv.ready, dlg, session.scaleOnly, setDlg]);
  // Tela cheia de verdade enquanto a estação está aberta; ao sair, a janela volta a como estava.
  useEffect(() => {
    if (!station) return;
    let left = false, was: boolean | null = null;
    void window.starchef.app.setFullscreen(true).then((w) => { was = w; if (left && !w) void window.starchef.app.setFullscreen(false); }, () => undefined);
    return () => { left = true; if (was === false) void window.starchef.app.setFullscreen(false); };
  }, [station]);
  const fromPay = (open: () => void) => { ret.current = "pay"; open(); };
  /** Diálogo aberto de dentro do pagamento: o pagamento continua na tela, por baixo. */
  const behindPay = ret.current === "pay" && dlg !== "pay" && !PAGES.has(dlg);
  /** "Editar" pedido: aberto na tela de venda, só para ver, imprimir e cancelar. */
  const [editing, setEditing] = useState<{ order: OrderDetail; sale: SaleSummary | undefined } | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<SaleSummary | null>(null);
  /** Busca por nome no campo de leitura: lista abaixo do campo. */
  const [hits, setHits] = useState<Product[]>([]);
  const [hit, setHit] = useState(0);

  const [link, setLink] = useState<ScaleLink>({ state: "disconnected", message: "—" });
  useEffect(() => {
    void window.starchef.scale.status().then((r) => { if (r.ok) setLink(r.data.link); });
    return window.starchef.scale.onLink(setLink);
  }, []);

  useEffect(() => { if (dlg === null || dlg === "commands" || dlg === "tables") void window.starchef.hardware.reference().then((r) => { if (r.ok) feeBp.current = r.data.feeBp ?? 0; }, () => undefined); }, [dlg]);
  const [update, setUpdate] = useState<string | null>(null);
  useEffect(() => {
    const load = () => void window.starchef.update.state().then((u) => setUpdate(u.status === "ready" ? u.version : null), () => undefined);
    load();
    return window.starchef.update.onChange(load);
  }, []);

  const [fiscal, setFiscal] = useState<{ ready: boolean; enabled: boolean; pending: number; sefaz: "unknown" | "online" | "offline"; due: string | null } | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => void window.starchef.fiscal.info().then((r) => { if (alive && r.ok) setFiscal({ ready: r.data.ready, enabled: r.data.enabled, pending: r.data.pending, sefaz: r.data.sefaz.state, due: r.data.contingencyDue }); }, () => undefined);
    load();
    const off = window.starchef.fiscal.onChange(load);
    const timer = setInterval(load, 60_000); // o prazo anda mesmo sem novidade
    return () => { alive = false; off(); clearInterval(timer); };
  }, []);
  const dueHours = fiscal?.due ? Math.floor((Date.parse(fiscal.due) - Date.now()) / 3_600_000) : null;

  // Visor do cliente: acompanha a venda; ao concluir, mostra o troco até a próxima leitura.
  const closing = useRef<{ total: number; change: number } | null>(null);
  useEffect(() => {
    const last = [...sale.items].reverse().find((i) => !i.cancelled);
    if (last) closing.current = null;
    const phase = closing.current ? "done" : !last ? "idle" : dlg === "pay" || behindPay ? "payment" : "sale";
    void window.starchef.display.show({ store: session.restaurantName, phase, totalCents: closing.current?.total ?? t.total, remainingCents: t.remaining, changeCents: closing.current?.change ?? t.change,
      item: last ? { description: last.description, qtyMilli: last.qtyMilli, unit: last.unit, totalCents: S.netOf(last) } : null }).catch(() => undefined);
  }, [sale, t, dlg, behindPay, session.restaurantName]);

  // O campo de leitura recupera o foco ao fechar qualquer diálogo ou ao perder o foco para o nada.
  const focusField = useCallback(() => {
    const lock = document.querySelector<HTMLButtonElement>("[data-lock] button");
    if (lock) return lock.focus();
    (view === "products" ? search : input).current?.focus();
  }, [view]);
  useEffect(() => { if (dlg === null) focusField(); }, [dlg, focusField]);
  // O bloqueio do caixa saiu (caixa aberto): o foco volta à leitura, não fica no botão que sumiu.
  // Idem quando a abertura/fechamento a autorizar some (aprovada aqui ou no StarChef): a próxima leitura não se perde.
  useEffect(() => { if (!locked && dlg === null) focusField(); }, [locked, approvalLock]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const refocus = () => setTimeout(() => {
      if (!document.querySelector("[data-dialog]") && !selecting() && (document.activeElement === document.body || document.activeElement === null)) focusField();
    }, 0);
    window.addEventListener("focusin", refocus);
    window.addEventListener("click", refocus);
    return () => { window.removeEventListener("focusin", refocus); window.removeEventListener("click", refocus); };
  }, [focusField]);
  useEffect(() => { lastRow.current?.scrollIntoView({ block: "nearest" }); }, [sale.lastItemId, view, isPage]);

  const activeItems = sale.items.filter((i) => !i.cancelled);
  const target = activeItems.find((i) => i.id === pdv.selected) ?? activeItems[activeItems.length - 1];
  const needItem = (open: Dlg) => { if (!target) pdv.say("warning", "Não há item na venda."); else setDlg(open); };
  // Quem não é gerente aplica desconto com a senha do restaurante (uma vez por venda).
  const discount = () => needItem(session.canDiscount || sale.approval ? "discount" : "approveDiscount");
  const pay = () => {
    if (t.count === 0) return pdv.say("warning", "Venda sem itens.");
    if (!pdv.cash) { pdv.say("warning", "Abra o caixa para finalizar a venda."); return setDlg("openCash"); }
    setDlg("pay");
  };

  const move = (delta: number) => {
    if (activeItems.length === 0) return;
    const i = Math.max(0, activeItems.findIndex((x) => x.id === target?.id));
    pdv.setSelected(activeItems[Math.min(activeItems.length - 1, Math.max(0, i + delta))]!.id);
  };

  /** Pede só o motivo: tirar item da venda aberta não precisa de senha. */
  const cancelItem = (item: S.SaleItem | undefined = target) => { if (!item) return pdv.say("warning", "Não há item na venda."); pdv.setSelected(item.id); setDlg("cancelItem"); };
  const cancelSale = () => (sale.table ? pdv.say("warning", `É a conta da mesa ${sale.table.number}: use Voltar à mesa, ou cancele os itens.`) : sale.items.length > 0 ? setDlg("cancelSale") : pdv.say("warning", "Não há venda para cancelar."));
  const toPay = () => { if (pdv.cash) setDlg("pay"); else { pdv.say("warning", "Abra o caixa para finalizar a venda."); setDlg("openCash"); } };
  /** Ir para pagamento na mesa: a conta dela vira a venda atual (que precisa estar vazia) e abre o pagamento. */
  const payTable = async (tableId: string): Promise<string | null> => {
    if (sale.table?.id === tableId) { toPay(); return null; }
    if (sale.items.length > 0) return "Termine ou guarde (Ctrl + G) a venda atual antes de cobrar a mesa.";
    const r = await window.starchef.tables.take(tableId).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) return r.error;
    if (!pdv.adopt(withFee(r.data))) { void window.starchef.tables.giveBack(r.data); return "Termine a venda atual antes de cobrar a mesa."; }
    toPay();
    return null;
  };
  const show = (v: "sale" | "products") => { ret.current = null; setLookup(""); setDlg(null); setView(v); setEditing(null); };
  const screen: Screen = dlg === "pay" ? "payment" : dlg === "orders" || (editing && !isPage) ? "orders" : dlg === "commands" || dlg === "tables" ? "commands" : dlg === "service" || dlg === "customers" ? "customers" : dlg === "cash" ? "cash" : isPage ? "settings" : view === "products" ? "products" : "order";
  /** A grade de produtos está na tela e o teclado é dela: setas, Espaço e Ctrl / Shift soltos (categoria). */
  const gridOn = restaurant && view === "sale" && dlg === null && !editing;
  const helpScreen = useRef<Screen>("order");
  if (dlg !== "help") helpScreen.current = screen;
  const go = (d: Dlg) => { ret.current = null; setDlg(d); };
  const step = (delta: number) => {
    if (!target) return;
    if (target.command || target.unit === "KG") return pdv.say("warning", target.command ? "Item de comanda: altere na própria comanda." : `Item por peso: use ${keyOf("quantity")}.`);
    const q = target.qtyMilli + delta * 1000;
    if (q <= 0) setDlg("cancelItem"); else pdv.apply((s) => S.setQuantity(s, target.id, q));
  };
  /** Itens novos (ou cancelados depois de enviados) que ainda não foram às impressoras dos setores. */
  const toSectors = useMemo(() => { const k = S.kitchenPending(sale); return k.add.length + k.remove.length; }, [sale]);
  const [sending, setSending] = useState(false);
  const sendSectors = async () => {
    if (sending) return;
    if (toSectors === 0) return pdv.say("info", "Nada novo para enviar aos setores.");
    setSending(true);
    const r = await window.starchef.kitchen.sendSale(sale).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setSending(false);
    if (!r.ok) return pdv.say("danger", r.error);
    if (r.data.queued === 0) return pdv.say("warning", "Nenhuma impressora no setor destes produtos (cadastro do StarChef › Impressoras).");
    // O pedido fica em rascunho no F2 (só neste terminal: nada vai ao StarChef nem à SEFAZ) e o caixa fica livre.
    // Retomar pelo F2 para lançar mais ou cobrar; o que entrar depois vai aos setores no próximo envio ou ao concluir.
    // Só o que foi mesmo: um item lido enquanto enviava não conta como impresso.
    const { kitchen } = S.markKitchen(sale);
    pdv.apply((s) => (s.id === sale.id ? { ...s, kitchen } : s));
    // A conta da mesa não vira rascunho: continua aqui, no pagamento.
    if (sale.table) return pdv.say("success", `Enviado para os setores: ${r.data.queued} cupom(ns).`);
    pdv.park(`Enviado para os setores: ${r.data.queued} cupom(ns). Pedido em rascunho no F2 (Pedidos).`, sale.id);
  };
  /** Sincronizar terminal (Ctrl + R e F8 › Sincronizar terminal): envia a fila e baixa tudo o que o PDV usa. */
  const [syncing, setSyncing] = useState(false);
  const refresh = async () => {
    press("refresh");
    if (syncing) return;
    setSyncing(true);
    pdv.say("info", "Sincronizando o terminal com o StarChef…");
    const r = await window.starchef.catalog.syncAll().catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setSyncing(false);
    void pdv.refresh();
    const m = r.ok ? syncMessage(r.data) : { tone: "warning" as const, text: r.error };
    pdv.say(m.tone, m.text);
  };

  useShortcuts(() => {
    const el = document.activeElement;
    // O campo de leitura da venda está sempre focado: vazio, as teclas são do PDV.
    return { screen, hasOrder: t.count > 0, hasTextFocus: isTextField(el) && !(el === input.current && input.current?.value === ""), grid: gridOn };
  }, session.scaleOnly ? {} : {
    "go-sale": () => show("sale"),
    "go-orders": () => go("orders"),
    "go-tables": () => go("tables"),
    "go-commands": () => go("commands"),
    // No pagamento F5 escolhe o cliente da venda (diálogo); fora dele, a página de clientes.
    "go-customers": () => { if (dlg === "pay") { ret.current = "pay"; setDlg("service"); } else go("customers"); },
    "sale-customer": () => { if (dlg === "pay") ret.current = "pay"; setDlg("service"); },
    "go-cash": () => go("cash"),
    "go-products": () => show("products"),
    "go-settings": () => go("more"),
    notifications: () => go(dlg === "sync" ? null : "sync"),
    "cash-center": () => go("cash"),
    help: () => { ret.current = isPage ? dlg : null; setDlg("help"); },
    back: () => { if (dlg !== null) return false; if (editing) setEditing(null); else if (view === "products" && lookup) setLookup(""); else if (view === "products") show("sale"); else if (code || hits.length) { setCode(""); setHits([]); } else pdv.undo("sale"); return true; },
    "focus-search": () => (screen === "order" ? (input.current?.focus(), true) : toggleSearch()),
    "find-product": () => (screen === "order" ? setDlg("search") : void toggleSearch()),
    refresh: () => void refresh(),
    payment: () => {
      if (performance.now() - lastRead.current > 400) pay(); // leitor que manda dois Enter não abre o pagamento
    },
    "send-to-kitchen": () => { if (!press("send-to-kitchen")) pdv.say("info", "Nada novo para enviar aos setores."); },
    "print-receipt": () => { if (!press("print-receipt")) void window.starchef.printer.reprint().then((r) => pdv.say(r.ok ? "success" : "danger", r.ok ? "Reimpressão enviada." : r.error)); },
    "new-sale": () => { show("sale"); if (sale.items.length > 0) cancelSale(); },
    "pick-command": () => go("commands"),
    "read-clipboard": () => void window.starchef.barcode.readClipboard().then((r) => { if (r.ok && r.data) read(r.data); else pdv.say("warning", r.ok ? "O texto copiado não parece um código." : r.error); }, () => undefined),
    // No pagamento, como o botão: só antes de lançar recebimentos (o diálogo volta para o pagamento ao fechar).
    discount: () => (dlg === "pay" && sale.payments.length > 0 ? pdv.say("warning", "Retire os pagamentos lançados para dar desconto.") : discount()),
    surcharge: () => needItem("surcharge"),
    quantity: () => needItem("qty"),
    "item-options": () => editOptions(),
    document: () => { ret.current = dlg === "pay" ? "pay" : null; setDlg("document"); },
    park: () => pdv.park(),
    recover: () => setDlg("recover"),
    "move-selection-up": () => move(-1),
    "move-selection-down": () => move(1),
    "increase-quantity": () => step(1),
    "decrease-quantity": () => step(-1),
    "remove-item": () => cancelItem(),
    "category-next": () => setCategory((c) => ({ n: c.n + 1, delta: 1 })),
    "category-previous": () => setCategory((c) => ({ n: c.n + 1, delta: -1 })),
  });

  const reading = useRef<Promise<unknown>>(Promise.resolve());
  const weighOpen = useRef(false);
  useEffect(() => { weighOpen.current = dlg !== null; }, [dlg]);
  const read = (text: string, channel: "keyboard" | "clipboard" | "serial" = "keyboard") => {
    if (!pdv.ready) return;
    if (text.trim()) { lastRead.current = performance.now(); setLastCode(text.trim().slice(0, 64)); }
    if (view === "products" && dlg === null) return setLookup(text.trim()); // consulta: nunca entra na venda
    if (editing && dlg === null) return pdv.say("warning", "Feche o pedido aberto (Esc) para voltar a vender.");
    // Uma leitura por vez e na ordem: se a anterior abriu a pesagem, esta é avisada, nunca adicionada por trás.
    reading.current = reading.current.then(async () => {
      if (document.querySelector("[data-dialog]") || weighOpen.current) return pdv.say("warning", `Leitura ${text} ignorada: conclua a operação aberta e leia de novo.`);
      const result = await pdv.submitCode(text, channel);
      if (result.needsWeight || result.needsOptions) weighOpen.current = true;
      if (result.needsWeight) setDlg({ weight: result.needsWeight });
      if (result.needsOptions) setDlg({ options: result.needsOptions.product, qtyMilli: result.needsOptions.qtyMilli });
    }).catch(() => undefined);
  };
  const submitCode = () => {
    const text = input.current?.value ?? code; // valor do campo, não do estado: leitor rápido não perde dígito
    setCode("");
    setHits([]);
    read(text);
  };
  // Nome (tem letra) ou código curto digitado: busca no catálogo local e mostra a lista abaixo do campo. Código de barras do leitor: não abre.
  const term = /^(?:\d+(?:[.,]\d{1,3})?\*)?(.*)$/.exec(code)?.[1]?.trim() ?? "";
  /** Setas usadas na lista: o Enter de um código passa a escolher o destacado (sem elas, o Enter lê o código exato, como o leitor). */
  const moved = useRef(false);
  /** A busca a que a lista pertence: nome digitado rápido + Enter não pode lançar um produto da lista anterior. */
  const hitsFor = useRef<string | null>(null);
  useEffect(() => {
    moved.current = false;
    hitsFor.current = null;
    // Layout restaurante: o campo filtra a grade; a lista abaixo do campo é do layout mercado.
    if (restaurant || !((HAS_LETTER.test(term) && term.length >= 2) || SHORT_CODE.test(term))) { setHits([]); return; }
    let alive = true;
    const t = setTimeout(() => void window.starchef.catalog.search(term).then((r) => { if (alive) { hitsFor.current = term; setHits(r.ok ? r.data.filter((p) => p.unitCents >= 0).slice(0, 8) : []); setHit(0); } }, () => undefined), 120);
    return () => { alive = false; clearTimeout(t); };
  }, [term, restaurant]);
  /** Enter com a lista aberta: o código exato, se houver; senão o destacado. A quantidade de "2*nome" vale. */
  const pickHit = (p?: Product) => {
    const exact = hits.find((x) => [x.code, x.ean].some((c) => c && c.toLowerCase() === term.toLowerCase()));
    const chosen = p ?? (moved.current ? hits[hit] : exact) ?? exact ?? hits[hit]; // andou com as setas: vale o destacado
    if (!chosen) return false;
    launchHit(chosen, code);
    return true;
  };
  const launchHit = (chosen: Product, typed: string) => {
    const m = /^(\d+(?:[.,]\d{1,3})?)\*/.exec(typed);
    setCode("");
    setHits([]);
    const qty = m ? parseQty(m[1]!) : null;
    if (qty && chosen.unit === "UN" && !chosen.requiresVariation) pdv.add(chosen, qty); else pick(chosen);
    input.current?.focus();
  };
  /** Enter num nome antes de a lista dele chegar: busca agora. Código exato segue como leitura; senão, o primeiro achado. */
  const enterName = () => {
    const typed = input.current?.value ?? code, name = term;
    setCode("");
    setHits([]);
    void window.starchef.catalog.search(name).then((r) => {
      const found = r.ok ? r.data.filter((p) => p.unitCents >= 0) : [];
      // Letras e números sem espaço é cara de código lido ("PROD1"): sem um igual, não vira o primeiro parecido ("PROD10").
      const codeLike = /\d/.test(name) && !/\s/.test(name);
      if (!found[0] || codeLike || found.some((x) => [x.code, x.ean].some((c) => c && c.toLowerCase() === name.toLowerCase()))) return read(typed);
      if (document.querySelector("[data-dialog]") || weighOpen.current) return pdv.say("warning", `Busca por ${name} ignorada: conclua a operação aberta e busque de novo.`);
      launchHit(found[0], typed);
    }, () => read(typed));
  };
  useScannerCapture(input, {
    onCode: read,
    onSubmitInput: submitCode,
    onBlocked: (c) => pdv.say("warning", hasCash.current ? `Leitura ${c} ignorada: conclua a operação aberta e leia de novo.` : `Leitura ${c} ignorada: abra o caixa para vender.`),
  });
  const onClipboard = useRef(read);
  onClipboard.current = read;
  useEffect(() => window.starchef.barcode.onClipboard((c) => {
    if (!document.querySelector("[data-dialog]")) onClipboard.current(c, "clipboard");
  }), []);
  const dlgNow = useRef(dlg);
  dlgNow.current = dlg;
  // Na Balança Rápida o cartão lido é da comanda: quem recebe é ela, não a venda.
  useEffect(() => window.starchef.barcode.onSerial((c) => { if (dlgNow.current !== "quickScale") onClipboard.current(c, "serial"); }), []);
  const say = pdv.say;
  useEffect(() => window.starchef.barcode.onBlocked((c) => say("warning", `Leitura ${c} ignorada: conclua a operação aberta e leia de novo.`)), [say]);
  // Só a tela de venda, sem diálogo, recebe leitura pelo clipboard.
  useEffect(() => { void window.starchef.barcode.setContext(pdv.ready && (dlg === null || dlg === "quickScale")); }, [pdv.ready, dlg]);

  const weighing = typeof dlg === "object" && dlg && "weight" in dlg ? dlg.weight : null;
  const choosing = typeof dlg === "object" && dlg && "options" in dlg && !("weight" in dlg) && !("manual" in dlg) ? dlg : null;
  const chosen = typeof dlg === "object" && dlg && ("weight" in dlg || "manual" in dlg) ? dlg.options ?? null : null;
  const manual = typeof dlg === "object" && dlg && "manual" in dlg ? dlg.manual : null;
  const openManual = useCallback((p: Product) => setDlg({ manual: p, ...(chosen ? { options: chosen } : {}) }), [chosen]);
  const addItem = pdv.add;
  const onWeight = useCallback((p: Product, grams: number) => addItem(p, grams, 0, chosen), [addItem, chosen]);
  const weighProduct = useMemo(() => (weighing && chosen ? { ...weighing, ...S.configure(weighing, chosen) } : weighing), [weighing, chosen]);
  const editOptions = (item = target) => {
    if (!item) return pdv.say("warning", "Não há item na venda.");
    void pdv.productOf(item).then((p) => { if (p) setDlg({ options: p, itemId: item.id, current: item.options }); });
  };
  const onOptions = (o: S.ItemOptions) => {
    if (!choosing) return;
    const p = choosing.options;
    if (choosing.itemId) {
      const id = choosing.itemId;
      pdv.apply((s) => S.setOptions(s, id, { options: o, ...S.configure(p, o) }), "Item atualizado.");
      return close();
    }
    if (p.unit === "KG") return setDlg({ weight: p, options: o });
    pdv.add(p, choosing.qtyMilli, 0, o);
    close();
  };

  const pick = (p: Product) => { if (p.requiresVariation) setDlg({ options: p }); else if (p.unit === "KG") setDlg({ weight: p }); else pdv.add(p); };
  /** Enter com um nome no campo (layout restaurante): lança o destacado da grade, ou o primeiro achado. "2*nome" vale. */
  const pickGrid = () => {
    const p = grid.current?.current(true);
    if (!p) return false;
    const m = /^(\d+(?:[.,]\d{1,3})?)\*/.exec(code);
    setCode("");
    const qty = m ? parseQty(m[1]!) : null;
    if (qty && p.unit === "UN" && !p.requiresVariation) pdv.add(p, qty); else pick(p);
    return true;
  };
  // Setas andam pela grade e o Espaço lança o destacado (Shift + ↑ ↓ continua escolhendo o item da venda). Antes do
  // roteador de atalhos: sem isso as setas iriam para os itens, como no layout mercado.
  useGridKeys({ on: gridOn && !locked && !approvalLock, grid, input, pick, say: (m) => pdv.say("info", m) });
  const active: RailAction | null = dlg === "exit" ? "exit" : dlg === "service" || dlg === "customers" ? "service" : IN_MORE.has(dlg) ? "more" : dlg === "pay" || behindPay ? "sale" : isPage ? (dlg as RailAction) : editing ? "orders" : view;
  const onRail = (a: RailAction) => ((ret.current = null), a === "sale" || a === "products" ? show(a) : setDlg(a === "service" ? "customers" : a));

  const NUM_ERR = "Valor inválido.";
  // Desconto e acréscimo do item: o campo abre com o valor aplicado; 0 (ou vazio) tira.
  const setDiscount = (c: number) => {
    if (!target) return NUM_ERR;
    if (c === target.discountCents) return null;
    return pdv.apply((s) => S.setDiscount(s, target.id, c), c ? (target.discountCents ? "Desconto alterado." : "Desconto aplicado.") : "Desconto removido.", discountUndo(target.id));
  };
  const setSurcharge = (c: number) => {
    if (!target) return NUM_ERR;
    if (c === target.surchargeCents) return null;
    return pdv.apply((s) => S.setSurcharge(s, target.id, c), c ? (target.surchargeCents ? "Acréscimo alterado." : "Acréscimo aplicado.") : "Acréscimo removido.");
  };

  // Funções de identidade fixa para os painéis memorizados (tabela, itens, resumo, grade): sem isso cada tecla do campo de
  // leitura redesenhava a venda inteira (medido: ~3 ms por tecla com 40 itens neste PC; num PC de caixa, 4 a 6 vezes mais).
  const onPick = useStable(pick);
  const onSelectItem = useStable((i: S.SaleItem) => pdv.setSelected(i.id));
  const onQtyItem = useStable((i: S.SaleItem, q: number) => pdv.apply((s) => S.setQuantity(s, i.id, q)));
  const onDiscountItem = useStable((i: S.SaleItem) => { pdv.setSelected(i.id); discount(); });
  const onOptionsItem = useStable((i: S.SaleItem) => editOptions(i));
  const onCancelItem = useStable((i: S.SaleItem) => cancelItem(i));
  const panel = {
    tableBack: useStable(() => void pdv.backToTable()), customer: useStable(() => setDlg("service")), document: useStable(() => setDlg("document")),
    cancel: useStable(() => cancelSale()), sectors: useStable(() => void sendSectors()), discount: useStable(() => discount()),
    qty: useStable(() => needItem("qty")), surcharge: useStable(() => needItem("surcharge")), recover: useStable(() => setDlg("recover")),
    park: useStable(() => pdv.park()), pay: useStable(() => pay()),
  };
  const targetId = target?.id;
  const itemsPanel = useMemo(() => restaurant ? <ItemsPanel sale={sale} selectedId={targetId} onSelect={onSelectItem} onQty={onQtyItem} onDiscount={onDiscountItem} onOptions={onOptionsItem} onCancel={onCancelItem} /> : undefined,
    [restaurant, sale, targetId, onSelectItem, onQtyItem, onDiscountItem, onOptionsItem, onCancelItem]);

  return (
    <div className="flex h-full flex-col bg-ground">
      {/* Cabeçalho compacto */}
      {!station && <header className="app-drag flex h-11 shrink-0 items-center gap-2 overflow-hidden xl:gap-3 border-b border-nav-line bg-nav px-3.5 text-[12.5px] text-nav-text">
        <img src={logo} alt="StarChef" className="size-5 shrink-0 rounded-md" draggable={false} />
        <strong className="max-w-[90px] min-w-0 truncate text-nav-strong xl:max-w-[200px]" title={session.restaurantName}>{session.restaurantName}</strong>
        {pdv.cash ? <span className="text-[12px] font-bold whitespace-nowrap text-success-text">{`${pdv.cash.station || "Caixa"} · aberto`}</span> : (
          <button type="button" title="Abrir o caixa (F6)" onClick={() => setDlg("cash")} className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] font-bold whitespace-nowrap text-warning-text hover:bg-warning-subtle"><i className="pi pi-lock" /> Caixa fechado</button>
        )}
        <span className="hidden h-[18px] w-px shrink-0 bg-nav-line xl:block" />
        <span className="hidden min-w-0 items-center gap-1.5 whitespace-nowrap xl:inline-flex"><i className="pi pi-user text-[11px] text-nav-muted" /> <span className="max-w-[140px] truncate">{session.name}</span></span>
        <span className="num hidden items-center gap-1.5 whitespace-nowrap 2xl:inline-flex" title="Terminal" data-terminal><i className="pi pi-desktop text-[11px] text-nav-muted" /> T-{session.terminal}</span>
        <div className="ml-auto flex shrink-0 items-center gap-1 xl:gap-1.5">
          <span title={session.mode === "online" ? (session.live ? "Canal ao vivo conectado: cadastros, comandas e mesas chegam sozinhos" : "Canal ao vivo desligado: só o Sincronizar (Ctrl + R) atualiza cadastros, comandas e mesas") : undefined}
            data-live={session.live ? "on" : "off"} className={cx("inline-flex items-center gap-1.5 px-1.5 font-semibold whitespace-nowrap", session.mode === "online" ? "text-success-text" : session.mode === "offline" ? "text-warning-text" : "text-danger-text")}>
            <i className={session.mode === "online" ? "pi pi-wifi" : "pi pi-exclamation-triangle"} /> {session.mode === "online" ? (session.live ? "Online · ao vivo" : "Online") : session.mode === "offline" ? "Offline" : "Sessão vencida: entre de novo"}
          </span>
          <button type="button" title="Nota fiscal" onClick={() => setDlg("fiscal")}>
            <Tag tone={!fiscal ? "neutral" : fiscal.pending ? "warning" : fiscal.ready ? "success" : "neutral"}>Fiscal: {!fiscal ? "—" : fiscal.pending ? `${fiscal.pending} pendente${fiscal.pending > 1 ? "s" : ""}` : fiscal.ready ? "ok" : fiscal.enabled ? "com problema" : "desligado"}</Tag>
          </button>
          {fiscal?.enabled && <span className={fiscal.sefaz === "offline" ? "" : "hidden xl:inline"}><Tag tone={fiscal.sefaz === "online" ? "success" : fiscal.sefaz === "offline" ? "danger" : "neutral"}>SEFAZ: {fiscal.sefaz === "online" ? "ok" : fiscal.sefaz === "offline" ? "fora" : "—"}</Tag></span>}
          {dueHours !== null && <button type="button" onClick={() => setDlg("fiscal")}><Tag tone={dueHours < 6 ? "danger" : "warning"}>{dueHours < 0 ? "Contingência VENCIDA" : `Contingência: ${dueHours} h`}</Tag></button>}
          <span className={link.state === "disconnected" ? "hidden xl:inline" : ""}><Tag tone={link.state === "connected" ? "success" : link.state === "disconnected" ? "neutral" : "warning"}><span title={link.message}>Balança: {link.state === "connected" ? "ok" : link.state === "disconnected" ? "—" : "erro"}</span></Tag></span>
          {pdv.parked.length > 0 && <Tag tone="brand">Guardadas: {pdv.parked.length}</Tag>}
          <button type="button" title="Envio ao StarChef (F9)" onClick={() => setDlg("sync")}>
            <Tag tone={pdv.pending.blocked ? "danger" : pdv.pending.pending ? "warning" : "neutral"}>{pdv.pending.blocked ? `Envio: ${pdv.pending.blocked} recusada${pdv.pending.blocked > 1 ? "s" : ""}` : `A enviar: ${pdv.pending.pending}`}</Tag>
          </button>
          <span className="mx-1 hidden h-[18px] w-px bg-nav-line xl:block" />
          <Clock />
          <button type="button" title={theme === "dark" ? "Tema claro" : "Tema escuro"} onClick={onToggleTheme}
            className="grid size-[30px] place-items-center rounded-md text-nav-muted hover:bg-nav-hover hover:text-nav-strong">
            <i className={theme === "dark" ? "pi pi-sun" : "pi pi-moon"} />
          </button>
          <button type="button" title="Tela cheia (F11)" onClick={() => void window.starchef.app.toggleFullscreen()}
            className="hidden size-[30px] place-items-center rounded-md text-nav-muted hover:bg-nav-hover hover:text-nav-strong xl:grid">
            <i className="pi pi-window-maximize" />
          </button>
        </div>
      </header>}

      <div className="flex min-h-0 flex-1">
        {!station && <Rail active={active} onSelect={onRail} />}
        <div className="relative flex min-h-0 min-w-0 flex-1">
        {locked && <CashLock onOpen={() => go("openCash")} onMore={() => go("more")} />}
        {approvalLock && <OpeningLock opening={pdv.openings[0]!} hasPassword={session.cashPassword} managerOnly={!session.cashPassword && !session.canDiscount} onDone={() => { pdv.say("success", "Autorizado: o envio continua."); void pdv.refresh(); }} onMore={() => go("more")} onSync={() => go("sync")} />}
        {/* Identificação + itens */}
        <main className={cx("min-w-0 flex-1 flex-col gap-2 p-2.5", isPage || behindPay || editing || view !== "sale" ? "hidden" : "flex")}>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <i className="pi pi-barcode absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
              <input ref={input} value={code} autoFocus autoComplete="off" spellCheck={false} aria-label="Código de barras, código ou quantidade*código"
                placeholder={restaurant ? "Buscar produto pelo nome ou código — ou leia o código de barras" : "Código de barras, código ou nome do produto  (2*código = quantidade)"} role="combobox" aria-expanded={hits.length > 0} aria-controls="product-hits"
                onChange={(e) => setCode(e.target.value)}
                onBlur={() => setTimeout(() => { if (document.activeElement !== input.current) { hitsFor.current = null; setHits([]); } }, 150)}
                onKeyDown={(e) => {
                  if (hits.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); moved.current = true; setHit((i) => Math.max(0, Math.min(hits.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))); return; }
                  if (e.key === "Enter" && e.currentTarget.value.trim()) { e.preventDefault(); if (HAS_LETTER.test(term) && term.length >= 2 && (restaurant ? grid.current?.stale() : hitsFor.current !== term)) return enterName(); if (restaurant ? !(HAS_LETTER.test(term) && pickGrid()) : !(hits.length && (HAS_LETTER.test(term) || moved.current) && pickHit())) submitCode(); }
                }}
                className="input h-12 pl-10 text-[16px] font-semibold" />
              {hits.length > 0 && (
                <ul id="product-hits" role="listbox" aria-label="Produtos encontrados" className="absolute inset-x-0 top-[calc(100%+4px)] z-30 max-h-[340px] overflow-y-auto rounded-xl border border-line bg-card p-1 shadow-panel">
                  {hits.map((p, i) => (
                    <li key={p.id} role="option" aria-selected={i === hit} data-hit={p.code} onMouseEnter={() => setHit(i)} onMouseDown={(e) => { e.preventDefault(); pickHit(p); }}
                      className={cx("flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-[13.5px]", i === hit ? "bg-secondary-subtle" : "hover:bg-hover")}>
                      <span className="w-16 shrink-0 font-mono text-[12px] text-muted">{p.code}</span>
                      <span className={cx("min-w-0 flex-1 truncate font-semibold", i === hit ? "text-secondary-text" : "text-strong")}>{p.description}</span>
                      {p.unit === "KG" && <Tag>kg</Tag>}
                      <span className="num font-bold whitespace-nowrap text-strong">{brl(p.unitCents)}</span>
                      {i === hit && <Kbd>Enter</Kbd>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {restaurant && <Button variant="secondary" size="lg" icon="pi pi-th-large" data-action="grid-columns" tabIndex={-1} onMouseDown={(e) => e.preventDefault() /* o foco fica no campo de leitura: Enter do leitor nunca abre esta janela */} onClick={() => setColumnsOpen(true)}
              title="Quantas colunas de produtos (salvo neste computador). Sincronizar: Ctrl + R ou F8">Colunas <span className="num text-muted">{columns ?? "auto"}</span></Button>}
          </div>

          {restaurant ? <ProductGrid ref={grid} text={term} step={category} stamp={session.catalog.at} onPick={onPick} columns={columns} /> : (
            <SaleTable items={sale.items} lastItemId={sale.lastItemId} targetId={target?.id} lastRow={lastRow}
              onSelect={onSelectItem} onQty={onQtyItem} onDiscount={onDiscountItem} onOptions={onOptionsItem} onCancel={onCancelItem} />
          )}
        </main>

        {view === "products" && !isPage && <ProductsPanel input={search} stamp={session.catalog.at} text={lookup} setText={setLookup} step={category} onClose={() => show("sale")} canEdit={session.canEditProducts} online={session.mode === "online"} say={pdv.say} />}
        <CommandsDialog open={dlg === "commands" || dlg === "tables"} start={dlg === "tables" ? "tables" : "commands"} taken={taken} stamp={session.catalog.at} onClose={close}
          onPay={toPay} onTablePay={payTable} onCharge={(c, items) => {
          if (sale.table) return `A conta da mesa ${sale.table.number} está na venda: cobre ou volte à mesa antes de incluir a comanda.`;
          // tudo ou nada: metade da comanda na venda por engano seria pior que nenhuma
          return pdv.apply((s) => withFee(items.reduce((acc, i) => S.addItem(acc, { productId: i.productId, code: `C${c.number}`, description: i.description.slice(0, 180), unit: i.unit, unitCents: i.unitCents, qtyMilli: i.qtyMilli,
            command: { id: c.id, itemId: i.id, label: c.number.slice(0, 40) } }, crypto.randomUUID()), s)), `Comanda ${c.number} incluída na venda.`);
        }} />
        {editing && !isPage && <OrderEditor order={editing.order} sale={editing.sale} error={editError} onClose={() => setEditing(null)}
          onReceipt={() => editing.sale && void window.starchef.printer.receipt(editing.sale.id).then((r) => { setEditError(r.ok ? null : r.error); if (r.ok) pdv.say("success", "Recibo enviado à impressora."); })}
          onNote={async () => { if (!editing.sale) return; const r = await printNote(editing.sale); setEditError(r.ok ? null : r.error); if (r.ok) { pdv.say("success", r.data); void pdv.refresh(); } }}
          onCancel={() => editing.sale && setCancelling(editing.sale)} />}
        <CancelOrderDialog sale={cancelling} needPassword={!session.cancelFree} noPassword={!session.cashPassword} onClose={() => setCancelling(null)} onDone={(m) => { pdv.say("success", m); setEditing(null); void pdv.refresh(); }} />
        <ServiceDialog open={dlg === "service"} service={sale.service ?? null} onClose={close} onPick={(x) => pdv.apply((s) => S.setService(s, x), x ? "Cliente definido." : "Cliente retirado.")} />
        {dlg === "orders" && <Suspense fallback={null}><OrdersDialog open needPassword={!session.cancelFree} noPassword={!session.cashPassword} drafts={pdv.parked} onDraft={(id) => { if (sale.items.length > 0) return pdv.say("warning", "Guarde (Ctrl + G) ou finalize a venda atual antes de abrir o rascunho."); pdv.recover(id); show("sale"); }} onClose={close} onDone={(m) => { pdv.say("success", m); void pdv.refresh(); }}
          onEdit={(order, s) => { ret.current = null; setDlg(null); setView("sale"); setEditError(null); setEditing({ order, sale: s }); }} /></Suspense>}
        {dlg === "kitchen" && <Suspense fallback={null}><KitchenDialog open onClose={close} /></Suspense>}
        {dlg === "report" && <Suspense fallback={null}><ReportDialog open onClose={close} /></Suspense>}
        {station && <Suspense fallback={null}><QuickScalePage open onClose={session.scaleOnly ? () => setAskExit(true) : close} say={pdv.say} scaleOnly={session.scaleOnly} status={(
          <div className="ml-auto flex min-w-0 items-center gap-2.5 text-[12.5px]">
            <span role="status" className={cx("min-w-0 max-w-[420px] truncate font-semibold", FEEDBACK_TONE[pdv.feedback.tone])} title={pdv.feedback.text}>{pdv.feedback.text}</span>
            <span className={cx("inline-flex items-center gap-1.5 font-semibold whitespace-nowrap", session.mode === "online" ? "text-success-text" : session.mode === "offline" ? "text-warning-text" : "text-danger-text")}>
              <i className={session.mode === "online" ? "pi pi-wifi" : "pi pi-exclamation-triangle"} /> {session.mode === "online" ? "Online" : session.mode === "offline" ? "Offline" : "Sessão vencida"}
            </span>
            <Tag tone={link.state === "connected" ? "success" : link.state === "disconnected" ? "neutral" : "warning"}><span title={link.message}>Balança: {link.state === "connected" ? "ok" : link.state === "disconnected" ? "—" : "erro"}</span></Tag>
            <span className="hidden items-center gap-1.5 whitespace-nowrap text-muted xl:inline-flex"><i className="pi pi-user text-[11px]" />{session.name}</span>
            <span className="font-semibold text-strong"><Clock /></span>
            <button type="button" title="Tela cheia (F11)" aria-label="Tela cheia" onClick={() => void window.starchef.app.toggleFullscreen()}
              className="grid size-9 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-window-maximize" /></button>
            {session.scaleOnly && <Button variant="secondary" size="sm" icon="pi pi-sign-out" onClick={() => setAskExit(true)}>Sair</Button>}
          </div>
        )} /></Suspense>}
        {dlg === "sync" && <Suspense fallback={null}><SyncDialog open operatorId={session.userId} onClose={close} /></Suspense>}
        {dlg === "fiscal" && <Suspense fallback={null}><FiscalDialog open onClose={close} onSaved={(m) => pdv.say("success", m)} /></Suspense>}
        {dlg === "hardware" && <Suspense fallback={null}><HardwareDialog open link={link} canManage={session.canManageDevices === true} onClose={close}
          onSaved={(s) => { pdv.setBarcode(s.barcode); pdv.say("success", "Equipamentos salvos."); }} /></Suspense>}
        {dlg === "cash" && <CashPage cash={pdv.cash} operator={session.name} isAdmin={session.isAdmin} needPassword={session.cashPassword} managerOnly={!session.cashPassword && !session.canDiscount} saleInProgress={t.count > 0} onClose={close} onReport={() => go("report")}
          onDone={(message, ok) => { pdv.say(ok === false ? "warning" : "success", message); void pdv.refresh(); }} />}
        {dlg === "customers" && <Suspense fallback={null}><CustomersPage onClose={close} onUse={(c) => { pdv.apply((s) => S.setService(s, S.customerService("counter", c, c.addresses.find((a) => a.isDefault))), `Cliente ${c.name} na venda.`); show("sale"); }} /></Suspense>}
        <CashOpDialog op={dlg === "openCash" ? "open" : null} saleInProgress={t.count > 0} needPassword={session.cashPassword} isAdmin={session.isAdmin} managerOnly={!session.cashPassword && !session.canDiscount} onClose={close} onDone={(message) => { pdv.say("success", message); void pdv.refresh(); }} />
        {(dlg === "pay" || behindPay) && <Checkout sale={sale} operator={session.name} onClose={close} onUndo={() => pdv.undo("pay")}
          onAdd={(m, cents, ref, tefId, nonCash) => pdv.apply((s) => S.addPayment(s, m, cents, crypto.randomUUID(), ref, tefId, nonCash), undefined, paymentUndo)}
          onCoupon={(c, silent) => pdv.apply((s) => S.setCoupon(s, c), silent ? (c ? `Cupom ${c.code} conferido de novo: − ${brl(c.cents)}.` : "A venda mudou e o cupom saiu.") : c ? `Cupom ${c.code} aplicado: − ${brl(c.cents)}.` : "Cupom retirado.", silent ? undefined : couponUndo)}
          onRemove={(id) => pdv.apply((s) => S.removePayment(s, id))}
          onFee={(on) => pdv.apply((s) => (s.fee ? S.setFee(s, { ...s.fee, on }) : s), on ? "Taxa de serviço incluída." : "Taxa de serviço retirada.", feeUndo)}
          onCustomer={() => fromPay(() => setDlg("service"))} onDocument={() => fromPay(() => setDlg("document"))}
          onDiscount={() => (session.canDiscount ? fromPay(discount) : discount())}
          onFinish={() => { if (S.canFinalize(sale)) { closing.current = { total: t.total, change: t.change }; void pdv.finish().then((error) => {
            if (!error) return show("sale");
            closing.current = null;
            // liberação perdida (app reiniciado): o próximo desconto pede a senha de novo
            if (/senha do restaurante/.test(error)) pdv.apply((s) => { const { approval: _, ...rest } = s; return rest; });
          }); } }} />}
        <MoreDialog open={dlg === "more"} onClose={close} onPick={setDlg} onCatalog={() => void pdv.refresh()} />
        <UpdateDialog open={dlg === "update"} onClose={close} />
        {dlg === "lan" && <Suspense fallback={null}><LanDialog open onClose={close} /></Suspense>}
        {!isPage && !behindPay && !editing && view === "sale" && <SummaryPanel sale={sale} totals={t} parked={pdv.parked.length} items={itemsPanel}
          onTableBack={panel.tableBack} onCustomer={panel.customer} onDocument={panel.document} onCancel={panel.cancel}
          toSectors={toSectors} sending={sending} onSectors={panel.sectors}
          onDiscount={panel.discount} onQty={panel.qty} onSurcharge={panel.surcharge} onRecover={panel.recover} onPark={panel.park} onPay={panel.pay} />}
        </div>
      </div>

      {/* Rodapé operacional */}
      {!station && <footer className="flex h-8 shrink-0 items-center gap-4 border-t border-nav-line bg-nav px-3.5 text-[12px]">
        <span role="status" className={cx("truncate font-semibold", FEEDBACK_TONE[pdv.feedback.tone])}>{pdv.feedback.text}</span>
        <span className="ml-auto hidden gap-3 whitespace-nowrap text-nav-muted md:flex">
          {update && <button type="button" className="font-semibold text-brand-text underline" onClick={() => void window.starchef.update.install().then((r) => { if (!r.ok) pdv.say("warning", r.error); })}>Atualizar para {update}</button>}
          <span><Kbd>{keyOf("find-product")}</Kbd> buscar</span><span className="hidden lg:inline"><Kbd>+ / −</Kbd> quantidade</span><span><Kbd>{keyOf("payment", "order")}</Kbd> pagamento</span><span><Kbd>{keyOf("help")}</Kbd> ajuda</span>
          <span className={session.catalog.products ? "" : "text-warning-text"}>{session.catalog.at ? `${session.catalog.products} produtos · ${new Date(session.catalog.at).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}` : "Catálogo ainda não baixado"}</span>
        </span>
      </footer>}

      {/* Diálogos */}
      <HelpDialog open={dlg === "help"} screen={helpScreen.current} hasOrder={t.count > 0} lastCode={lastCode} onClose={close} />
      <SearchDialog open={dlg === "search"} onClose={close} onPick={(p) => void setTimeout(() => pick(p))} />
      <RecoverDialog open={dlg === "recover"} parked={pdv.parked} onPick={pdv.recover} onClose={close} />
      <ApprovalDialog open={dlg === "cancelSale"} title="Cancelar venda" purpose="cancel-sale" reason password={!session.canDiscount && session.cashPassword && !session.cancelFree} danger confirmLabel="Cancelar venda" onClose={close}
        message={<>Descartar os {t.count} {t.count === 1 ? "item" : "itens"} e os pagamentos desta venda ({brl(t.total)})?</>}
        onApproved={async (grant, reason) => {
          if (sale.payments.some((p) => p.tefId)) return "Remova antes o pagamento TEF (na tela de pagamento): ele precisa ser desfeito.";
          const r = await window.starchef.sales.discarded(sale.id, reason, grant).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
          if (!r.ok) return r.error;
          // Já tinha ido aos setores: a cozinha recebe o cancelamento (o que sai aqui não volta a ser impresso).
          if (Object.values(sale.kitchen ?? {}).some((q) => q > 0)) void window.starchef.kitchen.sendSale({ ...sale, items: sale.items.map((i) => ({ ...i, cancelled: true })) }).catch(() => undefined);
          pdv.discard();
          return null;
        }} />
      <ApprovalDialog open={dlg === "cancelItem"} title={`Cancelar item ${target?.seq ?? ""}`} purpose="cancel-item" detail={target?.description} reason password={false} danger confirmLabel="Cancelar item" onClose={close}
        message={target && <><strong className="text-strong">{target.description}</strong> — {formatQty(target.qtyMilli, target.unit)}{target.unit === "KG" ? " kg" : " ×"} {brl(S.netOf(target))}</>}
        onApproved={async (grant, reason) => {
          const item = target;
          if (!item) return "Não há item na venda.";
          const r = await window.starchef.sales.itemCancel(grant).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
          if (!r.ok) return r.error;
          return pdv.apply((s) => S.cancelItem(s, item.id, reason), `Item ${item.seq} cancelado: ${reason}.`);
        }} />
      <ApprovalDialog open={dlg === "approveDiscount"} title="Desconto" purpose="discount" detail={target?.description} password confirmLabel="Liberar desconto"
        message="Desconto precisa da senha do restaurante. Ela vale para os descontos desta venda."
        onClose={() => setDlg((d) => (d === "approveDiscount" ? ret.current : d))}
        onApproved={(grant) => { pdv.apply((s) => ({ ...s, approval: grant })); setDlg("discount"); return null; }} />
      <DanfeQuestionDialog blocked={dlg !== null} say={pdv.say} />
      <ColumnsDialog open={columnsOpen} value={columns} onClose={() => setColumnsOpen(false)}
        onPick={(n) => { setColumns(n); if (n) localStorage.setItem(COLUMNS_KEY, String(n)); else localStorage.removeItem(COLUMNS_KEY); setColumnsOpen(false); }} />
      <ConfirmDialog open={askExit} title="Sair da balança" message="Encerrar a sessão? A pesagem em andamento é descartada." confirmLabel="Sair" onConfirm={() => void window.starchef.session.logout()} onClose={() => setAskExit(false)} />
      <ConfirmDialog open={dlg === "exit"} title="Sair" message="Encerrar a sessão? A venda em andamento fica salva neste computador." confirmLabel="Sair" onConfirm={() => void window.starchef.session.logout()} onClose={close} />
      <PromptDialog open={dlg === "qty"} title={`Quantidade — item ${target?.seq ?? ""}`} label={target?.unit === "KG" ? "Peso (kg)" : "Quantidade"}
        initial={target ? String(target.qtyMilli / 1000).replace(".", ",") : ""} inputMode="decimal" onClose={close}
        onSubmit={(text) => { const q = parseQty(text); if (!q || !target) return NUM_ERR; return pdv.apply((s) => S.setQuantity(s, target.id, q), "Quantidade alterada."); }} />
      <PromptDialog open={dlg === "discount"} title={`Desconto — item ${target?.seq ?? ""}`} label="Desconto em R$"
        hint={target?.discountCents ? "Altere o valor, ou deixe 0 para tirar o desconto." : "Não pode passar do valor do item."}
        initial={moneyField(target?.discountCents)} inputMode="decimal" onClose={close}
        onRemove={target?.discountCents ? () => setDiscount(0) : undefined} removeLabel="Remover desconto"
        onSubmit={(text) => { const c = moneyOf(text); if (c === null || !target) return NUM_ERR; if (c > S.grossOf(target)) return "Maior que o valor do item."; return setDiscount(c); }} />
      <PromptDialog open={dlg === "surcharge"} title={`Acréscimo — item ${target?.seq ?? ""}`} label="Acréscimo em R$"
        hint={target?.surchargeCents ? "Altere o valor, ou deixe 0 para tirar o acréscimo." : undefined}
        initial={moneyField(target?.surchargeCents)} inputMode="decimal" onClose={close}
        onRemove={target?.surchargeCents ? () => setSurcharge(0) : undefined} removeLabel="Remover acréscimo"
        onSubmit={(text) => { const c = moneyOf(text); if (c === null || !target) return NUM_ERR; return setSurcharge(c); }} />
      <PromptDialog open={dlg === "document"} title="CPF/CNPJ na nota" label="CPF ou CNPJ" hint="Deixe em branco para remover." inputMode="text"
        initial={sale.document ?? ""} onClose={close}
        onSubmit={(text) => {
          const digits = S.cleanDocument(text);
          if (!digits) { pdv.apply((s) => S.setDocument(s, null), "CPF/CNPJ removido.", documentUndo); return null; }
          if (!S.validDocument(digits)) return "CPF/CNPJ inválido.";
          pdv.apply((s) => S.setDocument(s, digits), "CPF/CNPJ informado.", documentUndo);
          return null;
        }} />
      <OptionsDialog product={choosing?.options ?? null} initial={choosing?.current ?? null} onConfirm={onOptions} onClose={close} />
      <WeighDialog product={weighProduct} base={weighing} onClose={close} onManual={openManual} onWeight={onWeight} />
      <PromptDialog open={manual !== null} title={`Peso — ${manual?.description ?? ""}`}
        label="Peso líquido (kg)" hint="Use só quando a balança não puder informar o peso." inputMode="decimal" onClose={close}
        onSubmit={(text) => { const q = parseQty(text); if (!q || !manual) return "Informe um peso maior que zero."; pdv.add(manual, q, 0, chosen); return null; }} />
    </div>
  );
}
