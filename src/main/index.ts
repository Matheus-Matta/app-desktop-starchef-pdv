/**
 * Processo principal do StarChef Desktop: janela, segurança do Electron e ponte IPC.
 * O renderer roda isolado (contextIsolation + sandbox, sem Node); banco, fiscal, serial e
 * sincronização só existem aqui, sempre atrás de IPC tipado.
 */
import { join } from "node:path";

import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from "electron";

import type { AppConfig } from "../shared/ipc.ts";
import { type Identity, SessionService } from "./backend/session.ts";
import { getConfig, installationId, saveLocalServer, setConfig } from "./config.ts";
import { type Handle, open } from "./database/index.ts";
import { dailyBackup, prune } from "./database/maintenance.ts";
import { startFiscal } from "./fiscal/index.ts";
import { startHardware } from "./hardware/index.ts";
import { registerBusinessIpc, type Register } from "./ipc.ts";
import { sealed, vault, warmVault } from "./security/vault.ts";
import { listTables, refreshCommands, refreshCustomers } from "./services/commands.ts";
import { refreshOrders } from "./services/orders.ts";
import { nowIso } from "./services/common.ts";
import type { UpdateGuard } from "./update/guard.ts";
import { startUpdate } from "./update/index.ts";
import { startTef } from "./tef/index.ts";
import { CommercialSync } from "./sync/commercial.ts";

let win: BrowserWindow | null = null;
let operator: SessionService | null = null;
let fiscal: ReturnType<typeof startFiscal> | null = null;
let hardware: ReturnType<typeof startHardware> | null = null;
let sync: CommercialSync | null = null;
let guard: UpdateGuard | null = null;
let loaded = false;

/** Envio ao StarChef: ao entrar, ao voltar a conexão e a cada 20 s. */
function pushNow() { void sync?.run().catch((e: unknown) => console.error("[sync]", e)); }

/** Cópia do dia e limpeza técnica. A limpeza só roda depois da cópia. */
function maintain() {
  if (!operator?.info()) return;
  const h = operator.handle();
  void dailyBackup(h).then((file) => { if (file && h.raw.open) prune(h); }).catch((e: unknown) => console.error("[backup]", e instanceof Error ? e.message : "erro"));
}

const overlay = (theme: AppConfig["theme"]) => (theme === "dark" ? { color: "#0b0b0e", symbolColor: "#d4d4d8", height: 43 } : { color: "#ffffff", symbolColor: "#334155", height: 43 });

