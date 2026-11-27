/// <reference lib="dom" />
/** Visor do cliente: só escreve os textos recebidos. Não expõe nada à página. */
import { ipcRenderer } from "electron";

ipcRenderer.on("display:state", (_e, t: Record<string, unknown>) => {
  for (const id of ["store", "item", "detail", "label", "value", "extra"]) {
    const el = document.getElementById(id), v = t[id];
    if (el) el.textContent = typeof v === "string" ? v : "";
  }
});
