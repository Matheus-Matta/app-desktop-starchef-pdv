/**
 * Visor do cliente: segundo monitor. Janela sem ponte e sem rede, que só recebe textos já prontos. Outro tipo de visor
 * (coluna serial, por exemplo) entra implementando `DisplayAdapter`; nenhum protocolo é presumido.
 */
import { join } from "node:path";

import { BrowserWindow, screen } from "electron";

import { displayText, type DisplayState, type DisplayText } from "../../shared/display.ts";

export interface DisplayAdapter { show(t: DisplayText): void; close(): void }

const HTML = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
body{margin:0;height:100vh;display:flex;flex-direction:column;justify-content:space-between;background:#0f172a;color:#f8fafc;font-family:"Segoe UI",sans-serif;padding:6vh 6vw;box-sizing:border-box}
#store{font-size:4vh;color:#fdba74}#item{font-size:6vh;min-height:8vh}#detail{font-size:4vh;color:#cbd5e1;min-height:5vh}#label{font-size:4vh;color:#fdba74}#value{font-size:18vh;font-weight:800;line-height:1}#extra{font-size:5vh;min-height:6vh;color:#86efac}</style>
<div id="store"></div><div><div id="item"></div><div id="detail"></div></div><div><div id="label"></div><div id="value"></div><div id="extra"></div></div>`;

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(HTML)}`;

class SecondMonitor implements DisplayAdapter {
  private win: BrowserWindow | null;
  private last: DisplayText | null = null;
  /** O monitor em que está: o caixa arrastado para ele faz o visor mudar de tela. */
  readonly displayId: number;
  constructor(bounds: Electron.Rectangle, displayId: number) {
    this.displayId = displayId;
    const w = new BrowserWindow({ ...bounds, frame: false, fullscreen: true, focusable: false, skipTaskbar: true, show: false,
      webPreferences: { preload: join(__dirname, "../preload/display.js"), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false, spellcheck: false } });
    this.win = w;
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e) => e.preventDefault());
    w.webContents.on("did-finish-load", () => {
      w.showInactive(); // o foco é do caixa
      if (this.last) this.show(this.last);
    });
    w.on("closed", () => { this.win = null; });
    // A página do visor caiu (falta de memória, driver de vídeo): carrega de novo, com o último texto.
    // Caindo sem parar (driver que derruba toda página): no máximo 3 recargas por minuto, para não prender o PC do caixa.
    const crashes: number[] = [];
    w.webContents.on("render-process-gone", () => {
      const now = Date.now();
      crashes.push(now);
      while (crashes.length && now - crashes[0]! > 60_000) crashes.shift();
      if (crashes.length <= 3 && !w.isDestroyed()) void w.loadURL(PAGE).catch(() => undefined);
    });
    void w.loadURL(PAGE).catch(() => undefined);
  }
  /** A janela ainda existe (fechada por fora, a próxima atualização abre outra). */
  alive() { return this.win !== null && !this.win.isDestroyed(); }
  show(t: DisplayText) {
    this.last = t;
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send("display:state", t);
  }
  close() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

export class CustomerDisplay {
  private adapter: DisplayAdapter | null = null;
  private enabled = false;
  private last: DisplayText | null = null;
  private readonly main: () => BrowserWindow | null;
  constructor(main: () => BrowserWindow | null) {
    this.main = main;
    screen.on("display-added", () => this.apply());
    screen.on("display-removed", () => {
      this.adapter?.close();
      this.adapter = null;
      this.apply();
    });
  }
  monitors() { return screen.getAllDisplays().length; }
  configure(enabled: boolean) {
    this.enabled = enabled;
    this.apply();
  }
  private apply() {
    const w = this.main();
    // Nunca cobre a tela do caixa: precisa de outro monitor.
    const mine = w && !w.isDestroyed() ? screen.getDisplayMatching(w.getBounds()).id : screen.getPrimaryDisplay().id;
    const other = this.enabled ? screen.getAllDisplays().find((d) => d.id !== mine) : undefined;
    if (!other) {
      this.adapter?.close();
      this.adapter = null;
      return;
    }
    // A janela do caixa foi arrastada para o monitor do visor: o visor (tela cheia) passa para outro, senão a cobria.
    if (this.adapter instanceof SecondMonitor && ((this.adapter.displayId !== other.id && this.adapter.displayId === mine) || !this.adapter.alive())) { this.adapter.close(); this.adapter = null; }
    if (this.adapter) return;
    this.adapter = new SecondMonitor(other.bounds, other.id);
    if (this.last) this.adapter.show(this.last);
  }
  show(s: DisplayState) {
    this.last = displayText(s);
    if (this.enabled) this.apply(); // confere também se o caixa não foi para o monitor do visor
    this.adapter?.show(this.last);
  }
  close() {
    this.adapter?.close();
    this.adapter = null;
    this.last = null;
    this.enabled = false;
  }
}
