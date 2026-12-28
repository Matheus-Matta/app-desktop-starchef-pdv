/** Peças de interface (mesma linguagem visual do STARRP Desktop). */
import { type ComponentProps, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useRef } from "react";

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

type Variant = "primary" | "secondary" | "ghost" | "danger" | "success";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-brand text-on-brand border-brand hover:enabled:bg-brand-hover",
  secondary: "bg-card text-body border-line-strong hover:enabled:border-brand-border hover:enabled:bg-hover",
  ghost: "bg-transparent text-muted border-transparent hover:enabled:bg-hover hover:enabled:text-strong",
  danger: "bg-danger text-white border-danger hover:enabled:opacity-90",
  success: "bg-success text-white border-success hover:enabled:opacity-90",
};
const SIZES = { sm: "h-8 px-3 text-[12.5px] gap-1.5", md: "h-10 px-4 text-[13.5px] gap-2", lg: "h-12 px-5 text-[15px] gap-2" };

export function Button({ variant = "primary", size = "md", icon, loading, children, className, ...rest }:
  ComponentProps<"button"> & { variant?: Variant; size?: keyof typeof SIZES; icon?: string; loading?: boolean }) {
  return (
    <button type="button" data-variant={variant} {...rest} disabled={rest.disabled || loading}
      className={cx("inline-flex shrink-0 items-center justify-center rounded-lg border font-semibold whitespace-nowrap transition-colors",
        "disabled:opacity-50", VARIANTS[variant], SIZES[size], className)}>
      {loading ? <i className="pi pi-spin pi-spinner" /> : icon ? <i className={icon} /> : null}
      {children}
    </button>
  );
}

export const Kbd = ({ children, className }: { children: ReactNode; className?: string }) => (
  <kbd className={cx("kbd", className)}>{children}</kbd>
);

export const Input = ({ className, invalid, ...rest }: ComponentProps<"input"> & { invalid?: boolean }) => (
  <input {...rest} aria-invalid={invalid || undefined} className={cx("input", className)} />
);

const TONES: Record<string, string> = {
  success: "bg-success-subtle text-success-text", warning: "bg-warning-subtle text-warning-text",
  danger: "bg-danger-subtle text-danger-text", brand: "bg-brand-subtle text-brand-text", neutral: "bg-sunken text-muted",
  secondary: "bg-secondary-subtle text-secondary-text",
};

/** Há texto selecionado pelo operador (para copiar)? Clique que termina uma seleção não abre a linha. */
export const selecting = () => (window.getSelection()?.toString().trim().length ?? 0) > 0;

/**
 * Arrastar para selecionar texto numa lista não vale como clique: o clique que fecha a seleção é engolido,
 * para quem quer copiar não abrir o pedido (ou o cliente, a comanda) sem querer.
 */
export function useCopyGuard() {
  useEffect(() => {
    let from: { x: number; y: number } | null = null;
    const down = (e: MouseEvent) => { from = { x: e.clientX, y: e.clientY }; };
    const click = (e: MouseEvent) => {
      const moved = from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4;
      if (moved && selecting() && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) { e.stopPropagation(); e.preventDefault(); }
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("click", click, true);
    return () => { window.removeEventListener("mousedown", down, true); window.removeEventListener("click", click, true); };
  }, []);
}
/** `spaced`: o badge vem logo depois de um texto (fora de flex com gap) e precisa de respiro. */
export const Tag = ({ tone = "neutral", spaced, children }: { tone?: string; spaced?: boolean; children: ReactNode }) => (
  <span className={cx("inline-flex rounded-md px-2 py-0.5 align-middle text-[11.5px] font-bold whitespace-nowrap", spaced && "ms-2", TONES[tone] ?? TONES.neutral)}>{children}</span>
);

/**
 * O modal de cima. Todos os diálogos abertos escutam o Esc na mesma janela: só o de cima responde, e encerra o evento
 * (`stopImmediatePropagation`), senão fechar o cancelamento fechava junto a lista de pedidos por baixo.
 */
const topModal = () => [...document.querySelectorAll<HTMLElement>("[data-dialog]:not([data-page]):not([data-lock]):not([role=region])")].at(-1);

/** Página que ocupa o centro do PDV (sem moldura). Esc volta. `locked`: as teclas de navegação não valem. */
export function Page({ label, onClose, locked, className, children }: { label: string; onClose: () => void; locked?: boolean; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // Modal aberto por cima da página (CPF no pagamento, por exemplo): o Esc é dele.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector("[data-dialog]:not([data-page])")) { e.preventDefault(); e.stopImmediatePropagation(); close.current(); } };
    window.addEventListener("keydown", onKey, true);
    const t = setTimeout(() => { if (!box.current?.contains(document.activeElement)) (box.current?.querySelector<HTMLElement>("input:not([type=checkbox]):not([disabled])") ?? box.current?.querySelector<HTMLElement>("button:not([disabled])"))?.focus(); });
    return () => { clearTimeout(t); window.removeEventListener("keydown", onKey, true); };
  }, []);
  return <div ref={box} data-dialog data-page={locked ? undefined : ""} role="region" aria-label={label} className={className}>{children}</div>;
}

