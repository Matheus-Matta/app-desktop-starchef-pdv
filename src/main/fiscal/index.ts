/** Liga o módulo fiscal ao app: conexão com o Comunicador Fiscal aberto neste PC, IPC e fila. */
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

import { app, type BrowserWindow, dialog } from "electron";

import type { Handle } from "../database/index.ts";
import type { SessionService } from "../backend/session.ts";
import { type Register, resultAsync } from "../ipc.ts";
import { sealed } from "../security/vault.ts";
import { DomainError } from "../services/common.ts";
import { loadSale } from "../services/sales.ts";
import type { FiscalDocQuery, FiscalSetup } from "../../shared/ipc.ts";
import { type Connection, DEFAULT_URL, ExternalCommunicator, normalizeUrl } from "./communicator.ts";

const SECRET = "fiscal.communicator";
import { exportXml } from "./export.ts";
import { folderState, setFolder, syncFolder } from "./folder.ts";
import { documentsPage, getDoc } from "./documents.ts";
import { answerRedo } from "./redo.ts";
import { FiscalService } from "./service.ts";
import { CommercialSync } from "../sync/commercial.ts";

const MAX_PFX = 200_000;

export function startFiscal(handle: Register, session: SessionService, window: () => BrowserWindow | null, onProgress: (h: Handle) => void) {
  // Certificado e comunicador por variável só existem fora do app instalado (testes).
  const dev = (name: string) => (app.isPackaged ? undefined : process.env[name]);
  // O Comunicador Fiscal é aberto à parte neste PC; aqui fica só onde ele está e o token (cofre do Windows).
  let connection: Connection | null = dev("STARCHEF_E2E_FISCAL_URL") ? { url: dev("STARCHEF_E2E_FISCAL_URL")!, token: dev("STARCHEF_E2E_FISCAL_TOKEN") ?? "" } : null;
  const loaded = connection ? Promise.resolve() : sealed.get(SECRET).then((v) => {
    const c = v ? (JSON.parse(v) as Partial<Connection>) : {};
    connection = { url: typeof c.url === "string" ? c.url : DEFAULT_URL, token: typeof c.token === "string" ? c.token : "" };
  }).catch(() => { connection = { url: DEFAULT_URL, token: "" }; });
  const transport = new ExternalCommunicator(() => connection);
  const notify = () => {
    if (session.info()) onProgress(session.handle());
    const w = window();
    if (w && !w.isDestroyed()) w.webContents.send("fiscal:change");
  };
  // "SEFAZ simulada" é uma opção do comunicador: nota dele não é nota, não vai ao StarChef nem sai em produção.
  let simulated = false;
  const service = new FiscalService({ transport, get allowProduction() { return app.isPackaged && !simulated; }, onChange: notify,
    // CSC do cadastro fiscal do StarChef, baixado no login (cifrado neste PC): vai em cada pedido ao comunicador.
    csc: async () => {
      const r = session.info()?.restaurantId, v = r ? await sealed.get(`fiscal.csc:${r}`) : null;
      return v ? (JSON.parse(v) as { id: string; token: string }) : null;
    } });

  const kick = () => {
    if (!session.info()) return;
    const h = session.handle();
    // A cópia na pasta dos XMLs vem depois do envio: pega a nota que acabou de ser autorizada.
    void service.process(h).catch((e: unknown) => console.error("[fiscal]", e)).finally(() => {
      try { if (syncFolder(h) > 0) notify(); } catch { /* sessão fechada no meio */ }
    });
  };
  // Comunicador abriu (ou o token foi corrigido): a fila anda na hora; fechou: a tela fica sabendo.
  let up: boolean | null = null;
  const watch = async () => {
    await loaded;
    const health = await transport.health();
    const ok = health.ok;
    if (ok) simulated = health.engine === "simulador";
    if (ok === up) return;
    up = ok;
    notify();
    if (ok) { kick(); sefaz(); }
  };
  void watch();
  const watchTimer = setInterval(() => void watch(), 10_000);
  const sefaz = () => {
    if (!session.info()) return;
    void service.checkSefaz(session.handle()).catch((e: unknown) => console.error("[fiscal]", e instanceof Error ? e.message : "erro"));
  };
  const sefazTimer = setInterval(sefaz, 5 * 60_000);
  const timer = setInterval(kick, 15_000);
  // A retaguarda pediu para refazer uma nota deste PDV (o "Emitir nota" do pedido no StarChef): a cada minuto, com rede.
  let asking = false;
  const redo = async () => {
    const c = session.context();
    if (asking || !c || session.info()?.mode !== "online") return;
    asking = true;
    try { if (await answerRedo(c.h, c.api, c.restaurantId, service, () => session.refreshCatalog()) > 0) { kick(); notify(); } }
    catch (e) { console.error("[fiscal] refazer pedido pela retaguarda", e instanceof Error ? e.message : "erro"); }
    finally { asking = false; }
  };
  const redoTimer = setInterval(() => void redo(), 60_000);

  // O certificado escolhido fica SÓ na memória do processo principal, até salvar ou sair.
  let pfx: Buffer | null = null;
  handle("fiscal:pick", () => resultAsync(async () => {
    session.handle();
    let path = dev("STARCHEF_E2E_PFX");
    if (!path) {
      const w = window();
      const options = { title: "Certificado A1", properties: ["openFile" as const], filters: [{ name: "Certificado A1", extensions: ["pfx", "p12"] }] };
      const r = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options);
      if (r.canceled || !r.filePaths[0]) return null;
      path = r.filePaths[0];
    }
    if (statSync(path).size > MAX_PFX) throw new DomainError("Arquivo grande demais para um certificado A1.");
    pfx = readFileSync(path);
    return basename(path);
  }));
  // `deep` = a F8 aberta: lê também o certificado no comunicador e a situação das notas da nuvem (uma consulta cada).
  // O status do PDV (sem `deep`) não faz chamada nenhuma além da conferência periódica do comunicador.
  handle("fiscal:info", (deep: unknown) => resultAsync(async () => {
    await loaded;
    const h = session.handle(), c = deep === true ? session.context() : null;
    if (c && session.info()?.mode === "online") await CommercialSync.cloudNotes(h, c.api).catch(() => undefined);
    return { ...(await service.info(h, deep === true)), communicator: { url: connection?.url ?? DEFAULT_URL, token: Boolean(connection?.token) }, xmlFolder: folderState(h) };
  }));
  /** Pasta onde os XMLs são gravados sozinhos (MMAAAA\dia). `clear` para de gravar; o que já está lá fica. */
  handle("fiscal:xml-folder", (input: { clear?: unknown }) => resultAsync(async () => {
    const h = session.handle();
    if (input?.clear === true) { setFolder(h, null); return folderState(h); }
    let path = dev("STARCHEF_E2E_XML_DIR");
    if (!path) {
      const w = window();
      const options = { title: "Pasta para gravar os XMLs", properties: ["openDirectory" as const, "createDirectory" as const] };
      const r = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options);
      path = r.canceled ? undefined : r.filePaths[0];
    }
    if (!path) return folderState(h);
    if (h !== session.handle()) throw new DomainError("A sessão mudou.");
    setFolder(h, path);
    syncFolder(h);
    return folderState(h);
  }));
  /** Endereço e token do Comunicador Fiscal deste PC. Token vazio = mantém o guardado. Devolve o estado da conexão. */
  handle("fiscal:connect", (input: { url?: unknown; token?: unknown }) => resultAsync(async () => {
    session.handle();
    await loaded;
    let url: string;
    try { url = normalizeUrl(typeof input?.url === "string" ? input.url : ""); } catch (e) { throw new DomainError(e instanceof Error ? e.message : "Endereço inválido."); }
    const typed = typeof input?.token === "string" ? input.token.trim().slice(0, 300) : "";
    const next = { url, token: typed || connection?.token || "" };
    await sealed.set(SECRET, JSON.stringify(next));
    connection = next;
    const h = await transport.health();
    up = null;
    void watch();
    return h;
  }));
  handle("fiscal:save", (input: FiscalSetup) => resultAsync(async () => {
    const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
    await service.configure(session.handle(), { password: text(input?.password, 200), cscToken: text(input?.cscToken, 100), cscId: text(input?.cscId, 10), series: input?.series, nextNumber: input?.nextNumber, enabled: input?.enabled === true }, pfx, session.operatorId);
    pfx = null;
    kick();
    sefaz();
    return null;
  }));
  handle("fiscal:retry", (id: string) => resultAsync(async () => {
    // Refazer depois de corrigir o produto ou o perfil no StarChef: baixa o cadastro de agora antes (sem rede, vale o guardado).
    if (session.info()?.mode === "online") await session.refreshCatalog().catch(() => undefined);
    const h = session.handle(), doc = getDoc(h, String(id));
    service.retry(h, String(id), doc ? loadSale(h, doc.sale_id) : null, session.operatorId);
    kick();
    return null;
  }));
  // "Refazer todas" (botão e reenvio automático do horário): uma vez o cadastro de agora (produto ou perfil corrigido no
  // StarChef), depois todas com ele.
  const retryAll = async () => {
    if (session.info()?.mode === "online") await session.refreshCatalog().catch(() => undefined);
    const h = session.handle();
    const r = service.retryAll(h, (saleId) => loadSale(h, saleId), session.operatorId);
    kick();
    notify();
    return r;
  };
  handle("fiscal:retry-all", () => resultAsync(retryAll));
  handle("fiscal:documents", (q: FiscalDocQuery) => resultAsync(async () => documentsPage(session.handle(), q ?? {})));
  /** Pedido sem nota para imprimir: emite em contingência agora (o renderer imprime o DANFE em seguida). */
  handle("fiscal:contingency", (saleId: unknown) => resultAsync(async () => {
    await loaded;
    const h = session.handle(), sale = loadSale(h, String(saleId ?? ""));
    if (!sale) throw new DomainError("Venda deste terminal não encontrada.");
    await service.contingencyNow(h, sale, session.operatorId);
    kick();
    return null;
  }));
  handle("fiscal:voids", () => resultAsync(async () => service.voids(session.handle())));
  handle("fiscal:void", (i: { series?: unknown; first?: unknown; last?: unknown; reason?: unknown }) => resultAsync(async () => {
    const h = session.handle();
    if (!session.canDiscount) throw new DomainError("Inutilizar números precisa de um gerente.");
    await service.voidNumbers(h, { series: Number(i?.series), first: Number(i?.first), last: Number(i?.last), reason: typeof i?.reason === "string" ? i.reason.slice(0, 300) : "" }, session.operatorId);
    return null;
  }));
  handle("fiscal:export", (month: unknown) => resultAsync(async () => {
    const h = session.handle(), w = window();
    const options = { title: "Pasta para os XMLs", properties: ["openDirectory" as const, "createDirectory" as const] };
    const r = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options);
    if (r.canceled || !r.filePaths[0]) return null;
    if (h !== session.handle()) throw new DomainError("A sessão mudou."); // a pasta demorou e outra loja entrou
    return exportXml(h, month, r.filePaths[0]);
  }));

  return {
    service, kick, retryAll,
    simulated: () => simulated,
    clear() { pfx = null; },
    stop() {
      clearInterval(timer);
      clearInterval(sefazTimer);
      clearInterval(redoTimer);
      clearInterval(watchTimer);
      pfx = null;
    },
  };
}
