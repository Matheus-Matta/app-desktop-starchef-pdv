/**
 * Aviso do início enquanto a loja abre devagar: depois de atualizar o app (cópia de segurança e migração do banco) ou na
 * conferência do banco (depois de queda, uma vez por dia). A abertura da loja é síncrona e a janela só nasce depois dela:
 * sem o aviso, o caixa ficava de 15 a 20 s sem nada na tela e o operador achava que o app não abriu.
 */
import type { BrowserWindow } from "electron";

import { openWork } from "./database/index.ts";

/** O texto do aviso para o banco desta loja, ou null quando a abertura vai ser rápida. */
export function splashText(file: string, work: (file: string) => ReturnType<typeof openWork> = openWork): string | null {
  const w = work(file);
  if (w === "migrate") return "Atualizando o banco de dados para esta versão. Pode levar alguns segundos; não desligue o computador.";
  if (w === "check") return "Conferindo o banco de dados antes de abrir.";
  return null;
}

const page = (text: string, dark: boolean) => `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{margin:0;height:100%;font:15px "Segoe UI",system-ui,sans-serif;background:${dark ? "#09090b" : "#f1f5f9"};color:${dark ? "#e4e4e7" : "#0f172a"}}
body{display:flex;flex-direction:column;justify-content:center;gap:8px;padding:0 28px;box-sizing:border-box;border:1px solid ${dark ? "#27272a" : "#cbd5e1"}}
b{font-size:17px}</style></head><body><b>StarChef Desktop</b><div>${text.replace(/[<>&]/g, "")}</div></body></html>`;

/**
 * Mostra o aviso e espera ele aparecer na tela antes de devolver: depois disso o processo principal fica ocupado com o
 * banco e não desenharia mais nada. Sem JavaScript na página.
 */
export async function showSplash(text: string, dark: boolean, icon: string, parent?: BrowserWindow): Promise<BrowserWindow> {
  const { BrowserWindow: Window } = await import("electron"); // só aqui: o resto do arquivo é testado fora do Electron
  // Sem fechar pelo teclado (Alt+F4): no início ele é a única janela, e fechá-la encerraria o app no meio da migração.
  // No login fica preso à janela do PDV, para não aparecer atrás dela em tela cheia.
  const w = new Window({
    width: 460, height: 150, frame: false, resizable: false, minimizable: false, maximizable: false, closable: false, show: false, center: true,
    ...(parent && !parent.isDestroyed() ? { parent } : {}),
    title: "StarChef Desktop", icon, backgroundColor: dark ? "#09090b" : "#f1f5f9",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false, spellcheck: false },
  });
  w.webContents.on("will-navigate", (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(text, dark))}`);
  w.show();
  await new Promise((r) => setTimeout(r, 200)); // um quadro desenhado antes de o banco segurar o processo
  return w;
}