function createWindow() {
  // .ico só serve no Windows; no Linux a janela usa o PNG
  const file = process.platform === "win32" ? "icon.ico" : "icon.png";
  const icon = app.isPackaged ? join(process.resourcesPath, file) : join(__dirname, "../../build", file);

  win = new BrowserWindow({
    width: 1366, height: 800, minWidth: 1024, minHeight: 600,
    show: false, title: "StarChef Desktop", icon, autoHideMenuBar: true,
    // Barra própria com os botões nativos do Windows por cima (mantém encaixe, toque e acessibilidade).
    titleBarStyle: "hidden", titleBarOverlay: overlay(getConfig().theme),
    backgroundColor: getConfig().theme === "dark" ? "#09090b" : "#f1f5f9",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  });
  win.once("ready-to-show", () => win?.show());
  // Abriu e ficou de pé: a versão está confirmada.
  win.webContents.once("did-finish-load", () => {
    loaded = true;
    hardware?.refreshQueues();
    setTimeout(() => guard?.settle(app.getVersion()), 20_000).unref();
  });
  win.on("closed", () => { win = null; hardware?.closeDisplay(); });
  // Botão direito: copiar o texto selecionado das listas; nos campos, também recortar e colar.
  win.webContents.on("context-menu", (_e, p) => {
    const items: Electron.MenuItemConstructorOptions[] = p.isEditable
      ? [{ role: "cut", label: "Recortar", enabled: p.editFlags.canCut }, { role: "copy", label: "Copiar", enabled: p.editFlags.canCopy }, { role: "paste", label: "Colar", enabled: p.editFlags.canPaste }, { type: "separator" }, { role: "selectAll", label: "Selecionar tudo" }]
      : p.selectionText.trim() ? [{ role: "copy", label: "Copiar" }] : [];
    if (items.length && win) Menu.buildFromTemplate(items).popup({ window: win });
  });

  // Só http(s) abre fora do app; a tela nunca navega para fora (teria a ponte `window.starchef`).
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== win?.webContents.getURL()) event.preventDefault();
  });
  // Recarregou ou morreu: nenhuma pesagem nem captura continua sem tela.
  win.webContents.on("did-start-loading", () => hardware?.resetContext());
  win.webContents.on("render-process-gone", (_e, d) => {
    console.error("[tela] processo da tela terminou:", d.reason, d.exitCode);
    hardware?.resetContext();
    // A venda está em disco: a tela volta sozinha e recupera, em vez de o caixa ficar com janela branca.
    if (d.reason !== "clean-exit" && win && !win.isDestroyed()) setTimeout(() => win?.webContents.reload(), 500);
  });
  win.webContents.on("unresponsive", () => console.error("[tela] sem resposta"));
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());

  // A tela pede para não fechar no meio de uma venda.
  win.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(win!, {
      type: "warning", buttons: ["Continuar no PDV", "Fechar mesmo assim"], defaultId: 0, cancelId: 0,
      title: "Venda em andamento", message: "Há uma venda em andamento.",
    });
    if (choice === 1) event.preventDefault();
  });

  // F11 = tela cheia (nativo do app). DevTools só em desenvolvimento (Ctrl+Shift+I).
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (input.key === "F11" && !input.shift && !input.control && !input.alt && !input.meta) {
      if (!input.isAutoRepeat) win?.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (!app.isPackaged && input.control && input.shift && input.key.toLowerCase() === "i") {
      win?.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(join(__dirname, "../renderer/index.html"));
}

/** Só aceita mensagens da nossa janela (e do nosso frame principal). */
function trusted(event: Electron.IpcMainInvokeEvent) {
  return win !== null && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
}

function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => R) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error("IPC não autorizado.");
    return fn(...(args as A));
  });
}

/** Um banco por conta + loja: dados de um estabelecimento nunca se misturam com os de outro. */
function openStore(id: Identity): Handle {
  const safe = (s: string) => {
    if (!/^[0-9a-f-]{8,64}$/i.test(s)) throw new Error("Identificador de loja inválido.");
    return s.toLowerCase();
  };
  const h = open(join(app.getPath("userData"), "stores", safe(id.accountId), safe(id.restaurantId), "starchef.sqlite"));
  if (h.migratedFrom !== null) guard?.markMigrated();
  const set = h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at");
  set.run("terminal_id", installationId(), nowIso());
  set.run("store_id", id.restaurantId, nowIso());
  return h;
}