/** Lista no formato padrão (o de Pedidos). Coluna: nome e classe extra (ex.: "text-right"). */
export function Table({ cols, children, className, min = 0 }: { cols: [string, string?][]; children: ReactNode; className?: string; min?: number }) {
  return (
    <table className={cx("w-full text-[13px] [&_tbody_tr]:border-b [&_tbody_tr]:border-line-subtle [&_tbody_tr:last-child]:border-0 [&_td]:px-3 [&_td]:py-2", className)} style={min ? { minWidth: min } : undefined}>
      <thead className="sticky top-0 z-[1] bg-card text-left text-[11.5px] tracking-wide text-muted uppercase shadow-[0_1px_0_var(--border-subtle)]">
        <tr>{cols.map(([name, extra]) => <th key={name} className={cx("px-3 py-2 whitespace-nowrap", extra)}>{name}</th>)}</tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}

export function Empty({ icon, title, children }: { icon: string; title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 p-6 text-center text-muted">
      <span className="grid size-13 place-items-center rounded-xl bg-sunken text-xl"><i className={icon} /></span>
      <strong className="text-[14px] text-strong">{title}</strong>
      {children && <small className="text-[12.5px]">{children}</small>}
    </div>
  );
}

/** Enter aciona o botão principal do diálogo. Em campo, o Enter é do campo. */
function primaryOnEnter(e: ReactKeyboardEvent<HTMLElement>) {
  if (e.key !== "Enter" || e.defaultPrevented || e.repeat || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
  const main = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("footer [data-variant=primary], footer [data-variant=danger]")].at(-1);
  if (!main) return;
  e.preventDefault();
  if (!main.disabled) main.click();
}

/** Modal. Esc fecha. `data-dialog` avisa o PDV (atalhos e captura de código) de que há um aberto. */
export function Dialog({ open, title, onClose, children, footer, width = 420, scan, page }: {
  open: boolean; title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number;
  /** "allow": o leitor de código pode escrever neste diálogo. */
  scan?: "allow";
  /**
   * Ocupa o centro do PDV em vez de flutuar. Texto de apoio do cabeçalho; `full`: usa a largura toda; `aside`: o que vai
   * à direita do título; `back: false` tira o Voltar (o Esc continua chamando `onClose`).
   */
  page?: { hint?: string; full?: boolean; aside?: ReactNode; back?: boolean };
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const top = topModal();
        if (top && !top.contains(box.current)) return; // há outro por cima: a tecla é dele
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    const t = setTimeout(() => {
      if (!box.current?.contains(document.activeElement)) {
        const el = box.current?.querySelector<HTMLElement>("[autofocus], input:not([disabled])") ?? box.current?.querySelector<HTMLElement>("button:not([disabled])");
        el?.focus();
      }
    });
    return () => {
      clearTimeout(t);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose]);
  if (!open) return null;
  if (page) {
    return (
      <section data-dialog data-page data-scan={scan} ref={box} role="region" aria-label={typeof title === "string" ? title : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-3">
        <header className="flex shrink-0 items-center gap-2.5">
          {page.back !== false && <button type="button" aria-label="Voltar (Esc)" title="Voltar (Esc)" onClick={onClose}
            className="grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-arrow-left" /></button>}
          <div className="min-w-0"><h2 className="panel-title truncate">{title}</h2>{page.hint && <p className="truncate text-[13px] text-muted">{page.hint}</p>}</div>
          {page.aside}
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-line bg-card">
          <div className={cx("min-h-0 flex-1 overflow-y-auto", page.full ? "flex flex-col" : "p-4")}><div className={page.full ? "flex min-h-0 flex-1 flex-col" : "mx-auto"} style={page.full ? undefined : { maxWidth: Math.max(width, 560) }}>{children}</div></div>
          {footer && <footer className="shrink-0 border-t border-line-subtle px-4 py-3"><div className="mx-auto flex flex-wrap justify-end gap-2" style={page.full ? undefined : { maxWidth: Math.max(width, 560) }}>{footer}</div></footer>}
        </div>
      </section>
    );
  }
  return (
    <div data-dialog data-scan={scan} className="fixed inset-0 z-50 grid place-items-center bg-overlay p-3 animate-fade-up"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} role="dialog" onKeyDown={primaryOnEnter} aria-modal="true" aria-label={typeof title === "string" ? title : undefined}
        style={{ width: `min(${width}px, 100%)` }}
        className="flex max-h-[calc(100vh-24px)] flex-col overflow-hidden rounded-2xl border border-line bg-card shadow-panel">
        <header className="flex items-center justify-between gap-3 px-5 pt-4 pb-2">
          <h2 className="text-[16px] font-bold text-strong">{title}</h2>
          <button type="button" aria-label="Fechar (Esc)" title="Fechar (Esc)" onClick={onClose}
            className="grid size-8 place-items-center rounded-full text-muted hover:bg-hover hover:text-strong"><i className="pi pi-times" /></button>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 pb-4">{children}</div>
        {footer && <footer className="flex flex-wrap justify-end gap-2 border-t border-line-subtle px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}
