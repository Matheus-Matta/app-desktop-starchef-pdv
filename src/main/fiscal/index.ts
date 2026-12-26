/**
 * Liga o módulo fiscal ao app: o Comunicador Fiscal deste PC (o que vem no instalador, aberto e cuidado aqui, ou um
 * instalado à parte, pelo endereço e token), o certificado A1 que vem do StarChef, IPC e fila.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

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
import { cancelOrphans } from "./orphans.ts";
import { managedExe, ManagedCommunicator, versionAt } from "./managed.ts";
import { CommunicatorUpdater, extractArchive } from "../update/communicator.ts";
import { certificateState, forgetCertificate, provisionCertificate } from "./provision.ts";
import { FiscalService } from "./service.ts";
import { CommercialSync } from "../sync/commercial.ts";

const MAX_PFX = 200_000;

export function startFiscal(handle: Register, session: SessionService, window: () => BrowserWindow | null, onProgress: (h: Handle) => void) {
  // Certificado e comunicador por variável só existem fora do app instalado (testes).
  const dev = (name: string) => (app.isPackaged ? undefined : process.env[name]);
  const notify = () => {
    if (session.info()) onProgress(session.handle());
    const w = window();
    if (w && !w.isDestroyed()) w.webContents.send("fiscal:change");
  };
  // O comunicador que vem no instalador: aberto escondido, só neste PC, com token gerado na primeira vez. É o padrão.
  // "Outro comunicador" (instalado à parte, endereço e token na F8) continua valendo: quem já usava, segue nele.
  const bundled = managedExe({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(), override: dev("STARCHEF_FISCAL_EXE") });
  // Fechar e abrir o comunicador (atualização, Reparar, trocar de comunicador, outro endereço): uma coisa de cada vez.
  let swapping: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const run = swapping.then(fn, fn); swapping = run.catch(() => undefined); return run; };
  // O comunicador se atualiza sozinho (update/communicator.ts): vale o baixado, se for mais novo que o do instalador.
  const updater = new CommunicatorUpdater({
    dir: join(app.getPath("userData"), "comunicador-bin"), bundled: { exe: bundled, version: versionAt(bundled) },
    enabled: () => mode === "managed" && managed.installed, extract: extractArchive, onChange: () => notify(),
    // Espera a nota que está na SEFAZ, troca e confere; não subiu, volta ao anterior.
    apply: (exe, version) => serial(async () => {
      if (!(await service.drain())) throw new Error("Havia nota sendo enviada: a troca do comunicador fica para a próxima busca.");
      // trocaram para outro comunicador enquanto este baixava: não religa o embutido
      if (mode !== "managed") { service.resume(); throw new Error("Este PC passou a usar outro comunicador: a troca não foi feita."); }
      const old = managed.exe;
      try {
        await managed.stop();
        managed.useExe(exe);
        await managed.start();
        // subiu, responde com o token e é a versão nova (o /health diz a do pacote desde a 1.3.3)
        // PC lento, ou o antivírus conferindo o programa novo: passa dos 30 s. Espera mais um pouco antes de voltar, porque
        // a versão que "não subiu" não é tentada de novo.
        let ok = false;
        for (let i = 0; i < 12 && !ok; i++) {
          if (i) await new Promise((r) => setTimeout(r, 3_000));
          const h = await transport.health();
          if (h.ok) managed.answered();
          ok = h.ok && managed.state.state === "running" && managed.version === version && (h.version === undefined || h.version === version);
          if (h.ok && !ok) break; // responde, mas não é a versão nova
        }
        if (!ok) { await managed.stop(); managed.useExe(old); await managed.start(); }
        return ok;
      } finally {
        service.resume();
        up = null;
        void watch().catch(() => undefined);
        kick();
      }
    }),
  });
  const managed = new ManagedCommunicator({
    exe: updater.effective().exe,
    dataDir: join(app.getPath("userData"), "comunicador"), simulator: dev("STARCHEF_FISCAL_SIMULADOR") === "1", onChange: () => notify(),
  });
  let mode: "managed" | "external" = "external";
  let connection: Connection | null = dev("STARCHEF_E2E_FISCAL_URL") ? { url: dev("STARCHEF_E2E_FISCAL_URL")!, token: dev("STARCHEF_E2E_FISCAL_TOKEN") ?? "" } : null;
  // Cofre do sistema ainda travado ao abrir (Linux): espera até 1 min antes de cair no padrão, senão o PDV subia o
  // comunicador embutido no lugar do escolhido nesta loja.
  const secret = async () => {
    for (let i = 0; ; i++) {
      try { return await sealed.get(SECRET); } catch (e) { if (i >= 20) throw e; await new Promise((r) => setTimeout(r, 3_000)); }
    }
  };
  const loaded = connection ? Promise.resolve() : secret().then((v) => {
    const c = v ? (JSON.parse(v) as Partial<Connection> & { mode?: unknown }) : {};
    connection = { url: typeof c.url === "string" ? c.url : DEFAULT_URL, token: typeof c.token === "string" ? c.token : "" };
    // Sem nada guardado (instalação nova) vale o embutido; quem já tinha endereço e token continua no dele.
    mode = c.mode === "managed" || (c.mode !== "external" && !connection.token && managed.installed) ? "managed" : "external";
  }).catch(() => { connection = { url: DEFAULT_URL, token: "" }; mode = managed.installed ? "managed" : "external"; })
    .then(() => { if (mode === "managed") void managed.start(); });
  const transport = new ExternalCommunicator(() => (mode === "managed" ? managed.connection() : connection));
  const remember = () => sealed.set(SECRET, JSON.stringify({ mode, url: connection?.url ?? DEFAULT_URL, token: connection?.token ?? "" }));
  // "SEFAZ simulada" é uma opção do comunicador: nota dele não é nota, não vai ao StarChef nem sai em produção.
  let simulated = false;
  const service = new FiscalService({ transport, get allowProduction() { return app.isPackaged && !simulated; }, onChange: notify,
    // CSC do cadastro fiscal do StarChef, baixado no login (cifrado neste PC): vai em cada pedido ao comunicador.
    csc: async () => {
      // cofre ainda travado: sem o CSC daqui nesta chamada (o comunicador usa o que tiver guardado), como antes
      const r = session.info()?.restaurantId, v = r ? await sealed.get(`fiscal.csc:${r}`).catch(() => null) : null;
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
  /** A versão que o comunicador em uso disse no /health (1.3.3+); o embutido diz pelo versao.txt. */
  let seenVersion: string | null = null;
  /** A última vez que o comunicador respondeu bem (diagnóstico da F8). */
  let okAt: string | null = null;
  // O A1 do StarChef (`provision`, abaixo): a conferência em andamento e a última, por usuário.
  let provisioning: Promise<unknown> | null = null, lastCheck = { at: 0, user: "" };
  const watch = async () => {
    await loaded;
    const health = await transport.health();
    const ok = health.ok;
    if (ok) { simulated = health.engine === "simulador"; seenVersion = health.version ?? null; okAt = new Date().toISOString(); if (mode === "managed") managed.answered(); }
    if (ok === up) return;
    up = ok;
    notify();
    // O comunicador voltou (reinstalado, pasta apagada?): confere o A1 já, sem esperar o intervalo de 15 min.
    if (ok) { kick(); sefaz(); lastCheck = { at: 0, user: "" }; void provision(); }
  };
  void watch().catch(() => undefined);
  // Uma de cada vez: o comunicador anterior à v1.3.0 confere o token numa segunda chamada (até 75 s), e duas conferências
  // cruzadas faziam o estado "no ar" / "fora do ar" alternar.
  let watching = false;
  const watchTimer = setInterval(() => { if (watching) return; watching = true; void watch().catch((e: unknown) => console.error("[fiscal] conferência do comunicador", e instanceof Error ? e.message : "erro")).finally(() => { watching = false; }); }, 10_000);
  const sefaz = () => {
    if (!session.info()) return;
    void service.checkSefaz(session.handle()).catch((e: unknown) => console.error("[fiscal]", e instanceof Error ? e.message : "erro"));
  };
  const sefazTimer = setInterval(sefaz, 5 * 60_000);
  if (app.isPackaged) updater.schedule();
  const timer = setInterval(kick, 15_000);
  // A retaguarda pediu para refazer uma nota deste PDV (o "Emitir nota" do pedido no StarChef): a cada minuto, com rede.
  let asking = false;
  const redo = async () => {
    const c = session.context();
    if (asking || !c || session.info()?.mode !== "online") return;
    asking = true;
    try { if (await answerRedo(c.h, c.api, c.restaurantId, service, () => session.refreshCatalog()) > 0) { kick(); notify(); } }
    catch (e) { console.error("[fiscal] refazer pedido pela retaguarda", e instanceof Error ? e.message : "erro"); }
    // Nota autorizada depois de o pedido ser cancelado no StarChef: cancela na SEFAZ (`orphans.ts`).
    try { if (await cancelOrphans(c.h, c.api, service) > 0) notify(); }
    catch (e) { console.error("[fiscal] nota de venda cancelada no StarChef", e instanceof Error ? e.message : "erro"); }
    finally { asking = false; }
  };
  const redoTimer = setInterval(() => { void redo(); void provision(); }, 60_000);

  // O A1 vem do StarChef (`provision.ts`): ao entrar um gerente, quando o comunicador sobe e a cada 15 min. Só no caixa
  // que emite, ou quando pedido na F8 (`force`).
  const provision = (force = false): Promise<unknown> => {
    const c = session.context(), info = session.info();
    // Pedido na F8 com a conferência automática em andamento: espera ela e baixa mesmo assim.
    if (provisioning) return force ? provisioning.then(() => provision(true)) : provisioning;
    if (!c || info?.mode !== "online") return Promise.resolve();
    if (!force && !service.terminal(c.h).enabled) return Promise.resolve();
    if (!force && lastCheck.user === info.userId && Date.now() - lastCheck.at < 15 * 60_000) return Promise.resolve();
    lastCheck = { at: Date.now(), user: info.userId };
    provisioning = provisionCertificate({ h: c.h, api: c.api, transport, manager: session.canDiscount, operatorId: session.operatorId, force,
      // o A1 novo só entra com a fila fiscal parada (nenhuma nota no meio da troca)
      pause: () => service.drain(30_000), resume: () => { service.resume(); kick(); } })
      .then(() => notify())
      .catch((e: unknown) => console.error("[fiscal] certificado do StarChef", e instanceof Error ? e.message : "erro"))
      .finally(() => { provisioning = null; });
    return provisioning;
  };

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
  // A F8 se atualiza a cada 2 s: a situação das notas da nuvem é consultada no máximo a cada 30 s.
  let notesAt = 0;
  handle("fiscal:info", (deep: unknown) => resultAsync(async () => {
    await loaded;
    const h = session.handle(), c = deep === true ? session.context() : null;
    if (c && session.info()?.mode === "online" && Date.now() - notesAt >= 30_000) {
      notesAt = Date.now();
      await CommercialSync.cloudNotes(h, c.api, c.restaurantId).catch(() => undefined);
    }
    const base = await service.info(h, deep === true);
    // Embutido fora do ar: o motivo é o dele (abrindo, caiu), não "abra o Comunicador Fiscal".
    if (mode === "managed" && !base.emitter.ok && managed.state.state !== "running") {
      base.emitter = { ...base.emitter, message: managed.state.message || (managed.state.state === "starting" ? "O Comunicador Fiscal do StarChef está abrindo…" : "O Comunicador Fiscal do StarChef está fechado: use Reparar em F8 › Nota fiscal.") };
    }
    return { ...base, communicator: { url: connection?.url ?? DEFAULT_URL, token: Boolean(connection?.token) }, xmlFolder: folderState(h),
      managed: { available: managed.installed, active: mode === "managed", ...managed.state, log: deep === true ? managed.log.slice(-20) : [], update: updater.state },
      certificateSource: certificateState(h), communicatorOkAt: okAt,
      revoked: (h.raw.prepare("SELECT value v FROM settings WHERE key='terminal.revoked'").get() as { v: string } | undefined)?.v === "1" };
  }));
  /** Qual comunicador este PC usa: o que vem no StarChef ("managed") ou outro, pelo endereço e token ("external"). */
  handle("fiscal:communicator-mode", (next: unknown) => resultAsync(async () => {
    session.handle();
    await loaded;
    if (next !== "managed" && next !== "external") throw new DomainError("Escolha o comunicador do StarChef ou outro.");
    if (next === "managed" && !managed.installed) throw new DomainError("O Comunicador Fiscal não veio nesta instalação. Reinstale o StarChef Desktop.");
    if (mode !== next) forgetCertificate(session.handle());
    await serial(async () => {
      mode = next;
      await remember();
      if (mode === "managed") await managed.start(); else await managed.stop();
    });
    up = null;
    void watch().catch(() => undefined);
    return transport.health();
  }));
  /**
   * "Revalidar configuração" (doc 10, seção 9): baixa de novo o cadastro fiscal do StarChef, confere o comunicador, o A1
   * que veio do StarChef e o serviço da SEFAZ, nesta ordem. Devolve o que achou, uma linha por etapa.
   */
  handle("fiscal:revalidate", () => resultAsync(async () => {
    await loaded;
    const h = session.handle(), out: string[] = [];
    if (session.info()?.mode === "online") {
      try { await session.refreshCatalog(); out.push("Cadastro fiscal baixado de novo do StarChef."); }
      catch { out.push("O StarChef não respondeu: vale o cadastro fiscal guardado neste PC."); }
    } else out.push("Sem conexão com o StarChef: vale o cadastro fiscal guardado neste PC.");
    up = null;
    await watch();
    const health = await transport.health();
    out.push(health.ok ? `Comunicador respondendo (${health.engine}${health.version ? `, versão ${health.version}` : ""}).` : `Comunicador: ${health.message}`);
    if (health.ok) {
      lastCheck = { at: 0, user: "" };
      await provision();
      const c = certificateState(h);
      out.push(c.status === "ok" ? `Certificado A1 conferido${c.until ? `, válido até ${new Date(c.until).toLocaleDateString("pt-BR")}` : ""}.` : `Certificado A1: ${c.message || "ainda não conferido"}`);
      await service.checkSefaz(h).catch(() => undefined);
      const s = (await service.info(h, false)).sefaz;
      out.push(s.state === "online" ? "SEFAZ em operação." : s.state === "offline" ? `SEFAZ fora: ${s.message}` : `SEFAZ não consultada${s.message ? `: ${s.message}` : " (emissão deste terminal desligada ou cadastro incompleto)"}.`);
    }
    kick();
    notify();
    return out;
  }));
  /** "Verificar atualização" do comunicador embutido: busca agora (e instala, havendo versão nova). */
  handle("fiscal:communicator-update", () => resultAsync(async () => {
    session.handle();
    await updater.check();
    return updater.state;
  }));
  /** "Reparar": fecha e abre de novo o comunicador embutido. */
  handle("fiscal:repair", () => resultAsync(async () => {
    session.handle();
    if (mode !== "managed") throw new DomainError("Este PC usa outro comunicador: reabra-o por fora.");
    await serial(() => managed.restart());
    up = null;
    void watch().catch(() => undefined);
    return transport.health();
  }));
  /** Baixa (de novo) o A1 do StarChef para o comunicador. Só gerente ou administrador. */
  handle("fiscal:certificate", () => resultAsync(async () => {
    const h = session.handle();
    if (!session.canDiscount) throw new DomainError("Só gerente ou administrador baixa o certificado do StarChef para este caixa.");
    if (session.info()?.mode !== "online") throw new DomainError("Sem conexão com o StarChef: tente com a internet.");
    await provision(true);
    return certificateState(h);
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
    if (mode !== "external" || connection?.url !== url) forgetCertificate(session.handle());
    connection = { url, token: typed || connection?.token || "" };
    await serial(async () => {
      mode = "external";
      await remember();
      await managed.stop();
    });
    const h = await transport.health();
    up = null;
    void watch().catch(() => undefined);
    return h;
  }));
  handle("fiscal:save", (input: FiscalSetup) => resultAsync(async () => {
    const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
    // Ligar a emissão sem escolher arquivo: o A1 vem do StarChef (gerente logado), antes de conferir que ele existe.
    if (input?.enabled === true && !pfx && session.canDiscount) await provision(true);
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
  /** Botão Nota fiscal do pedido, na venda que nasceu sem nota (loja que emite ao confirmar a impressão, ou nunca). */
  handle("fiscal:issue", (saleId: unknown) => resultAsync(async () => {
    await loaded;
    const h = session.handle(), sale = loadSale(h, String(saleId ?? ""));
    if (!sale) throw new DomainError("Venda deste terminal não encontrada.");
    const id = service.issueNow(h, sale, session.operatorId, "button");
    kick();
    return id;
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
    communicatorVersion: () => (mode === "managed" ? managed.version : seenVersion),
    clear() { pfx = null; },
    stop() {
      updater.stop();
      void managed.stop();
      clearInterval(timer);
      clearInterval(sefazTimer);
      clearInterval(redoTimer);
      clearInterval(watchTimer);
      pfx = null;
    },
  };
}
