/**
 * Processo principal do StarChef Desktop: janela, segurança do Electron e ponte IPC.
 * O renderer roda isolado (contextIsolation + sandbox, sem Node); banco, fiscal, serial e
 * sincronização só existem aqui, sempre atrás de IPC tipado.
 */
import { join } from "node:path";

import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from "electron";

import type { AppConfig } from "../shared/ipc.ts";
import { type Identity, SessionService } from "./backend/session.ts";
import { getConfig, installationId, provisionalIdentity, saveLocalServer, setConfig } from "./config.ts";
import { type Handle, open } from "./database/index.ts";
import { dailyBackup, prune } from "./database/maintenance.ts";
import { startFiscal } from "./fiscal/index.ts";
import { startHardware } from "./hardware/index.ts";
import { registerBusinessIpc, type Register, resultAsync } from "./ipc.ts";
import { sealed, vault, warmVault } from "./security/vault.ts";
import { makeSigner } from "./security/signing.ts";
import { copyBehindLan, isOffline, refreshCommands, refreshCustomers } from "./services/commands.ts";
import { refreshCoupons } from "./services/coupons.ts";
import { refreshTableOrders } from "./services/tableOrders.ts";
import { refreshOrders } from "./services/orders.ts";
import { audit, DomainError, nowIso } from "./services/common.ts";
import { loadSale } from "./services/sales.ts";
import type { UpdateGuard } from "./update/guard.ts";
import { startUpdate } from "./update/index.ts";
import { startTef } from "./tef/index.ts";
import { CommercialSync } from "./sync/commercial.ts";
import { AppTray, setAutostart, startedHidden } from "./tray.ts";
import { showSplash, splashText } from "./splash.ts";
import { sendingCount } from "./fiscal/documents.ts";
import { emissionFor, loadKit, terminalEmits } from "./fiscal/kit.ts";
import { certificateState } from "./fiscal/provision.ts";
import { loadReference } from "./backend/reference.ts";
import { reportBody, sendReport } from "./backend/report.ts";
import { startLan } from "./lan/index.ts";
import { heldBy, unfinishedPaid } from "./lan/closing.ts";
import { selfOf } from "./lan/store.ts";
import { due, getSchedule, markRun, setSchedule } from "./sync/schedule.ts";

// Tarefa de fundo que falhou sem quem a esperasse (conferência do comunicador, cofre travado, rede): fica no registro e
// o caixa segue. Sem isto, conforme a versão do Electron, ela virava erro do processo principal ou sumia sem rastro.
process.on("unhandledRejection", (e: unknown) => console.error("[principal] tarefa de fundo falhou:", e instanceof Error ? e.message : String(e)));

let win: BrowserWindow | null = null;
let operator: SessionService | null = null;
let fiscal: ReturnType<typeof startFiscal> | null = null;
let hardware: ReturnType<typeof startHardware> | null = null;
let sync: CommercialSync | null = null;
let guard: UpdateGuard | null = null;
let loaded = false;
/** Bandeja (`tray.ts`) e se o app está saindo de verdade (o "x" da janela só esconde enquanto a bandeja estiver ligada). */
let tray: AppTray | null = null, quitting = false;
/** Abriu pelo login do sistema com a bandeja ligada: a janela nasce escondida. */
let hideAtStart = false;

/** Envio ao StarChef: ao entrar, ao voltar a conexão e a cada 20 s. */
/** Aviso do canal ao vivo (pedido, comanda, mesa): baixa as cópias da operação. Ligado em `registerIpc`. */
let live: (() => void) | null = null;
/** Entrou de novo depois da sessão vencida (o banco aberto é o mesmo): a carga do login é refeita. Ligado em `registerIpc`. */
let relogged: (() => void) | null = null;
/** A chave e o endereço da rede local deste PC (`lan/`), para o relatório do terminal. */
let lanReport: (() => { publicKey: string; address: string | null; port: number | null } | null) | null = null;
let lanFollow: (() => void) | null = null, lanStop: (() => void) | null = null;
let lanBeforeSale: ((h: Handle, sale: unknown, online: boolean) => Promise<string[]>) | null = null;
let lanUndo: ((h: Handle, commands: string[]) => void) | null = null;
let lanCancelled: ((h: Handle, sale: string) => void) | null = null;
let lanPaid: (() => void) | null = null;
let lanCapture: (() => void) | null = null;
/** Um cupom mudou no StarChef: a próxima carga do canal ao vivo traz os cupons também. */
let couponsDue = false;
function pushNow() { void sync?.run().catch((e: unknown) => console.error("[sync]", e)); }

