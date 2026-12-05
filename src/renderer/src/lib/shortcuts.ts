/**
 * Roteador do teclado: uma escuta só, com o catálogo de `pdvShortcuts.ts`. O leitor (`capture.ts`) vem antes.
 * O teclado do PDV são os atalhos; navegar e clicar é com o mouse: na venda, Enter e Espaço não acionam o botão focado.
 * F11 (tela cheia) é tratado pelo processo principal.
 */
import { useEffect, useRef } from "react";

import { type ActionId, type Context, enabled, resolve } from "./pdvShortcuts.ts";

/** Devolver `false` deixa a tecla seguir. Ação sem tratador também segue. */
export type Handlers = Partial<Record<ActionId, () => unknown>>;

const MODAL = "[data-dialog]:not([data-page])";
const GUARD_MS = 400;

export function isTextField(el: Element | null): boolean {
  return el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit"].includes(el.type));
}

/** Busca da página (a última visível). Tab entra nela; já nela, sai. */
export function toggleSearch(): boolean {
  const el = [...document.querySelectorAll<HTMLInputElement>("[data-search]")].filter((x) => x.offsetParent !== null).at(-1);
  if (!el) return false;
  if (document.activeElement === el) el.blur(); else el.focus();
  return true;
}

/** Aciona o botão da tela que declarou ser desta ação. */
export function press(action: ActionId): boolean {
  const el = [...document.querySelectorAll<HTMLButtonElement>(`[data-action="${action}"]`)].find((b) => !b.disabled && b.offsetParent !== null);
  el?.click();
  return !!el;
}

export function useShortcuts(context: () => Omit<Context, "hasModal">, handlers: Handlers) {
  const ref = useRef({ context, handlers });
  ref.current = { context, handlers };
  useEffect(() => {
    const last = new Map<ActionId, number>();
    let alone: string | null = null; // Ctrl ou Shift apertado sem outra tecla no meio
    const run = (id: ActionId) => { const f = ref.current.handlers[id]; return f ? f() !== false : false; };
    const onKey = (e: KeyboardEvent) => {
      alone = !e.repeat && (e.key === "Control" || e.key === "Shift") ? e.key : null;
      if (e.isComposing || e.defaultPrevented) return;
      const c: Context = { ...ref.current.context(), hasModal: !!document.querySelector(MODAL) };
      const s = resolve(e, c.screen);
      if (s && enabled(s, c) && ref.current.handlers[s.id]) {
        if (e.repeat) return e.preventDefault();
        const now = performance.now();
        if (s.guardsRepeat && now - (last.get(s.id) ?? -GUARD_MS) < GUARD_MS) return e.preventDefault();
        if (s.guardsRepeat) last.set(s.id, now);
        if (run(s.id)) e.preventDefault();
        return;
      }
      if (c.screen === "order" && !c.hasModal && (e.key === " " || e.key === "Enter") && document.activeElement instanceof HTMLButtonElement) e.preventDefault();
    };
    const onUp = (e: KeyboardEvent) => {
      const key = alone;
      alone = null;
      const c = ref.current.context();
      if (!key || e.key !== key || document.querySelector(MODAL) || (c.screen !== "products" && !c.grid)) return;
      run(key === "Control" ? "category-next" : "category-previous");
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onUp);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("keyup", onUp); };
  }, []);
}
