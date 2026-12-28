/** Registro do IPC de negócio. Erro de regra vira `Result`; erro inesperado é logado sem vazar detalhe. */
import type { Result, SyncQuery } from "../shared/ipc.ts";
import type { SessionService } from "./backend/session.ts";
import type { Handle } from "./database/index.ts";
import type { Sale } from "../shared/sale.ts";
import { loadReference } from "./backend/reference.ts";
import type { CommercialSync } from "./sync/commercial.ts";
import { findProduct, getProduct, listProducts, loadProductEdit, searchProducts, updateProduct } from "./backend/catalog.ts";
import { PrinterError } from "./hardware/printers/transport.ts";
import { ScaleError } from "./hardware/scales/manager.ts";
import { cancelSale, type NoteCanceller, recentSales, saleDetail } from "./services/cancel.ts";
import { busyMessage, type CancelInput } from "../shared/ipc.ts";
import * as commands from "./services/commands.ts";
import * as tables from "./services/tableOrders.ts";
import { quickScaleInfo, weighInto } from "./services/quickScale.ts";
import { checkCoupon, refreshCoupons, suggestCoupons } from "./services/coupons.ts";
import { getOrder, listOrders, refreshOrders } from "./services/orders.ts";
import { report } from "./services/reports.ts";
import { parseOptions } from "../shared/sale.ts";
import * as cash from "./services/cash.ts";
import { audit, DomainError } from "./services/common.ts";
import { ApiError, OfflineError } from "./backend/api.ts";
import * as sales from "./services/sales.ts";
import { syncTerminal } from "./services/terminalSync.ts";
import { listCloudPrinters, listSectors, saveCloudPrinter } from "./services/cloudPrinters.ts";
import { loadCommandLines, saveCommandLines } from "./services/commandLines.ts";

export type Register = (channel: string, fn: (...args: never[]) => unknown) => void;

function result<T>(fn: () => T): Result<T> {
  try {
    return { ok: true, data: fn() };
  } catch (e) {
    if (e instanceof DomainError || e instanceof TypeError) return { ok: false, error: e.message };
    console.error("[ipc]", e);
    return { ok: false, error: "Falha inesperada ao gravar no banco local." };
  }
}

export async function resultAsync<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    if (e instanceof DomainError || e instanceof TypeError || e instanceof ScaleError || e instanceof PrinterError) return { ok: false, error: e.message };
    console.error("[ipc]", e);
    return { ok: false, error: "Falha inesperada." };
  }
}