/** Depois do login, a cópia do dia espera isto (a entrada e a primeira sincronização vêm antes). */
const MAINTAIN_DELAY_MS = 3 * 60_000;
/** Cópia do dia e limpeza técnica. A limpeza só roda depois da cópia. */
function maintain() {
  if (!operator?.info()) return;
  const h = operator.handle();
  void dailyBackup(h).then((file) => { if (file && h.raw.open) prune(h); }).catch((e: unknown) => console.error("[backup]", e instanceof Error ? e.message : "erro"));
  // estatísticas do SQLite em dia (rápido: só reanalisa as tabelas que mudaram muito): as consultas seguem rápidas com a loja crescendo
  try { if (h.raw.open) h.raw.pragma("optimize"); } catch (e) { console.error("[banco] optimize", e instanceof Error ? e.message : "erro"); }
}

const overlay = (theme: AppConfig["theme"]) => (theme === "dark" ? { color: "#0b0b0e", symbolColor: "#d4d4d8", height: 43 } : { color: "#ffffff", symbolColor: "#334155", height: 43 });

// .ico só serve no Windows; no Linux a janela usa o PNG
const iconPath = () => {
  const file = process.platform === "win32" ? "icon.ico" : "icon.png";
  return app.isPackaged ? join(process.resourcesPath, file) : join(__dirname, "../../build", file);
};

/** A bandeja vale no app instalado (em desenvolvimento, só com STARCHEF_BANDEJA=1: fechar a janela fecha o app). */
const trayAllowed = () => app.isPackaged || process.env.STARCHEF_BANDEJA === "1";

/** Liga ou desliga a bandeja e o início com o sistema (preferência `background`, F8 › Atualização). */
function applyBackground(on: boolean) {
  if (!tray) return;
  if (on && trayAllowed()) tray.enable(); else tray.disable();
  setAutostart(on && trayAllowed());
}

