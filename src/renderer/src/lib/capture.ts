/**
 * Captura contextual do leitor que simula teclado. Não depende de foco em campo nenhum:
 * - tela de venda: a rajada vira leitura mesmo com o foco fora do campo;
 * - diálogo aberto: a rajada é BARRADA (não entra como valor/CPF/desconto) e o operador é avisado;
 *   diálogos com `data-scan="allow"` (busca de produto) recebem o código normalmente.
 */
import { type RefObject, useEffect, useRef } from "react";

import { BurstDetector } from "../../../shared/barcode.ts";

type Handlers = { onCode: (code: string) => void; onSubmitInput: () => void; onBlocked: (code: string) => void };

/** Diálogo com campo de texto: só barra rajada longa. Sem campo (pesagem): qualquer rajada, senão o Enter do leitor confirmaria. */
const MIN_WITH_FIELD = 6;

/** Escreve num input controlado pelo React (o setter nativo + evento `input` fazem o estado acompanhar). */
function restore(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

export function useScannerCapture(scanInput: RefObject<HTMLInputElement | null>, handlers: Handlers) {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const burst = new BurstDetector();
    let before: { el: HTMLInputElement; value: string } | null = null;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
      if (e.key.length === 1) {
        if (burst.char(e.key, e.timeStamp)) {
          const el = document.activeElement;
          before = el instanceof HTMLInputElement ? { el, value: el.value } : null;
        }
        return;
      }
      if (e.key !== "Enter" && e.key !== "Tab") return;
      const code = burst.end(e.timeStamp);
      if (!code) return;
      const dialog = [...document.querySelectorAll<HTMLElement>("[data-dialog]")].at(-1); // o de cima é que decide
      if (dialog) {
        if (dialog.dataset.scan === "allow" || (code.length < MIN_WITH_FIELD && dialog.querySelector("input:not([type=checkbox])"))) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (before?.el.isConnected) restore(before.el, before.value);
        ref.current.onBlocked(code);
        return;
      }
      const inScan = document.activeElement === scanInput.current;
      if (inScan && e.key === "Enter") return; // fluxo normal do campo (preserva "2*" digitado antes)
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!inScan && before?.el.isConnected) restore(before.el, before.value); // o código não fica escrito no outro campo
      if (inScan) ref.current.onSubmitInput();
      else ref.current.onCode(code);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [scanInput]);
}