export function registerBusinessIpc(handle: Register, session: SessionService, hooks: { lan?: { beforeSale(h: Handle, sale: unknown, online: boolean): Promise<string[]>; undo(h: Handle, commands: string[]): void; cancelled?(h: Handle, sale: string): void; paid?(): void; capture?(): void }; quickScale?: { scaleId: () => string | null; print: (text: string) => Promise<void> }; cashPaper?: { auto(d: cash.CashDocData): void; print(d: cash.CashDocData): Promise<void> }; seal?: (saleId: string, secret: string) => Promise<void>; onSale: (h: Handle, sale: Sale) => void; afterSale: (saleId: string) => void; cancelNote: NoteCanceller; printText?: (text: string) => void; printCommand: commands.OfflineTicket; printTable: tables.TablePrint; sync: CommercialSync }) {
  const db = () => session.handle();
  const who = () => session.operatorId;
  // A fila do StarChef e a rede da loja: o lançado aqui vai já aos colegas (sem esperar o ciclo de 2 s da captura).
  const push = () => { hooks.lan?.capture?.(); void hooks.sync.run().catch((e: unknown) => console.error("[sync]", e)); };
  /** Grava e já pede o envio, sem esperar por ele. */
  const thenPush = <T>(r: Result<T>) => { if (r.ok) push(); return r; };
  handle("session:current", () => result(() => session.info()));
  handle("session:login", (u: string, p: string) => resultAsync(() => session.login(String(u ?? ""), String(p ?? ""))));
  handle("session:choose", (id: string) => resultAsync(() => session.choose(id)));
  handle("session:logout", () => resultAsync(async () => { await session.logout(); return null; }));
  handle("catalog:find", (code: string) => result(() => findProduct(db(), code)));
  handle("catalog:get", (id: string) => result(() => getProduct(db(), id, true)));
  handle("catalog:list", (q: Parameters<typeof listProducts>[1]) => result(() => listProducts(db(), q ?? {})));
  handle("catalog:search", (text: string) => result(() => searchProducts(db(), text)));
  handle("catalog:sync", () => resultAsync(() => session.refreshCatalog()));
  // Editar produto: só com o StarChef respondendo (é lá que o cadastro muda). Sem rede, nem abre.
  const editing = () => {
    session.need("editar produtos", "menu.manage");
    const c = session.context();
    if (!c || session.info()?.mode !== "online") throw new DomainError("Editar produto precisa de conexão com o StarChef. Sem rede, não dá para editar.");
    return c;
  };
  const offline = (e: unknown): never => { throw e instanceof OfflineError ? new DomainError("Sem conexão com o StarChef: não dá para editar agora.") : e instanceof ApiError ? new DomainError(e.message) : e; };
  handle("catalog:edit-load", (id: unknown) => resultAsync(() => loadProductEdit(editing().api, String(id ?? "")).catch(offline)));
  handle("catalog:update", (id: unknown, input: Record<string, unknown>) => resultAsync(async () => {
    const c = editing();
    return updateProduct(c.api, c.h, c.restaurantId, String(id ?? ""), input ?? {}).catch(offline);
  }));
  handle("sales:load-drafts", () => result(() => { const d = sales.loadDrafts(db()); tables.freeStuckTables(db(), d); return d; }));
  handle("sales:save-drafts", (drafts: { current: unknown; suspended: unknown[] }) =>
    result(() => { sales.saveDrafts(db(), { current: drafts?.current ?? null, suspended: drafts?.suspended }); return null; }));
  /** Com o StarChef: só o Sincronizar, a administração (impressoras) e o cadastro de cliente. */
  const remote = () => {
    const c = session.context();
    if (!c) throw new DomainError("Entre no sistema para continuar.");
    return c;
  };
  /** A operação: nunca espera a rede (ver `commands.local`). */
  const ctx = () => commands.local(remote());
  handle("sales:complete", (sale: unknown) => resultAsync(async () => {
    const before = db();
    session.need("receber pagamentos", "payments.manage");
    await commands.verifyCommands(ctx(), sale);
    // Com colegas ao alcance (com ou sem internet), a comanda é reservada no grupo da loja (lan/): o "paga" chega a eles.
    const reserved = (await hooks.lan?.beforeSale(before, sale, session.info()?.mode === "online")) ?? [];
    let h: Handle, done: ReturnType<typeof sales.completeSale>;
    try {
      h = db();
      if (h !== before) throw new DomainError("A sessão mudou durante a venda.");
      // Desconto de quem não é gerente: vale a liberação da senha do restaurante, que vai junto no envio.
      const grant = (sale as { approval?: unknown } | null)?.approval, id = String((sale as { id?: unknown } | null)?.id ?? "");
      const approved = !session.canDiscount && session.grants.has(grant, "discount");
      if (approved) {
        if (!hooks.seal) throw new DomainError("Este terminal não consegue guardar a aprovação do desconto.");
        await hooks.seal(id, session.grants.peek(grant, "discount")!);
      }
      done = sales.completeSale(h, sale, who(), (s) => hooks.onSale(h, s), session.canDiscount, approved);
      // Só agora: venda recusada (comanda segurada, por exemplo) é tentada de novo sem pedir outra vez a senha do desconto.
      if (approved) session.grants.take(grant, "discount");
    } catch (e) {
      if (reserved.length) hooks.lan?.undo(before, reserved); // venda não gravou: a reserva automática sai
      throw e;
    }
    // Venda que já estava gravada (repetida depois de uma resposta perdida): a reserva feita agora não cobra nada.
    if (done.duplicate && reserved.length) hooks.lan?.undo(h, reserved);
    // depois do commit, sem esperar: a venda não depende da nota, da impressora nem da rede
    if (!done.duplicate) hooks.afterSale(done.id);
    hooks.lan?.paid?.();
    push();
    return done;
  }));
  handle("approval:verify", (password: unknown, purpose: unknown, detail: unknown) => resultAsync(async () => {
    const p = ["discount", "cancel-item", "cancel-sale", "cancel-order", "cash"].includes(String(purpose)) ? (String(purpose) as "discount") : null;
    if (!p) throw new DomainError("Operação inválida.");
    return session.approve(typeof password === "string" ? password.slice(0, 200) : "", p, typeof detail === "string" ? detail.slice(0, 120) : "");
  }));
  handle("sales:discarded", (saleId: unknown, reason: unknown, grant: unknown) => result(() => {
    const why = typeof reason === "string" ? reason.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    if (why.length < 3) throw new DomainError("Informe o motivo do cancelamento.");
    if (session.needsPassword && !session.cancelFree && !session.grants.take(grant, "cancel-sale")) throw new DomainError("Cancelar a venda precisa da senha do restaurante.");
    audit(db().db, "sale.discarded", "sale", typeof saleId === "string" ? saleId.slice(0, 64) : null, why, who());
    return null;
  }));
  // Tirar item da venda ABERTA não pede senha (como no PDV do StarChef): o item nunca saiu deste terminal (o envio leva
  // só os ativos) e o de comanda continua na comanda. A senha fica para o que já foi concluído (pedido, nota) e o desconto.
  handle("sales:item-cancel", (_grant: unknown) => result(() => {
    db();
    return null;
  }));
  handle("sales:detail", (id: unknown) => result(() => saleDetail(db(), id)));
  handle("sales:recent", () => result(() => recentSales(db())));
  handle("sales:cancel", (input: CancelInput) => resultAsync(async () => {
    const c = session.context();
    if (!c) throw new DomainError("Entre no sistema para continuar.");
    const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
    // A loja cancela sem senha: o StarChef autoriza pelo próprio operador. Senão, a senha de agora no StarChef: uma senha
    // trocada lá não pode cancelar a nota aqui e ser recusada depois.
    const cashPassword = session.cancelFree ? "" : text(input?.cashPassword, 200);
    if (!session.cancelFree) {
      if (!(await session.refreshCashAuth())) throw new DomainError("Não deu para conferir a senha do restaurante no StarChef agora. Tente de novo.");
      // Aprovação só pela senha do restaurante (decidido em 25/11/2026): sem ela cadastrada, o caminho é o StarChef.
      if (!session.hasCashPassword) throw new DomainError("Esta loja não tem senha do restaurante cadastrada no StarChef: cancele esta venda pelo StarChef, ou peça ao gerente para cadastrar a senha (ou ligar \"Cancelar item e pedido sem senha\") e sincronize este caixa (Ctrl + R).");
      if (!cashPassword) throw new DomainError("Informe a senha do restaurante.");
      session.grants.take(await session.approve(cashPassword, "cancel-order", text(input?.saleId, 64)), "cancel-order");
    }
    const paper = await cancelSale({ ...c, simulated: hooks.sync.simulated }, { saleId: text(input?.saleId, 64), reason: text(input?.reason, 300), cashPassword }, hooks.cancelNote);
    hooks.lan?.cancelled?.(c.h, text(input?.saleId, 64)); // cobrada num fechamento da loja: os itens voltam a ficar em aberto no grupo
    if (paper) hooks.printText?.(paper);
    return null;
  }));
  const none = async (p: Promise<void>) => { await p; return null; };
  const later = async <T>(p: Promise<T>) => { const r = await p; push(); return r; };
  handle("commands:list", (i: { text?: unknown; occupied?: unknown }) => resultAsync(() => commands.listCommands(ctx(), i ?? {})));
  handle("commands:find", (code: unknown) => resultAsync(() => commands.findCommand(ctx(), code)));
  handle("commands:items", (id: unknown) => resultAsync(async () => {
    const r = await commands.commandItems(ctx(), id);
    // A lista mudou há pouco (outro caixa lançou) e os itens desta comanda ainda não foram relidos: com internet, lê esta
    // agora mesmo, em vez de pedir ao operador que sincronize. Sem internet, a resposta continua sendo a da cópia.
    if (commands.missingItems(r) && session.info()?.mode === "online") return commands.commandItems(remote(), id).catch(() => r);
    return r;
  }));
  handle("commands:launch", (id: unknown, i: { productId?: unknown; qtyMilli?: unknown; options?: unknown }) => resultAsync(() => later(commands.launch(ctx(), id, { productId: i?.productId, qtyMilli: i?.qtyMilli, options: i?.options == null ? null : parseOptions(i.options) }))));
  // Balança Rápida: lança a pesagem na comanda e imprime a etiqueta. Papel que não saiu não desfaz o lançamento.
  handle("quick-scale:info", () => resultAsync(async () => quickScaleInfo(db(), hooks.quickScale?.scaleId() ?? null)));
  handle("quick-scale:weigh", (i: Record<string, unknown> | null) => resultAsync(async () => {
    const r = await later(weighInto(ctx(), { weighingId: i?.weighingId, code: i?.code, grams: i?.grams, tareGrams: i?.tareGrams, productId: i?.productId, extras: i?.extras, auto: i?.auto }, hooks.quickScale?.scaleId() ?? null, remote().api));
    let printError: string | null = null;
    if (r.label) {
      try { await (hooks.quickScale?.print(r.label) ?? Promise.reject(new DomainError("Sem impressora."))); }
      catch (e) { printError = e instanceof Error ? e.message : "A etiqueta não saiu."; }
    }
    return { command: r.command, duplicate: r.duplicate, printError };
  }));
  handle("commands:kitchen", (id: unknown) => resultAsync(() => later(commands.sendToKitchen(ctx(), id, hooks.printCommand))));
  handle("commands:note", (id: unknown, item: unknown, note: unknown) => resultAsync(() => later(commands.editNote(ctx(), id, item, note))));
  handle("commands:void", (id: unknown, item: unknown, i: { reason?: unknown; cashPassword?: unknown }) => resultAsync(() => later(none(commands.voidItem(ctx(), id, item, { reason: i?.reason, cashPassword: i?.cashPassword }, hooks.printCommand)))));
  handle("commands:tables", () => resultAsync(() => tables.tablesMap(ctx())));
  // Linhas da comanda da pesagem: do restaurante, salvas no StarChef (quem pode alterar é ele que decide).
  handle("commands:lines", () => resultAsync(() => loadCommandLines(remote())));
  handle("commands:save-lines", (lines: unknown) => resultAsync(async () => {
    const saved = await saveCommandLines(remote(), lines);
    audit(db().db, "command_lines.saved", "restaurant", remote().restaurantId, `${saved.length} linha(s)`, who());
    // A próxima comanda desta balança já sai com a lista nova (as outras recebem pelo aviso do StarChef).
    await session.refreshReference().catch(() => undefined);
    return saved;
  }));
  // Pedido de mesa (sem comanda): tudo grava aqui primeiro e vai pela fila; por isso cada passo já pede o envio.
  handle("tables:open", (id: unknown) => resultAsync(() => tables.openTable(ctx(), id)));
  handle("tables:launch", (id: unknown, i: { productId?: unknown; qtyMilli?: unknown; options?: unknown }) => resultAsync(() => later(tables.launchTable(ctx(), id, { productId: i?.productId, qtyMilli: i?.qtyMilli, options: i?.options == null ? null : parseOptions(i.options) }))));
  handle("tables:guests", (id: unknown, n: unknown) => resultAsync(() => later(tables.setGuests(ctx(), id, n))));
  handle("tables:note", (id: unknown, item: unknown, note: unknown) => resultAsync(() => tables.noteTable(ctx(), id, item, note)));
  handle("tables:void", (id: unknown, item: unknown, i: { reason?: unknown; cashPassword?: unknown }) => resultAsync(() => later(tables.voidTableItem(ctx(), id, item, { reason: i?.reason, cashPassword: i?.cashPassword }, hooks.printTable))));
  handle("tables:kitchen", (id: unknown) => resultAsync(() => later(tables.tableKitchen(ctx(), id, hooks.printTable))));
  handle("tables:take", (id: unknown) => resultAsync(() => later(tables.takeTable(ctx(), id))));
  handle("tables:give-back", (sale: unknown) => resultAsync(() => later(Promise.resolve().then(() => tables.giveBackTable(ctx(), sale, hooks.printTable)))));
  handle("tables:release", (id: unknown) => resultAsync(() => later(tables.releaseTable(ctx(), id))));
  handle("commands:link-table", (id: unknown, table: unknown) => resultAsync(() => later(none(commands.linkTable(ctx(), id, table)))));
  handle("commands:transfer-table", (from: unknown, to: unknown) => resultAsync(() => later(none(commands.transferTable(ctx(), from, to)))));
  handle("coupons:suggest", (text: unknown) => resultAsync(() => suggestCoupons(ctx(), text)));
  handle("coupons:check", (code: unknown, sale: unknown) => resultAsync(() => checkCoupon(ctx(), code, sale)));
  handle("customers:list", (i: { text?: unknown; page?: unknown }) => resultAsync(() => commands.listCustomers(ctx(), i ?? {})));
  handle("customers:create", (i: unknown) => resultAsync(() => commands.createCustomer(remote(), i)));
  handle("customers:get", (id: unknown) => resultAsync(() => commands.getCustomer(ctx(), id)));
  handle("customers:update", (id: unknown, i: unknown) => resultAsync(() => commands.updateCustomer(remote(), id, i)));
  handle("orders:list", (i: { text?: unknown; day?: unknown; pending?: unknown; saved?: unknown }) => resultAsync(async () => { session.need("consultar pedidos", "orders.view", "orders.view.own", "orders.manage"); const c = ctx(); return listOrders(c, i ?? {}, (id) => hooks.lan?.cancelled?.(c.h, id)); }));
  handle("orders:get", (id: unknown) => resultAsync(async () => { session.need("consultar pedidos", "orders.view", "orders.view.own", "orders.manage"); return getOrder(ctx(), id); }));
  handle("reports:get", (i: { from?: unknown; to?: unknown }) => result(() => report(db(), i ?? {})));
  handle("cash:current", () => result(() => {
    const c = cash.currentCash(db().db);
    if (!c) return null;
    const id = (db().raw.prepare("SELECT station_id s FROM cash_sessions WHERE id=?").get(c.id) as { s: string | null }).s;
    return { ...c, station: loadReference(db()).stations.find((x) => x.id === id)?.name ?? "" };
  }));
  handle("cash:detail", () => result(() => cash.cashDetail(db())));
  const station = (id: string | null) => loadReference(db()).stations.find((x) => x.id === id)?.name ?? "";
  const paper = (doc: "opening" | "withdrawal" | "supply" | "closing", id?: string) => {
    try { hooks.cashPaper?.auto(cash.cashDocument(db(), doc, id, station)); } catch (e) { console.error("[caixa] comprovante", e instanceof Error ? e.message : "erro"); }
  };
  /** Com senha cadastrada na loja, sangria, suprimento e divergência só passam com ela. */
  const note = (justification: unknown) => {
    const why = typeof justification === "string" ? justification.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    if (why.length < 3) throw new DomainError("Escreva a justificativa da autorização.");
    return why;
  };
  /** Confere a liberação sem gastá-la: quem chama gasta (`spend`) só depois que a operação deu certo (valor recusado não pede a senha de novo). */
  const authorized = (approval: { grant?: unknown; justification?: unknown } | undefined) => {
    const why = note(approval?.justification);
    if (!session.grants.has(approval?.grant, "cash")) throw new DomainError("Digite a senha do restaurante para autorizar.");
    return why;
  };
  const spend = (approval: { grant?: unknown } | undefined) => { session.grants.take(approval?.grant, "cash"); };
  handle("cash:approve", (kind: unknown, sessionId: unknown, grant: unknown, justification: unknown) => thenPush(result(() => {
    if (kind !== "opening" && kind !== "closing") throw new DomainError("Operação inválida.");
    // Loja sem senha do restaurante: vale a observação, e o StarChef confere que quem está logado pode aprovar.
    const noPassword = session.info()?.cashPassword !== true;
    // Sem a senha, quem aprova é o cargo de quem está logado, e o StarChef só aceita de gerente para cima: autorizar aqui
    // como caixa destravava o PDV e deixava as vendas do turno presas na fila ("exige um gerente ou supervisor").
    if (noPassword && !session.canDiscount) throw new DomainError("A loja não tem senha do restaurante: só um gerente autoriza. Um gerente entra neste PDV e autoriza aqui, ou aprova no StarChef (o PDV libera sozinho em seguida).");
    const why = noPassword ? note(justification) : authorized({ grant, justification });
    cash.approveSession(db(), { kind, sessionId: String(sessionId ?? ""), reason: why, operatorId: who(), manager: noPassword });
    if (!noPassword) spend({ grant });
    paper(kind, String(sessionId));
    return null;
  })));
  handle("cash:print", (doc: unknown, id: unknown) => resultAsync(async () => {
    if (!["opening", "withdrawal", "supply", "closing"].includes(String(doc))) throw new DomainError("Comprovante inválido.");
    if (!hooks.cashPaper) throw new DomainError("Impressão indisponível.");
    await hooks.cashPaper.print(cash.cashDocument(db(), doc as "opening", typeof id === "string" && id ? id : undefined, station));
    return null;
  }));
  // Logo após entrar, os caixas ainda podem estar chegando do StarChef: espera a sincronização em andamento e, com
  // rede, busca de novo os caixas — quais são do operador e se algum está aberto em outro terminal.
  const cashStations = async () => {
    await session.synced();
    await session.refreshReference().catch(() => undefined);
    return loadReference(db()).stations;
  };
  handle("cash:stations", () => resultAsync(cashStations));
  handle("cash:open", (openingCents: number, stationId: string) => resultAsync(async () => {
    session.need("abrir o caixa", "cash.open", "cash.manage");
    const stations = await cashStations();
    if (stations.length === 0) throw new DomainError("Você não está vinculado a nenhum caixa no StarChef. Peça ao gerente e entre de novo.");
    const chosen = stations.find((x) => x.id === stationId);
    if (!chosen) throw new DomainError("Escolha o caixa.");
    // O StarChef recusaria a abertura depois, já com vendas feitas neste turno: bloqueia antes.
    if (chosen.busy) throw new DomainError(busyMessage(chosen.name, chosen.busy));
    const opened = cash.openCash(db(), { openingCents, stationId, operatorId: who(), operatorName: session.operatorName });
    paper("opening", opened.id);
    const waits = cash.openingWaits(db(), opened.id) ? cash.cashDetail(db()).history.find((s) => s.id === opened.id)?.openingDifferenceCents : null;
    return waits ? { ...opened, openingDifferenceCents: waits } : opened;
  }).then(thenPush));
  handle("cash:movement", (kind: "withdrawal" | "supply", amountCents: number, reason: string, approval?: { grant?: unknown; justification?: unknown }) =>
    thenPush(result(() => {
      if (kind === "withdrawal") session.need("fazer sangria", "cash.withdrawal", "cash.manage");
      else session.need("fazer suprimento", "cash.supply", "cash.manage");
      // Loja sem senha do restaurante: a movimentação espera o gerente no StarChef, como antes.
      const why = session.info()?.cashPassword ? authorized(approval) : undefined;
      const r = cash.addMovement(db(), { kind, amountCents, reason, operatorId: who(), approval: why });
      if (why !== undefined) spend(approval);
      paper(kind === "withdrawal" ? "withdrawal" : "supply");
      return r;
    })));
  handle("cash:close", (countedCents: number) => thenPush(result(() => {
    session.need("fechar o caixa", "cash.close.own", "cash.manage");
    const r = cash.closeCash(db(), { countedCents, operatorId: who() });
    const divergent = r.divergent;
    // Com diferença o comprovante sai depois da autorização (ou da decisão de deixar para o gerente).
    if (!divergent) paper("closing", r.id);
    // Fechamento às cegas: quem não é administrador não vê o esperado; a diferença aparece no aviso de divergência.
    return { sessionId: r.id, countedCents: r.countedCents, expectedCents: session.isAdmin ? r.expectedCents : null, differenceCents: r.differenceCents, divergent };
  })));
  handle("sync:counts", () => result(() => hooks.sync.counts(db())));
  handle("sync:list", () => result(() => hooks.sync.list(db())));
  handle("sync:page", (q: unknown) => result(() => hooks.sync.page(db(), (q ?? {}) as SyncQuery)));
  handle("sync:move-cash", (id: string) => thenPush(result(() => hooks.sync.moveToOpenCash(db(), String(id), who()))));
  handle("sync:retry-all", () => thenPush(result(() => hooks.sync.retryAll(db(), who()))));
  handle("sync:retry", (id: string) => thenPush(result(() => { hooks.sync.retry(db(), String(id), who()); return null; })));
  // Refazer a venda recusada: com rede, baixa o cadastro de agora antes (o motivo da recusa é o cadastro ter mudado).
  handle("sync:redo", (id: string) => resultAsync(async () => {
    if (session.info()?.mode === "online") await session.refreshCatalog().catch(() => undefined);
    const text = hooks.sync.redo(db(), String(id), who());
    push();
    return text;
  }));
  handle("sync:prioritize", (id: string) => thenPush(result(() => { hooks.sync.prioritize(db(), String(id), who()); return null; })));
  handle("sync:discard", (id: string) => thenPush(result(() => { hooks.sync.discard(db(), String(id), who()); return null; })));
  handle("sync:now", () => resultAsync(async () => { await hooks.sync.run(); return null; }));
  handle("printer:cloud", () => resultAsync(async () => { const c = remote(); const [printers, sectors] = await Promise.all([listCloudPrinters(c), listSectors(c).catch(() => [])]); return { printers, sectors }; }));
  handle("printer:save-cloud", (input: unknown) => resultAsync(async () => {
    if (!session.canManageDevices) throw new DomainError("Só gerente ou administrador altera as impressoras.");
    const c = remote();
    const saved = await saveCloudPrinter(c, (input ?? {}) as Parameters<typeof saveCloudPrinter>[1]);
    audit(db().db, "printer.saved", "printer", saved.id, saved.name.slice(0, 120), who());
    // O cadastro novo vale já neste terminal (e chega aos outros pela sincronização deles).
    await session.refreshCatalog().catch(() => undefined);
    return saved;
  }));
  // Tudo o que o PDV usa com e sem internet; cada parte que falhar segue com a cópia guardada (ver terminalSync.ts).
  handle("terminal:sync", () => resultAsync(async () => {
    const c = remote();
    const r = await syncTerminal({
      push: () => hooks.sync.run(),
      pulls: [
        ["Produtos, impressoras e balanças", () => session.refreshCatalog()],
        ["Comandas", () => commands.refreshCommands(c)],
        ["Mesas", () => tables.refreshTableOrders(c)],
        ["Cupons", () => refreshCoupons(c)],
        ["Pedidos", () => refreshOrders(c, (id) => hooks.lan?.cancelled?.(c.h, id))],
        ["Clientes", () => commands.refreshCustomers(c)],
      ],
      products: () => (db().raw.prepare("SELECT count(*) n FROM products").get() as { n: number }).n,
      pending: () => hooks.sync.counts(db()).pending,
    });
    audit(db().db, "terminal.sync", "terminal", "terminal", r.failed.length ? `falhou: ${r.failed.map((f) => f.label).join(", ")}`.slice(0, 200) : "completo", who());
    return r;
  }));
}