/** Traz a janela de volta (bandeja, segunda instância). Fechada de vez (bandeja desligada depois): abre outra. */
function showWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  const icon = iconPath();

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
      spellcheck: false, // corretor ortográfico: dicionário na memória e conferência a cada tecla, sem uso no PDV
    },
  });
  win.once("ready-to-show", () => { if (!hideAtStart) win?.show(); hideAtStart = false; });
  // Com a bandeja ligada, o "x" esconde: o PDV continua enviando. Saindo de verdade (menu da bandeja, atualização), fecha.
  win.on("close", (e) => {
    if (quitting || !tray?.active) return;
    e.preventDefault();
    win?.hide();
    tray.hidden();
  });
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
  // A tela caiu: a venda está em disco, a tela volta sozinha e recupera, em vez de o caixa ficar com janela branca. Caindo
  // sem parar (falta de memória, driver de vídeo), no máximo 3 recargas por minuto, como o visor: recarregar a cada meio
  // segundo prendia o PC inteiro (memória enchendo e esvaziando sem fim). Passou disso, uma página simples explica.
  const crashes: number[] = [];
  win.webContents.on("render-process-gone", (_e, d) => {
    console.error("[tela] processo da tela terminou:", d.reason, d.exitCode);
    hardware?.resetContext();
    if (d.reason === "clean-exit" || !win || win.isDestroyed()) return;
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && now - crashes[0]! > 60_000) crashes.shift();
    if (crashes.length <= 3) return void setTimeout(() => win?.webContents.reload(), 500);
    console.error("[tela] caiu", crashes.length, "vezes em 1 minuto: parou de recarregar");
    const page = `<!doctype html><meta charset="utf-8"><body style="font-family:Segoe UI,sans-serif;padding:48px;background:#f8fafc;color:#0f172a"><h2>A tela do PDV caiu várias vezes seguidas</h2>
<p>Motivo: ${String(d.reason).replace(/[^a-z-]/gi, "")}. A venda em andamento está guardada neste PC.</p><p>Feche e abra o StarChef Desktop. Se repetir, desligue a aceleração de vídeo em F8 › Atualização.</p>`;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch(() => undefined);
  });
  win.webContents.on("unresponsive", () => console.error("[tela] sem resposta"));
  // Erro da tela vai para o terminal (`npm run dev`) e para o log: antes só aparecia no DevTools, e a janela branca parecia queda.
  win.webContents.on("console-message", (e) => {
    if (e.level === "error") console.error("[tela]", e.message.slice(0, 2000), e.sourceId ? `(${e.sourceId.replace(/^.*\/src\//, "src/")}:${e.lineNumber})` : "");
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());

  // A tela pede para não fechar no meio de uma venda.
  win.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(win!, {
      type: "warning", buttons: ["Continuar no PDV", "Fechar mesmo assim"], defaultId: 0, cancelId: 0,
      title: "Venda em andamento", message: "Há uma venda em andamento.",
    });
    if (choice === 1) return event.preventDefault();
    // Continua no PDV: a saída foi desfeita, então a bandeja volta e o "x" torna a esconder a janela.
    quitting = false;
    applyBackground(getConfig().background !== false);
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
function storePath(id: Identity): string {
  const safe = (s: string) => {
    if (!/^[0-9a-f-]{8,64}$/i.test(s)) throw new Error("Identificador de loja inválido.");
    return s.toLowerCase();
  };
  return join(app.getPath("userData"), "stores", safe(id.accountId), safe(id.restaurantId), "starchef.sqlite");
}

/** Aviso de "atualizando/conferindo o banco" (src/main/splash.ts) da loja que está abrindo. */
let splash: BrowserWindow | null = null;
const closeSplash = () => { if (splash && !splash.isDestroyed()) splash.destroy(); splash = null; };
async function beforeOpen(id: Identity): Promise<() => void> {
  // Aberto escondido na bandeja (início do Windows): sem aviso; quem mostra a janela depois já a encontra pronta.
  const text = hideAtStart && !win ? null : splashText(storePath(id));
  closeSplash(); // duas aberturas cruzadas (dois cliques em Entrar): o aviso anterior não fica esquecido na tela
  if (text) splash = await showSplash(text, getConfig().theme === "dark", iconPath(), win ?? undefined).catch(() => null);
  // No início ainda não há janela: o aviso sai quando ela aparece (fechar a única janela encerraria o app).
  return () => { if (win && !win.isDestroyed()) closeSplash(); };
}

function openStore(id: Identity): Handle {
  const h = open(storePath(id));
  if (h.migratedFrom !== null) guard?.markMigrated();
  const set = h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at");
  if (!provisionalIdentity()) set.run("terminal_id", installationId(), nowIso()); // a provisória não troca a do banco
  set.run("store_id", id.restaurantId, nowIso());
  return h;
}

function registerIpc(s: SessionService) {
  handle("app:version", () => app.getVersion());
  handle("app:fullscreen", () => win?.setFullScreen(!win.isFullScreen()));
  handle("app:set-fullscreen", (on: unknown) => { const was = win?.isFullScreen() ?? false; win?.setFullScreen(on === true); return was; });
  handle("app:quit", () => app.quit());
  handle("config:get", () => getConfig());
  handle("config:set", (patch: Partial<AppConfig>) => {
    const before = getConfig().background !== false;
    const next = setConfig(typeof patch === "object" && patch ? patch : {}, s.info() !== null);
    if (process.platform === "win32") win?.setTitleBarOverlay(overlay(next.theme));
    if ((next.background !== false) !== before) applyBackground(next.background !== false);
    return next;
  });
  const f = (fiscal = startFiscal(handle as unknown as Register, s, () => win, (h) => {
    hardware?.print.afterFiscal(h);
    pushNow();
  }));
  const hw = (hardware = startHardware(handle as unknown as Register, () => s.handle(), () => ({ name: s.info()?.restaurantName ?? "", operator: s.info()?.name ?? "" }), () => win, () => s.canManageDevices));
  // Loja que emite ao confirmar a impressão: o "sim" do "Imprimir a NFC-e?" cria a nota deste terminal.
  hw.print.useFiscal({
    // emite mesmo (emissão ligada E dados fiscais da loja baixados): senão a pergunta não emitiria e a venda segue com o recibo
    here: (h) => terminalEmits(h),
    issue: (h, saleId) => {
      const sale = loadSale(h, saleId);
      if (!sale) throw new DomainError("Venda deste terminal não encontrada.");
      const id = f.service.issueNow(h, sale, s.operatorId, "print");
      f.kick();
      return id;
    },
    answered: (h, saleId, yes) => audit(h.db, yes ? "fiscal.print_question_yes" : "fiscal.print_question_no", "sale", saleId, "", s.operatorId),
  });
  guard = startUpdate(handle as unknown as Register, s, () => win);
  /**
   * As cópias que a operação usa (comandas, mesas, pedidos, clientes, cupons): baixadas ao entrar, no Sincronizar e a
   * cada aviso do canal ao vivo. NUNCA no meio de uma operação, e nunca por relógio: o caixa só lê o que está aqui.
   */
  let loaded: Handle | null = null, retryAt = 0, pulling: Promise<void> | null = null, again: boolean | null = null;
  let endedAt = 0, waiting: NodeJS.Timeout | null = null, soon: NodeJS.Timeout | null = null;
  const pullShared = (people: boolean): Promise<void> => {
    if (pulling) { again = (again ?? false) || people; return pulling; }
    const c = s.context();
    if (!c || s.info()?.mode !== "online") return Promise.resolve();
    pulling = (async () => {
      const coupons = people || couponsDue;
      couponsDue = false;
      await sync?.run().catch(() => undefined); // o lançado aqui chega antes de baixar a comanda de novo
      const r = await Promise.allSettled([refreshCommands(c), refreshOrders(c, (id) => lanCancelled?.(c.h, id)), refreshTableOrders(c), ...(people ? [refreshCustomers(c)] : []), ...(coupons ? [refreshCoupons(c)] : [])]);
      // A rede caiu no meio: a carga do login não aconteceu. Tenta de novo em 1 min (não é releitura por relógio).
      if (coupons && r.at(-1)?.status === "rejected") couponsDue = true; // os cupons ficam para a próxima carga
      if (people && r.some((x) => x.status === "rejected" && isOffline(x.reason))) { loaded = null; retryAt = Date.now() + 60_000; }
      // O aviso que trouxe até aqui não se repete: carga que a rede cortou, ou item lido há pouco e ainda sem cozinha, é conferido em 30 s.
      else if (r.some((x) => x.status === "rejected" && isOffline(x.reason)) || (r[0].status === "fulfilled" && r[0].value)) {
        soon ??= setTimeout(() => { soon = null; live?.(); }, 30_000);
        soon.unref();
      }
    })().finally(() => {
      pulling = null;
      endedAt = Date.now();
      if (win && !win.isDestroyed()) win.webContents.send("orders:change");
      if (again !== null) { const p = again; again = null; if (p) void pullShared(true); else live?.(); }
    });
    return pulling;
  };
  // Aviso do canal: no máximo uma carga a cada 5 s. Com o salão cheio os avisos não param, e cada carga relê as comandas
  // em uso e as mesas abertas: emendar uma na outra era um PDV consultando o StarChef sem parar.
  relogged = () => { loaded = null; retryAt = 0; };
  live = () => {
    if (waiting) return;
    waiting = setTimeout(() => { waiting = null; void pullShared(false); }, Math.max(0, endedAt + 5_000 - Date.now()));
    waiting.unref();
  };
  const cook = () => {
    const c = s.context();
    // Entrou (ou trocou de loja): baixa tudo uma vez. Entrou sem rede: baixa quando a conexão voltar.
    if (c && loaded !== c.h && s.info()?.mode === "online" && Date.now() >= retryAt) { loaded = c.h; void pullShared(true); }
    // impressão da nuvem (o garçom pediu a cozinha neste terminal): em segundo plano, não segura nenhuma tela
    if (c) void hw.kitchen.run(c.h, c.api, c.restaurantId).catch((e: unknown) => console.error("[cozinha]", e instanceof Error ? e.message : "erro"));
  };
  setInterval(cook, 10_000).unref();
  const tef = startTef(handle as unknown as Register, s, () => win);
  sync = new CommercialSync({ current: () => s.context(), secrets: sealed, sign: makeSigner(sealed), cashProof: (remote, nonce) => s.cashProof(remote, nonce), simulated: () => f.simulated(), onChange: () => { if (win && !win.isDestroyed()) win.webContents.send("sync:change"); } });
  // Rede da loja (lan/): a loja aberta conversa com os colegas; o que muda neles relê as comandas abertas na tela.
  // Os avisos da rede chegam juntos: a tela redesenha no máximo uma vez a cada 3 s (a lista vem da cópia, sem servidor).
  let lanTick: NodeJS.Timeout | null = null;
  const lanChanged = () => {
    if (lanTick) return;
    lanTick = setTimeout(() => {
      lanTick = null;
      if (win && !win.isDestroyed()) win.webContents.send("orders:change");
      // com internet e a cópia atrás do que a loja já mandou ao StarChef (canal ao vivo caiu): baixa de novo
      const c = s.context();
      if (c && s.info()?.mode === "online" && copyBehindLan(c.h)) live?.();
    }, 3_000);
    lanTick.unref();
  };
  const lan = startLan(handle as unknown as Register, s, installationId(), lanChanged);
  lanReport = lan.report;
  lanBeforeSale = lan.beforeSale;
  lanUndo = lan.undo;
  lanCancelled = lan.cancelled;
  lanPaid = lan.paid;
  lanCapture = lan.capture;
  lanFollow = lan.follow;
  lanStop = lan.stop;

  // Relatório ao StarChef (backend/report.ts): ao entrar, quando o que vale aqui muda e a cada 15 min, com rede. A
  // quantidade pendente vai junto, mas sozinha não dispara envio (mudaria a cada venda).
  let reported: { key: string; at: number; h: Handle | null } = { key: "", at: 0, h: null };
  const report = () => {
    const c = s.context();
    if (!c || s.info()?.mode !== "online" || !sync) return;
    const h = c.h, kit = loadKit(h), counts = sync.counts(h);
    const body = reportBody({ restaurant: c.restaurantId, appVersion: app.getVersion(), communicatorVersion: f.communicatorVersion(), restaurantRevision: loadReference(h).revision ?? null,
      fiscalRevision: kit?.updatedAt ?? null, emission: emissionFor(kit, f.service.terminal(h).enabled), certificateUntil: certificateState(h).until,
      pending: counts.pending + sendingCount(h), blocked: counts.blocked, lan: lanReport?.() ?? null });
    // gerente entrou: o relatório vai de novo já (a chave da rede nova pode ser aceita agora)
    const key = JSON.stringify({ ...body, pending: undefined, manager: s.canDiscount });
    if (reported.h === h && reported.key === key && Date.now() - reported.at < 15 * 60_000) return;
    reported = { key, at: Date.now(), h };
    // sem a rota (StarChef anterior) ou sem rede: tenta de novo em 15 min, não a cada 10 s
    void sendReport(c.api, body).then((r) => {
      // a chave da rede nova (PDV reinstalado) espera um gerente: a F9 diz; com ele logado, o próximo relatório troca
      if (h.raw.open) h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.key_pending',?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(r === "needs_manager" ? "1" : "0");
      if (r === "needs_manager") reported.at = Date.now() - 14 * 60_000; // tenta de novo em 1 min (o gerente pode entrar)
      if (r === "revoked" && h.raw.open) void f.service.deactivate(h, s.operatorId).catch((e: unknown) => console.error("[fiscal] desativar", e instanceof Error ? e.message : "erro"));
    }).catch((e: unknown) => console.error("[relatório do terminal]", e instanceof Error ? e.message : "erro"));
  };
  setInterval(() => { try { report(); } catch (e) { console.error("[relatório do terminal]", e instanceof Error ? e.message : "erro"); } }, 10_000).unref();

  // Reenvio automático no horário do dia (F9 e F8 › Nota fiscal): confere a cada minuto, uma vez por dia.
  const scheduled = async () => {
    if (!s.info() || !sync) return;
    const h = s.handle(), plan = getSchedule(h), at = new Date();
    if (!due(plan, at)) return;
    markRun(h, at, null);
    const done: string[] = [];
    try {
      if (plan.sync) {
        const n = sync.retryAll(h, s.operatorId);
        done.push(n ? `${n} operação(ões) de volta à fila` : "nenhuma operação pendente");
        pushNow();
      }
      if (plan.fiscal) {
        const r = await f.retryAll();
        done.push(`${r.done} nota(s) refeita(s)${r.skipped ? `, ${r.skipped} não` : ""}`);
      }
    } catch (e) {
      done.push(`erro: ${e instanceof Error ? e.message : "desconhecido"}`);
      console.error("[reenvio automático]", e);
    }
    try { if (h === s.handle()) markRun(h, at, done.join("; ")); } catch { /* sessão fechada no meio */ }
    if (win && !win.isDestroyed()) win.webContents.send("sync:change");
  };
  let checking = false;
  setInterval(() => {
    if (checking) return;
    checking = true;
    void scheduled().catch((e: unknown) => console.error("[reenvio automático]", e)).finally(() => { checking = false; });
  }, 60_000).unref();
  handle("sync:schedule", () => resultAsync(async () => getSchedule(s.handle())));
  handle("sync:set-schedule", (patch: { sync?: unknown; fiscal?: unknown; time?: unknown }) => resultAsync(async () => {
    const h = s.handle(), next = setSchedule(h, typeof patch === "object" && patch ? patch : {});
    audit(h.db, "sync.schedule", "settings", null, `${next.time}: envio ${next.sync ? "ligado" : "desligado"}, notas ${next.fiscal ? "ligado" : "desligado"}`, s.operatorId);
    if (win && !win.isDestroyed()) win.webContents.send("sync:change");
    return next;
  }));
  registerBusinessIpc(handle as unknown as Register, s, {
    lan: { beforeSale: (h, sale, online) => lanBeforeSale?.(h, sale, online) ?? Promise.resolve([]), undo: (h, commands) => lanUndo?.(h, commands), cancelled: (h, sale) => lanCancelled?.(h, sale), paid: () => lanPaid?.(), capture: () => { try { lanCapture?.(); } catch (e) { console.error("[rede]", e instanceof Error ? e.message : "erro"); } } },
    quickScale: { scaleId: () => hw.scaleId(), print: (text) => hw.print.text(text) },
    onSale: (h, sale) => { f.service.onSale(h, sale); hw.kitchen.onSale(h, sale); }, sync, printCommand: (h, o) => hw.kitchen.printCommand(h, o), printTable: (h, sale, label, only) => hw.kitchen.sendTable(h, sale, label, only), cancelNote: (h, id, reason) => f.service.cancel(h, id, reason), printText: (t) => hw.print.autoText(t),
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
  app.on("second-instance", () => showWindow());
  // Daqui em diante é saída de verdade: o "x" não esconde mais, e a bandeja some.
  app.on("before-quit", () => { quitting = true; tray?.disable(); });
  // Processo auxiliar do Chromium que caiu (rede, GPU, utilitário): o Chromium sobe outro sozinho e nada do PDV depende
  // dele (a rede do PDV é do processo principal). Só registra, para saber o motivo se voltar a acontecer.
  app.on("child-process-gone", (_e, d) => { if (d.reason !== "clean-exit") console.error("[chromium] processo auxiliar terminou:", d.type, d.name ?? "", d.reason, d.exitCode); });
  void app.whenReady().then(() => {
    app.setAppUserModelId("br.com.starchef.desktop");
    Menu.setApplicationMenu(null);
    // O PDV não usa câmera, microfone, localização nem notificações do navegador: nega tudo.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    void warmVault();
    let store: string | null = null, lastMode: string | null = null;
    operator = new SessionService({
      apiUrl: () => getConfig().apiUrl, installationId: installationId(), vault, openStore, beforeOpen, onLocalServer: saveLocalServer, live: true,
      // Pedido, comanda ou mesa mudou no StarChef (garçom, outro caixa): baixa as cópias e avisa as telas.
      onOrders: (coupons) => { if (coupons) couponsDue = true; live?.(); },
      onCsc: (restaurant, csc) => (csc ? sealed.set(`fiscal.csc:${restaurant}`, JSON.stringify(csc)) : sealed.drop(`fiscal.csc:${restaurant}`)),
      onChange: (info) => {
        // Sessão vencida → entrou de novo: o canal ao vivo esteve fora, e o que mudou nesse tempo não chegou. Sem rede →
        // com rede: a carga leve do aviso ao vivo (limitada a uma a cada 5 s).
        if (info?.mode === "online" && lastMode === "expired") relogged?.();
        else if (info?.mode === "online" && lastMode === "offline") live?.();
        lastMode = info?.mode ?? null;
        if (info && store !== info.restaurantId) {
          hardware?.load(operator!.handle());
          // A cópia do dia lê o banco inteiro: logo no login ela disputava o disco com a primeira sincronização (e, num PC de
          // disco mecânico, deixava a entrada lenta). Fica para daqui a pouco; a limpeza vem depois dela, como sempre.
          setTimeout(maintain, MAINTAIN_DELAY_MS).unref();
        }
        else if (info && operator!.handle()) hardware?.refreshSources(operator!.handle()); // cadastro baixado de novo
        if (!info) {
          hardware?.unload();
          fiscal?.clear();
        } else if (store === null) fiscal?.kick(); // pendências de antes voltam à fila ao entrar
        if (info && info.mode !== "expired") pushNow();
        store = info?.restaurantId ?? null;
        lanFollow?.(); // a rede da loja segue a loja aberta
        if (win && !win.isDestroyed()) win.webContents.send("session:change", info);
      },
    });
    registerIpc(operator);
    // Bandeja: o que falta enviar desta loja (fila do StarChef e notas na fila da SEFAZ).
    tray = new AppTray({ icon: iconPath(), show: showWindow, pending: () => {
      if (!operator?.info()) return null;
      const h = operator.handle();
      return (sync?.counts(h).pending ?? 0) + sendingCount(h) + unfinishedPaid(h).filter((x) => !x.known).length;
    }, held: () => {
      if (!operator?.info()) return 0;
      const h = operator.handle(), self = selfOf(h);
      return self ? heldBy(h, self) : 0;
    } });
    hideAtStart = startedHidden() && getConfig().background !== false && trayAllowed();
    applyBackground(getConfig().background !== false);
    setInterval(pushNow, 20_000);
    setInterval(maintain, 3_600_000).unref();
    void operator.restore().catch((e: unknown) => {
      dialog.showErrorBox("StarChef — sessão local", e instanceof Error ? e.message : String(e));
    }).finally(() => {
      createWindow();
      // o aviso do banco (beforeOpen) sai quando a janela do PDV aparece; o "show" dela foi registrado antes
      if (splash) { win?.once("ready-to-show", closeSplash); setTimeout(closeSplash, 15_000).unref(); }
    });
  });
  app.on("window-all-closed", () => app.quit());
  app.on("will-quit", () => {
    if (loaded) guard?.settle(app.getVersion()); // abriu e foi fechado normalmente: não é falha de versão
    fiscal?.stop();
    lanStop?.();
    void hardware?.stop();
    operator?.closeStore();
  });
}