function registerIpc(s: SessionService) {
  handle("app:version", () => app.getVersion());
  handle("app:fullscreen", () => win?.setFullScreen(!win.isFullScreen()));
  handle("app:quit", () => app.quit());
  handle("config:get", () => getConfig());
  handle("config:set", (patch: Partial<AppConfig>) => {
    const next = setConfig(typeof patch === "object" && patch ? patch : {}, s.info() !== null);
    if (process.platform === "win32") win?.setTitleBarOverlay(overlay(next.theme));
    return next;
  });
  const f = (fiscal = startFiscal(handle as unknown as Register, s, () => win, (h) => {
    hardware?.print.afterFiscal(h);
    pushNow();
  }));
  const hw = (hardware = startHardware(handle as unknown as Register, () => s.handle(), () => ({ name: s.info()?.restaurantName ?? "", operator: s.info()?.name ?? "" }), () => win));
  guard = startUpdate(handle as unknown as Register, s, () => win);
  let cards = { h: null as Handle | null, at: 0 }, people = { h: null as Handle | null, at: 0 };
  const cook = () => {
    const c = s.context();
    if (c && (cards.h !== c.h || Date.now() - cards.at > 5 * 60_000)) {
      cards = { h: c.h, at: Date.now() };
      refreshCommands(c).catch(() => { cards.at = Date.now() - 4 * 60_000; }); // sem rede: vale a lista guardada; tenta de novo em 1 min
      refreshOrders(c).catch(() => undefined); // sem rede ou sem permissão: vale o que está guardado
      listTables(c).catch(() => undefined); // guarda as mesas para consultar sem rede
    }
    // clientes: para vender entrega e retirada sem rede (até 5 mil, a cada 30 min)
    if (c && (people.h !== c.h || Date.now() - people.at > 30 * 60_000)) {
      people = { h: c.h, at: Date.now() };
      refreshCustomers(c).catch(() => { people.at = Date.now() - 25 * 60_000; });
    }
    if (c) void hw.kitchen.run(c.h, c.api, c.restaurantId).catch((e: unknown) => console.error("[cozinha]", e instanceof Error ? e.message : "erro"));
  };
  setInterval(cook, 10_000).unref();
  const tef = startTef(handle as unknown as Register, s, () => win);
  sync = new CommercialSync({ current: () => s.context(), secrets: sealed, cashProof: (remote, nonce) => s.cashProof(remote, nonce), simulated: () => f.simulated(), onChange: () => { if (win && !win.isDestroyed()) win.webContents.send("sync:change"); } });
  registerBusinessIpc(handle as unknown as Register, s, {
    onSale: (h, sale) => { f.service.onSale(h, sale); hw.kitchen.onSale(h, sale); }, sync, printCommand: (h, o) => hw.kitchen.printCommand(h, o), printTable: (h, sale, label, only) => hw.kitchen.sendTable(h, sale, label, only), cancelNote: (h, id, reason) => f.service.cancel(h, id, reason),
    seal: (id, secret) => sealed.set(id, secret),
    cashPaper: { auto: (d) => hw.print.autoCash(d, s.info()?.terminal ?? ""), print: (d) => hw.print.cash(d, s.info()?.terminal ?? "", true) },
    afterSale: (id) => {
      f.kick();
      tef.kick();
      cook();
      try { hw.print.afterSale(s.handle(), id); } catch (e) { console.error("[print]", e instanceof Error ? e.message : "erro"); }
    },
  });
}

// Um PDV por computador: abrir de novo só traz a janela para a frente.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  void app.whenReady().then(() => {
    app.setAppUserModelId("br.com.starchef.desktop");
    Menu.setApplicationMenu(null);
    // O PDV não usa câmera, microfone, localização nem notificações do navegador: nega tudo.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    void warmVault();
    let store: string | null = null;
    operator = new SessionService({
      apiUrl: () => getConfig().apiUrl, installationId: installationId(), vault, openStore, onLocalServer: saveLocalServer, live: true,
      onOrders: () => { if (win && !win.isDestroyed()) win.webContents.send("orders:change"); },
      onCsc: (restaurant, csc) => (csc ? sealed.set(`fiscal.csc:${restaurant}`, JSON.stringify(csc)) : sealed.drop(`fiscal.csc:${restaurant}`)),
      onChange: (info) => {
        if (info && store !== info.restaurantId) {
          hardware?.load(operator!.handle());
          maintain();
        }
        else if (info && operator!.handle()) hardware?.refreshSources(operator!.handle()); // cadastro baixado de novo
        if (!info) {
          hardware?.unload();
          fiscal?.clear();
        } else if (store === null) fiscal?.kick(); // pendências de antes voltam à fila ao entrar
        if (info && info.mode !== "expired") pushNow();
        store = info?.restaurantId ?? null;
        if (win && !win.isDestroyed()) win.webContents.send("session:change", info);
      },
    });
    registerIpc(operator);
    setInterval(pushNow, 20_000);
    setInterval(maintain, 3_600_000).unref();
    void operator.restore().catch((e: unknown) => {
      dialog.showErrorBox("StarChef — sessão local", e instanceof Error ? e.message : String(e));
    }).finally(createWindow);
  });
  app.on("window-all-closed", () => app.quit());
  app.on("will-quit", () => {
    if (loaded) guard?.settle(app.getVersion()); // abriu e foi fechado normalmente: não é falha de versão
    fiscal?.stop();
    void hardware?.stop();
    operator?.closeStore();
  });
}
