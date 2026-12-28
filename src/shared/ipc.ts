/** Contrato da ponte `window.starchef` (preload ⇄ main). O renderer só enxerga o que está aqui. */
import type { BarcodeSettings } from "./barcode.ts";
import type { DisplayState } from "./display.ts";
import type { PrinterSettings } from "./printer.ts";
import type { Address, Coupon, ItemOptions, Sale, Unit } from "./sale.ts";
import type { ScaleLink, ScaleSettings, WeighEvent } from "./scale.ts";

export type Theme = "light" | "dark";
export type AppConfig = { theme: Theme; apiUrl: string; /** Servidor da loja que o StarChef informou. */ localServer?: string;
  /** Fechar a janela deixa o PDV na bandeja, enviando (e ele abre com o sistema). Ausente: ligado. */ background?: boolean;
  /** Aceleração de vídeo (placa de vídeo). Ausente: desligada, o PDV usa bem menos memória e processador; vale ao reabrir. */ gpu?: boolean };
export const DEFAULT_CONFIG: AppConfig = { theme: "light", apiUrl: "https://api.starchef.com.br/api/v1" };

export type Product = { id: string; code: string; ean: string; description: string; unit: Unit; unitCents: number; category: string; requiresVariation: boolean;
  variations: { id: string; name: string; deltaCents: number }[]; addons: { id: string; name: string; priceCents: number }[]; allowsNotes: boolean;
  /** Setor de produção (StarChef): a impressora do setor recebe o cupom deste produto. */ sector?: string };
/** `counter` falso: não se vende no balcão. */
/** O que o PDV edita do produto (centavos). `promoCents` null: sem preço promocional. */
export type ProductEdit = { name: string; priceCents: number; promoCents: number | null; code: string; ean: string; counter: boolean; active: boolean };
export type ProductPage = { items: (Product & { counter: boolean })[]; total: number; categories: string[] };
export type StationBusy = { operator: string; terminal: string; openedAt: string };
/** Como o StarChef escreve o bloqueio (apps/payments/terminals.py, `occupied_message`). */
export function busyMessage(station: string, b: StationBusy): string {
  const at = new Date(b.openedAt), when = Number.isNaN(at.getTime()) ? "" : ` desde ${at.toLocaleDateString("pt-BR")} às ${at.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
  return `O ${station} já está aberto por ${b.operator || "outro operador"}${b.terminal ? ` no terminal ${b.terminal}` : ""}${when}. Finalize a sessão ou solicite uma transferência gerencial.`;
}
export type Reference = {
  /** Taxa de serviço da loja, em centésimos de %. */
  feeBp?: number;
  /** Margem do restaurante para o fechamento: diferença até ela não pede autorização (`cash_closing_tolerance`). */
  closingToleranceCents?: number;
  /** "Permitir troco em cartão, PIX e voucher" (`allow_change_on_non_cash`). Ausente: só dinheiro dá troco. */
  nonCashChange?: boolean;
  /** Comandas por mesa (`max_commands_per_table`); 0 = sem limite. */
  maxCommandsPerTable?: number;
  /** `busy`: o turno aberto agora no StarChef por OUTRO terminal (o backend recusa abrir este caixa até ele ser finalizado). */
  /** `lastClose`: o último fechamento deste caixa no StarChef (o contado): o fundo esperado na próxima abertura. */
  stations: { id: string; name: string; busy?: StationBusy | null; lastClose?: { at: string; cents: number } | null }[];
  methods: { id: string; name: string; type: string; reference: boolean }[];
  /** As teclas de pagamento com forma no StarChef deste restaurante (só na leitura pela tela; ver `payable`). */
  payable?: ("cash" | "pix" | "credit" | "debit" | "voucher")[];
  printers: { id: string; name: string; connection: string; driver: string; endpoint: string; host: string; sectorId?: string | null; autoPrint?: boolean; port: number; baudRate: number; drawerPin: 2 | 5; drawerOnMs: number; drawerOffMs: number }[];
  scales: { id: string; name: string; port: string; protocol: string; baudRate: number; productId?: string | null }[];
  /** Balança Rápida da loja (`quick_scale_command_timeout_seconds`, `quick_scale_stability_seconds`), já nos limites. */
  quickScale?: { commandTimeoutS: number; stabilityS: number };
  /**
   * "Linhas da comanda" da loja (`linhas_da_comanda`): o que a comanda da pesagem imprime para o atendente marcar à mão —
   * produto do cardápio, título livre ou linha em branco. Ausente (StarChef antigo): nenhuma.
   */
  commandLines?: CommandLine[];
  /** Dados da loja para o cabeçalho dos comprovantes (como no StarChef). */
  establishment?: Establishment;
  /** `updated_at` do cadastro do restaurante que está valendo aqui (relatório do terminal ao StarChef). */
  revision?: string;
  /** Impressão do cadastro da loja no StarChef (`auto_print_receipt`, `ask_print_danfe`). Ausente: recibo automático, sem pergunta. */
  printing?: { autoReceipt: boolean; askDanfe: boolean; nfce?: NfceMode };
  /** Tela de venda escolhida no cadastro da loja (`pdv_layout`). Ausente (StarChef antigo): restaurante. */
  layout?: PdvLayout;
};
/**
 * Quando a NFC-e da venda nasce (`nfce_emission_mode` da loja). always: na venda. on_print: só no "sim" do "Imprimir a
 * NFC-e?" (o "não" deixa a venda sem nota). never: só quando alguém pede, no botão Nota fiscal do pedido ou na retaguarda.
 */
export type CommandLine = { kind: "product"; productId: string } | { kind: "text"; name: string } | { kind: "blank" };
export type NfceMode = "always" | "on_print" | "never";
/** A rede da loja deste caixa (lan/): ligada, porta, e cada colega (conectado agora, endereço, último contato). */
export type LanStatus = { on: boolean; port: number | null; address: string | null; reason: string;
  /** Vendas deste caixa cuja comanda o grupo liberou depois (auditoria `lan.conflict`): conferir. */ conflicts?: number;
  peers: { id: string; name: string; connected: boolean; address: string | null; lastSeen: string | null; reportedAt?: string | null }[] };
/** A estação da Balança Rápida. `productId`: o produto por quilo da balança no StarChef (null = escolher). */
export type QuickScaleInfo = { scaleId: string | null; scaleName: string; productId: string | null; products: { id: string; description: string; unitCents: number }[]; commandTimeoutS: number; stabilityS: number };
/** restaurant: grade de produtos em cartões (setas e Espaço). market: frente de caixa com leitor e lista de itens. */
export type PdvLayout = "restaurant" | "market";
/** NFC-e pronta esperando o "Imprimir a NFC-e?" da loja. */
/** `problem`: a nota foi bloqueada já na venda (motivo); o "sim" imprime o cupom NÃO fiscal no lugar do DANFE. */
/** `issue`: a nota ainda não existe (loja que emite ao confirmar a impressão): o "sim" a emite e imprime; `docId` vazio. */
export type DanfeQuestion = { docId: string; saleId: string; number: number | null; contingency: boolean; problem?: string; issue?: boolean };
export type Establishment = { tradeName: string; legalName: string; cnpj: string; ie: string; phone: string; address: string; city: string; state: string; zip: string };
export type SyncItem = {
  id: string; type: string; status: "pending" | "sending" | "sent" | "failed" | "blocked"; attempts: number; reason: string | null; createdAt: string; lastAttemptAt: string | null;
  operatorId: string | null; saleNumber: number | null; totalCents: number | null;
  /** Pedida com "Enviar agora": fura a vez na fila. */
  priority: boolean;
  /** Venda de um caixa já fechado aqui, ainda por enviar, com um caixa aberto agora: pode ir nele ("Enviar no caixa aberto"). */
  move?: boolean;
  /** Venda de um turno já fechado aqui: vai nele com quem estiver logado (assinada pelo terminal). */
  late?: boolean;
};
/** F9: pendentes, enviadas ou todas; mais recentes ou mais antigas primeiro (pela data em que aconteceu). */
export type SyncQuery = { filter?: "open" | "sent" | "all"; order?: "newest" | "oldest"; page?: number; pageSize?: number };
export type SyncPage = { items: SyncItem[]; total: number; page: number; pageSize: number; pages: number };
export type CatalogState = { products: number; at: string | null };
/** Impressora do cadastro do StarChef, como o PDV mostra e edita (F8 › Equipamentos › Impressoras do StarChef). */
export type CloudPrinter = {
  id: string; name: string; connection: "windows" | "network" | "serial"; driver: "escpos" | "browser";
  /** Fila do Windows (USB) ou porta serial. */ endpoint: string; host: string; port: number;
  sectorId: string | null; sectorName: string; autoPrint: boolean; active: boolean;
  drawerPin: 2 | 5; drawerOnMs: number; drawerOffMs: number; baudRate: number;
};
/** Sem id: impressora nova. */
export type CloudPrinterInput = Omit<CloudPrinter, "id" | "sectorName"> & { id?: string };
export type Sector = { id: string; name: string };
/** "Sincronizar terminal": o que foi baixado de novo (`done`) e o que ficou com a cópia guardada (`failed`, com o motivo). */
export type TerminalSync = { at: string; online: boolean; done: string[]; failed: { label: string; why: string }[]; products: number; pending: number };
export type SessionInfo = {
  userId: string; name: string; accountName: string; restaurantId: string; restaurantName: string; canDiscount: boolean;
  /** "Gerenciar cardápio" (`menu.manage`): edita nome e preço do produto pelo PDV. */ canEditProducts: boolean;
  /** Gerente, administrador ou "Gerenciar equipamentos" (`devices.manage`): edita as impressoras do StarChef pelo PDV. */ canManageDevices?: boolean;
  /** Administrador: vê o valor da gaveta. */ isAdmin: boolean;
  /**
   * Perfil "Balança" do StarChef (`profile_type` scale): entra direto na Balança Rápida e não vê o PDV. É pelo perfil, não
   * pela permissão `scale.operate`: o caixa também a tem, e para ele a balança é uma das telas.
   */
  scaleOnly?: boolean;
  /** Canal ao vivo do StarChef conectado: cadastro, comanda e mesa chegam sozinhos. Desligado, só o Sincronizar atualiza. */ live?: boolean;
  /** A loja tem senha do restaurante: quem não é gerente a digita para cancelar item ou venda. */ cashPassword: boolean; /** Código curto deste terminal. */ terminal: string;
  /** A loja ligou "Cancelar item e pedido sem senha" no StarChef: cancelar pede só o motivo, para qualquer usuário. */ cancelFree: boolean;
  /** expired = o servidor recusou a sessão; a venda aberta continua, mas é preciso entrar de novo. */
  mode: "online" | "offline" | "expired"; catalog: CatalogState;
  /** Desenho da tela de venda, do cadastro da loja no StarChef (o guardado vale sem rede). */ layout: PdvLayout;
};
export type LoginResult = { status: "ok"; session: SessionInfo } | { status: "choose"; restaurants: { id: string; name: string }[] };

/** Erro de regra atravessa o IPC como dado (exceções do `ipcRenderer.invoke` chegam com texto poluído). */
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export type CashSummary = {
  id: string; openedAt: string; openingCents: number; cashSalesCents: number; suppliesCents: number; withdrawalsCents: number; expectedCents: number;
  /** Nome do caixa no StarChef. */ station?: string;
};
/** Para quem não é administrador, esperado e diferença não vêm (fechamento às cegas). */
export type CashClosing = { expectedCents: number | null; countedCents: number; differenceCents: number | null; divergent: boolean };
export type CompletedSale = { id: string; number: number; totalCents: number; changeCents: number; duplicate: boolean };
export type Drafts = { current: Sale | null; suspended: Sale[] };

export type FiscalStatus = "pending" | "sending" | "authorized" | "contingency" | "uncertain" | "rejected" | "blocked" | "cancelled";
export type FiscalDoc = {
  id: string; saleNumber: number; totalCents: number; series: number; number: number | null; environment: "1" | "2"; status: FiscalStatus; emissionType: "1" | "9";
  message: string; accessKey: string | null; createdAt: string; contingencyAt: string | null;
};
export type FiscalDocQuery = { list?: "failed" | "issued"; search?: string; order?: "newest" | "oldest"; page?: number; pageSize?: number };
/** `counts.redo`: recusadas e bloqueadas, as que o "Refazer todas" pega. */
export type FiscalDocPage = { items: FiscalDoc[]; total: number; page: number; pageSize: number; pages: number; counts: { failed: number; issued: number; redo: number } };
export type FiscalRedoAll = { done: number; skipped: number; reasons: string[] };
/** Reenvio automático diário: operações para o StarChef (`sync`) e notas com erro (`fiscal`), num horário HH:MM. */
export type RetrySchedule = { sync: boolean; fiscal: boolean; time: string; lastRunAt: string | null; lastResult: string | null };
export type FiscalSetup = { password: string; cscToken: string; cscId: string; series: number; nextNumber: number; enabled: boolean };
export type FiscalStatusInfo = {
  ready: boolean; emitter: { ok: boolean; engine: string; message: string };
  kit: { environment: "1" | "2"; cnpj: string; legalName: string; uf: string; cscId: string; missing: string[]; backendSeries: number[]; contingency: boolean; fetchedAt: string } | null;
  certificate: { holder: string; until: string; expired: boolean } | null; csc: boolean;
  /** Quem emite a nota da próxima venda ("Emitir pelo Comunicador local", decidido neste PDV). */
  emission?: "terminal" | "cloud" | "none";
  /** Notas pedidas à nuvem (StarChef) no envio das vendas, as mais recentes. */
  cloud?: { saleNumber: number; state: string; number: string; message: string; at: string }[];
  enabled: boolean; series: number; /** A série foi dada pelo StarChef: a F8 não deixa digitar. */ seriesFromServer?: boolean; nextNumber: number; cscId: string; pending: number;
  /** Serviço da SEFAZ, consultado de tempos em tempos (`at`: a última consulta). */
  sefaz: { state: "unknown" | "online" | "offline"; message: string; at?: string | null };
  /** A nota mais antiga ainda sem resolver neste terminal (fila, contingência, recusada ou bloqueada). */
  oldest?: { saleNumber: number; number: number | null; status: string; at: string; message: string } | null;
  /** Quando o comunicador respondeu bem pela última vez (diagnóstico da F8). */
  communicatorOkAt?: string | null;
  /** Este terminal foi revogado no StarChef: a emissão daqui foi desligada e o A1 saiu do comunicador. */
  revoked?: boolean;
  /** Prazo da contingência mais antiga ainda não transmitida. */
  contingencyDue: string | null;
  kitVersion: { version: number; at: string } | null;
  /** Onde está o Comunicador Fiscal aberto neste PC; o token nunca vem para a tela, só se há um guardado. */
  communicator?: { url: string; token: boolean };
  /** Pasta onde os XMLs são gravados sozinhos (MMAAAA\dia); `pending` = ainda não gravados. */
  xmlFolder?: XmlFolder;
  /** O Comunicador Fiscal que vem no instalador: se veio, se é o que este PC usa e como ele está. */
  managed?: ManagedCommunicatorInfo;
  /** O A1 que veio do StarChef (só a impressão digital e a validade; o arquivo e a senha nunca chegam à tela). */
  certificateSource?: CertificateSource;
};
export type ManagedCommunicatorInfo = { available: boolean; active: boolean; state: "off" | "starting" | "running" | "error"; message: string; version: string | null; port: number | null; log: string[];
  /** A atualização sozinha do comunicador (Release estável, assinado, mesma versão principal). */ update?: CommunicatorUpdateState };
export type CommunicatorUpdateState = { state: "off" | "idle" | "checking" | "downloading" | "installing" | "current" | "updated" | "error"; message: string; version: string | null; available: string | null; checkedAt: string | null };
export type CertificateSource = { status: "ok" | "needs_manager" | "not_configured" | "old_server" | "refused" | "unknown"; message: string; sha256: string | null; until: string | null; at: string | null };
export type XmlFolder = { path: string | null; pending: number; error: string | null };

export type Command = { id: string; number: string; code: string; occupied: boolean; customer: string; table: string | null; tableId: string | null; items: number; totalCents: number; /** Sem servidor: só o que foi lançado aqui. */ offline?: boolean;
  /** Item lançado em OUTRO caixa da loja que este ainda não tem (rede da loja): a comanda não é cobrada aqui, e o porquê. */ hold?: string;
  /** Fechamento na loja sem internet: reservada neste caixa (`mine`), em outro (`holder`), ou precisa reservar para cobrar. */
  lan?: { mine?: boolean; holder?: string; since?: string; needsReserve?: boolean } };
export type CommandItem = { id: string; productId: string; description: string; unit: Unit; qtyMilli: number; unitCents: number; totalCents: number; note: string; sent: boolean; chargeable: boolean; /** Lançado aqui e ainda não enviado ao StarChef. */ waiting?: boolean;
  /** Lançado em outro caixa da loja (rede da loja), e o nome dele. */ from?: string;
  /** Chegou durante a cobrança anterior da comanda (ficou fora dela): conferir. */ late?: boolean;
  /** Lançado aqui e ainda sem o StarChef: só neste caixa, ou já confirmado pela maioria dos caixas da loja. */ lan?: "local" | "store" };
export type Table = { id: string; number: string; sector: string; status: string; commands: Command[]; /** Cadeiras da mesa. */ capacity: number;
  /** Pedido da mesa (sem comanda). `here`: aberto neste terminal (inclui o ainda não enviado); `charging`: está no pagamento do PDV. */
  order: { id: string; guests: number; totalCents: number; items: number; here: boolean; charging?: boolean; offline?: boolean } | null };
/** A mesa aberta na tela do pedido. `sent`: ids já na cozinha (e no StarChef). `offline`: sem conexão, o que está guardado aqui. */
export type TableOrderView = { table: { id: string; number: string; sector: string; capacity: number }; sale: Sale; guests: number; saved: boolean; charging: boolean; offline?: boolean };
/** Cupom vigente sugerido no pagamento. */
export type CouponSuggestion = { code: string; name: string };
export type Customer = { id: string; name: string; phone: string; addresses: { id: string; text: string; parts?: Address }[] };
export type CustomerDetail = Omit<Customer, "addresses"> & { email: string; document: string; notes: string; groups: string[];
  addresses: { id: string; text: string; label: string; street: string; number: string; complement: string; district: string; city: string; state: string; zip: string; reference: string; isDefault: boolean }[] };
export type KitchenSettings = { agent: boolean };
export type KitchenJob = { id: string; printer: string; title: string; status: "pending" | "printing" | "printed" | "done" | "failed"; message: string; at: string };
export type Report = { sales: number; totalCents: number; discountCents: number; surchargeCents: number; averageCents: number; cancelled: number; cancelledCents: number;
  methods: { method: string; count: number; totalCents: number }[]; products: { code: string; description: string; unit: Unit; qtyMilli: number; totalCents: number }[]; notes: { status: string; count: number }[] };
export type OrderSummary = { id: string; number: string; type: string; status: string; payment: string; totalCents: number; customer: string; command: string; table: string; at: string; note: string };
export type OrderDetail = OrderSummary & { subtotalCents: number; discountCents: number; feeCents: number; deliveryCents: number; paidCents: number; changeCents: number; operator: string; document: string; closedAt: string; cancelledAt: string; cancelReason: string; notes: string; fiscalNumber: string; fiscalMessage: string;
  items: { description: string; quantity: string; unitCents: number; totalCents: number; cancelled: boolean; note: string }[]; payments: { method: string; amountCents: number; changeCents: number; reference: string; status: string }[] };
/** savedAt: sem conexão, são os guardados neste terminal naquela hora. */
export type OrderList = { items: OrderSummary[]; savedAt: string | null };
export type VoidCandidate = { series: number; number: number; kind: "gap" | "note"; saleNumber: number | null; message: string; /** a inutilização é por ano: a faixa não atravessa dois */ year: number };
export type FiscalVoid = { series: number; first: number; last: number; status: "sending" | "done" | "rejected"; protocol: string; message: string; at: string };
/** Como este app foi instalado, e qual arquivo da release o atualiza. */
export type UpdateKind = "win-setup" | "win-zip" | "linux-zip" | "linux-deb";
export type UpdateState = {
  status: "off" | "idle" | "checking" | "current" | "downloading" | "ready" | "installing" | "error";
  /** Versão nova (encontrada, baixando ou pronta). */
  version: string | null;
  message: string;
  /** Versão em uso. */
  installed: string;
  kind: UpdateKind | null;
  /** 0 a 100 enquanto baixa; null sem tamanho conhecido. */
  progress: number | null;
  /** Tela de atualização por cima de tudo (a da abertura do app, e a da instalação). */
  blocking: boolean;
};
export type TefInfo = { provider: string | null; methods: string[]; pending: number };
export type TefPayment = { tefId: string; reference: string };
export type SaleSummary = { id: string; number: number; totalCents: number; at: string; cancelled: boolean; cashOpen: boolean; sent: boolean; note: FiscalStatus | null };
/** Autorização só pela senha do restaurante (a "senha de ações do caixa" do StarChef). */
export type CancelInput = { saleId: string; reason: string; /** Vazia quando a loja cancela sem senha. */ cashPassword: string };
export type CashDetail = { movements: { id: string; kind: "supply" | "withdrawal"; amountCents: number; reason: string; at: string; sent: boolean; approved: boolean }[]; sales: number; salesCents: number;
  /** Abertura com diferença esperando autorização no StarChef. */ openingPending: boolean;
  history: { id: string; openedAt: string; closedAt: string | null; openingCents: number; countedCents: number | null; differenceCents: number | null; status: string; /** abertura deste turno ainda espera autorização no StarChef */ openingPending?: boolean; /** fechamento com diferença esperando autorização */ closingPending?: boolean; /** fundo contado − esperado (último fechamento); null na primeira abertura */ openingDifferenceCents?: number | null }[] };
export type CashDoc = "opening" | "withdrawal" | "supply" | "closing";

export type HardwareSettings = { scale: ScaleSettings | null; barcode: BarcodeSettings; printer: PrinterSettings | null; clipboardSupported: boolean; /** null = sem leitor serial. */ readerConnected: boolean | null };

export interface StarchefBridge {
  app: {
    version(): Promise<string>;
    toggleFullscreen(): Promise<void>;
    /** Liga ou desliga a tela cheia da janela; devolve como estava antes (para voltar ao sair da Balança Rápida). */
    setFullscreen(on: boolean): Promise<boolean>;
    quit(): Promise<void>;
  };
  config: {
    get(): Promise<AppConfig>;
    set(patch: Partial<AppConfig>): Promise<AppConfig>;
  };
  session: {
    current(): Promise<Result<SessionInfo | null>>;
    login(username: string, password: string): Promise<Result<LoginResult>>;
    choose(restaurantId: string): Promise<Result<LoginResult>>;
    logout(): Promise<Result<null>>;
    onChange(fn: (s: SessionInfo | null) => void): () => void;
  };
  catalog: {
    find(code: string): Promise<Result<Product | null>>;
    get(id: string): Promise<Result<Product | null>>;
    search(text: string): Promise<Result<Product[]>>;
    list(q: { text: string; category: string | null; offset: number; limit: number }): Promise<Result<ProductPage>>;
    sync(): Promise<Result<CatalogState>>;
    /** Sincroniza o terminal inteiro: envia a fila e baixa produtos, impressoras, balanças, comandas, mesas, pedidos e clientes. */
    syncAll(): Promise<Result<TerminalSync>>;
    /** O cadastro de agora no StarChef, para editar. Precisa de rede e de "Gerenciar cardápio". */
    editLoad(id: string): Promise<Result<ProductEdit>>;
    /** Salva direto no StarChef. null: o produto saiu da lista daqui (desativado ou fora do balcão). */
    update(id: string, input: ProductEdit): Promise<Result<Product | null>>;
  };
  sales: {
    loadDrafts(): Promise<Result<Drafts>>;
    saveDrafts(drafts: Drafts): Promise<Result<null>>;
    complete(sale: Sale): Promise<Result<CompletedSale>>;
    recent(): Promise<Result<SaleSummary[]>>;
    /** Venda feita aqui, no formato do pedido: vale sem rede e antes do envio. */
    detail(id: string): Promise<Result<OrderDetail>>;
    cancel(input: CancelInput): Promise<Result<null>>;
    /** Venda em andamento descartada: motivo (e liberação, se não for gerente) ficam na auditoria. */
    discarded(saleId: string, reason: string, grant?: string): Promise<Result<null>>;
    /** Usa a liberação de cancelar item (gerente não precisa). */
    itemCancel(grant?: string): Promise<Result<null>>;
  };
  /** Senha do restaurante: confere sem rede e devolve uma liberação de uso único. */
  approval: {
    verify(password: string, purpose: "discount" | "cancel-item" | "cancel-sale" | "cancel-order" | "cash", detail?: string): Promise<Result<string>>;
  };
  cash: {
    current(): Promise<Result<CashSummary | null>>;
    /** Movimentos e vendas do turno aberto e os últimos turnos deste terminal. */
    detail(): Promise<Result<CashDetail>>;
    stations(): Promise<Result<Reference["stations"]>>;
    /** `openingDifferenceCents`: o fundo não confere com o último fechamento (contado − esperado); a abertura espera autorização. */
    open(openingCents: number, stationId: string): Promise<Result<CashSummary & { openingDifferenceCents?: number }>>;
    movement(kind: "withdrawal" | "supply", amountCents: number, reason: string): Promise<Result<CashSummary>>;
    close(countedCents: number): Promise<Result<CashClosing & { sessionId: string }>>;
    /** Sangria/suprimento: grant da senha do restaurante e a justificativa (quando a loja tem senha). */
    movementApproved(kind: "withdrawal" | "supply", amountCents: number, reason: string, approval: { grant?: string; justification: string }): Promise<Result<CashSummary>>;
    /** Divergência de abertura ou fechamento autorizada com a senha do restaurante (sai o comprovante). */
    approve(kind: "opening" | "closing", sessionId: string, grant: string, justification: string): Promise<Result<null>>;
    /** Comprovante do caixa. Sem id: o último deste terminal. */
    print(doc: CashDoc, id?: string): Promise<Result<null>>;
  };
  /** Comandas e mesas: compartilhadas, só online. */
  /** Rede da loja: os outros caixas, conectados ou não. */
  lan: {
    status(): Promise<Result<LanStatus>>;
    /** Sem internet: reserva a comanda para este caixa cobrar (os caixas da loja decidem juntos). */
    reserve(command: string): Promise<Result<{ slot: number; items: number }>>;
    /** Libera a reserva: a deste caixa, ou (`forced`, gerente) a de outro caixa que não responde. */
    release(command: string, forced?: boolean): Promise<Result<null>>;
    /** Gerente: os conflitos do fechamento foram conferidos (tira o aviso da F9). */
    conflictsChecked(): Promise<Result<null>>;
  };
  /** Balança Rápida: a estação desta balança e o lançamento da pesagem na comanda. */
  quickScale: {
    info(): Promise<Result<QuickScaleInfo>>;
    weigh(input: { weighingId: string; code: string; grams: number; tareGrams: number; productId: string; extras?: { productId: string; quantity: number; options: ItemOptions | null }[]; /** comanda automática: o StarChef escolhe */ auto?: boolean }): Promise<Result<{ command: string; duplicate: boolean; printError: string | null }>>;
  };
  commands: {
    list(input: { text?: string; occupied?: boolean }): Promise<Result<Command[]>>;
    find(code: string): Promise<Result<Command>>;
    items(id: string): Promise<Result<{ command: Command; items: CommandItem[] }>>;
    /** offline = guardado aqui para enviar depois. */
    launch(id: string, input: { productId: string; qtyMilli: number; options: ItemOptions | null }): Promise<Result<{ offline: boolean }>>;
    kitchen(id: string): Promise<Result<{ offline: boolean; printed: boolean }>>;
    /** cashPassword: senha do restaurante, quando o StarChef exigir. */
    voidItem(id: string, itemId: string, input: { reason: string; cashPassword: string }): Promise<Result<null>>;
    /** Observação do item ainda não enviado à cozinha. offline = vai pela fila. */
    editNote(id: string, itemId: string, note: string): Promise<Result<{ offline: boolean }>>;
    tables(): Promise<Result<Table[]>>;
    /** Linhas da comanda da pesagem (do restaurante, no StarChef) e os produtos do catálogo para escolher. */
    lines(): Promise<Result<{ lines: CommandLine[]; products: { id: string; name: string }[] }>>;
    /** Grava no restaurante (precisa do StarChef); devolve como ficou guardado. */
    saveLines(lines: CommandLine[]): Promise<Result<CommandLine[]>>;
    /** null desvincula. */
    linkTable(id: string, tableId: string | null): Promise<Result<null>>;
    transferTable(from: string, to: string): Promise<Result<null>>;
  };
  /** Pedido de mesa sem comanda: lançar, pessoas, cozinha e cobrar — também sem internet. */
  tables: {
    open(tableId: string): Promise<Result<TableOrderView>>;
    launch(tableId: string, input: { productId: string; qtyMilli: number; options: ItemOptions | null }): Promise<Result<TableOrderView>>;
    guests(tableId: string, guests: number): Promise<Result<TableOrderView>>;
    note(tableId: string, itemId: string, note: string): Promise<Result<TableOrderView>>;
    /** Antes da cozinha sai na hora; depois vai ao StarChef com o motivo (e a senha, se ele pedir). */
    voidItem(tableId: string, itemId: string, input: { reason: string; cashPassword: string }): Promise<Result<TableOrderView>>;
    kitchen(tableId: string): Promise<Result<{ view: TableOrderView; printed: boolean }>>;
    /** Leva o pedido para a venda do PDV (pagamento). */
    take(tableId: string): Promise<Result<Sale>>;
    /** A venda da mesa volta para a mesa (desistiu do pagamento). */
    giveBack(sale: Sale): Promise<Result<null>>;
    /** Mesa aberta sem consumo: libera. */
    release(tableId: string): Promise<Result<null>>;
  };
  customers: {
    list(input: { text: string; page: number }): Promise<Result<{ items: Customer[]; total: number; /** Sem rede: os clientes guardados neste terminal. */ offline?: boolean }>>;
    create(input: Record<string, string>): Promise<Result<Customer>>;
    get(id: string): Promise<Result<CustomerDetail>>;
    /** Dados e endereço principal. */
    update(id: string, input: Record<string, string>): Promise<Result<CustomerDetail>>;
  };
  /** Cupom de desconto: só online, conferido no StarChef. */
  coupons: {
    suggest(text: string): Promise<Result<CouponSuggestion[]>>;
    /** O cupom conferido contra a venda de agora (aplique com setCoupon). */
    check(code: string, sale: Sale): Promise<Result<Coupon>>;
  };
  kitchen: {
    info(): Promise<Result<{ settings: KitchenSettings; jobs: KitchenJob[]; printers: { name: string; reachable: boolean }[] }>>;
    save(s: KitchenSettings): Promise<Result<null>>;
    reprint(id: string): Promise<Result<null>>;
    /** Manda aos setores o que falta da venda aberta. `queued`: cupons na fila daqui (0 = nenhuma impressora no setor). */
    sendSale(sale: Sale): Promise<Result<{ queued: number }>>;
  };
  /** Pedidos da loja: só leitura, só online. */
  orders: {
    /** saved: só a cópia deste terminal, sem esperar o servidor. */
    list(input: { text?: string; day?: string; pending?: boolean; saved?: boolean }): Promise<Result<OrderList>>;
    get(id: string): Promise<Result<OrderDetail>>;
    /** Pedido ou comanda mudou no StarChef (canal ao vivo): a tela aberta relê. */
    onChange(fn: () => void): () => void;
  };
  /** Visor do cliente (segundo monitor). */
  display: {
    info(): Promise<Result<{ enabled: boolean; monitors: number }>>;
    save(enabled: boolean): Promise<Result<null>>;
    show(s: DisplayState): Promise<Result<null>>;
  };
  update: {
    state(): Promise<UpdateState>;
    /** Botão "Buscar atualização": consulta, baixa (com porcentagem) e instala ao terminar, se nada estiver em andamento. */
    check(): Promise<Result<null>>;
    /** Só com nada em andamento. O app fecha e volta na versão nova. */
    install(): Promise<Result<null>>;
    /** "Pular atualização": para o download e libera o sistema até a próxima abertura. */
    skip(): Promise<Result<null>>;
    onChange(fn: () => void): () => void;
  };
  reports: { get(input: { from: string; to: string }): Promise<Result<Report>> };
  /** Pagamento integrado. Sem fornecedor instalado, `info().provider` é null e o lançamento é manual. */
  tef: {
    info(): Promise<Result<TefInfo>>;
    charge(input: { sale: Sale; method: string; amountCents: number }): Promise<Result<TefPayment>>;
    abort(): Promise<Result<null>>;
    undo(id: string): Promise<Result<null>>;
    onMessage(fn: (text: string) => void): () => void;
  };
  fiscal: {
    /** `deep` = a F8 aberta: certificado no comunicador e notas da nuvem (uma consulta cada). */
    info(deep?: boolean): Promise<Result<FiscalStatusInfo>>;
    /** Venda sem nota para imprimir: emite a NFC-e em contingência agora. */
    contingency(saleId: string): Promise<Result<null>>;
    /** Emite agora (normal, não contingência) a nota da venda que nasceu sem ela; devolve o id da nota. */
    issue(saleId: string): Promise<Result<string>>;
    /** Abre o seletor de arquivo no processo principal; só o NOME volta para a tela. */
    pickCertificate(): Promise<Result<string | null>>;
    save(setup: FiscalSetup): Promise<Result<null>>;
    /** Guarda o endereço e o token do Comunicador Fiscal (token vazio = mantém) e testa a conexão. */
    connect(input: { url: string; token: string }): Promise<Result<FiscalStatusInfo["emitter"]>>;
    /** Escolhe a pasta dos XMLs (abre o seletor) ou, com `clear`, para de gravar. */
    xmlFolder(input?: { clear?: boolean }): Promise<Result<XmlFolder>>;
    retry(documentId: string): Promise<Result<null>>;
    /** Todas as recusadas e bloqueadas, com o cadastro de agora. A que não dá para refazer fica, com o motivo. */
    retryAll(): Promise<Result<FiscalRedoAll>>;
    /** Usa o comunicador que vem no StarChef ("managed") ou outro, pelo endereço e token ("external"). */
    communicatorMode(mode: "managed" | "external"): Promise<Result<FiscalStatusInfo["emitter"]>>;
    /** Fecha e abre de novo o comunicador embutido. */
    repair(): Promise<Result<FiscalStatusInfo["emitter"]>>;
    /** "Revalidar configuração": baixa de novo o cadastro fiscal, confere o A1, o comunicador e a SEFAZ. O que achou. */
    revalidate(): Promise<Result<string[]>>;
    /** Busca agora a versão nova do comunicador embutido (e instala, havendo). */
    communicatorUpdate(): Promise<Result<CommunicatorUpdateState>>;
    /** Baixa (de novo) o A1 do StarChef para o comunicador. Só gerente ou administrador. */
    certificate(): Promise<Result<CertificateSource>>;
    /** As notas deste terminal, em páginas. */
    documents(q: FiscalDocQuery): Promise<Result<FiscalDocPage>>;
    /** Números sem nota desta loja e os pedidos já feitos. */
    voids(): Promise<Result<{ candidates: VoidCandidate[]; voids: FiscalVoid[] }>>;
    voidNumbers(input: { series: number; first: number; last: number; reason: string }): Promise<Result<null>>;
    /** XMLs do mês (AAAA-MM) numa pasta escolhida. null = desistiu. */
    exportXml(month: string): Promise<Result<{ files: number; cancelled: number; missing: number } | null>>;
    onChange(fn: () => void): () => void;
  };
  hardware: {
    settings(): Promise<Result<HardwareSettings>>;
    save(s: { scale: ScaleSettings | null; barcode: BarcodeSettings; printer: PrinterSettings | null }): Promise<Result<HardwareSettings>>;
    ports(): Promise<Result<{ path: string; label: string }[]>>;
    /** Cadastro da loja no StarChef (impressoras e balanças), para copiar. */
    reference(): Promise<Result<Reference>>;
  };
  printer: {
    queues(): Promise<Result<string[]>>;
    /** Impressoras do StarChef da loja (precisa de internet). */
    cloud(): Promise<Result<{ printers: CloudPrinter[]; sectors: Sector[] }>>;
    /** Gerente ou administrador: cria ou altera no StarChef e atualiza este terminal. */
    saveCloud(p: CloudPrinterInput): Promise<Result<CloudPrinter>>;
    test(p: PrinterSettings): Promise<Result<null>>;
    drawer(p: PrinterSettings): Promise<Result<null>>;
    reprint(saleId?: string): Promise<Result<null>>;
    /** Cupom não fiscal da venda, mesmo com nota. */
    receipt(saleId: string): Promise<Result<null>>;
    /** DANFE NFC-e da venda (só com nota autorizada ou em contingência). */
    note(saleId: string): Promise<Result<null>>;
    /** Resposta "sim" ao "Imprimir a NFC-e?": imprime as vias da nota (duas em contingência). */
    /** true = saiu agora; false = sai sozinho quando a nota ficar pronta. */
    /** `saleId` com `docId` vazio: a pergunta que emite (`DanfeQuestion.issue`). */
    askedNote(docId: string, saleId?: string): Promise<Result<boolean>>;
    declinedNote(docId: string, saleId?: string): Promise<Result<null>>;
    onAskNote(fn: (q: DanfeQuestion) => void): () => void;
    onError(fn: (message: string) => void): () => void;
  };
  scale: {
    status(): Promise<Result<{ link: ScaleLink; lastFrame: { raw: string; at: number } | null }>>;
    start(owner: "pdv" | "quick-scale" | "test"): Promise<Result<string>>;
    request(sessionId: string): Promise<Result<boolean>>;
    confirm(sessionId: string): Promise<Result<number>>;
    cancel(sessionId: string): Promise<Result<null>>;
    onWeigh(fn: (e: WeighEvent) => void): () => void;
    onLink(fn: (l: ScaleLink) => void): () => void;
  };
  barcode: {
    /** Diz se a tela de venda pode receber leitura agora (fora de diálogo). */
    setContext(active: boolean): Promise<void>;
    /** Texto copiado, só quando o operador pede. Vazio se não parece um código. */
    readClipboard(): Promise<Result<string>>;
    onClipboard(fn: (code: string) => void): () => void;
    onSerial(fn: (code: string) => void): () => void;
    /** Leitura serial descartada: havia operação aberta. */
    onBlocked(fn: (code: string) => void): () => void;
  };
  sync: {
    counts(): Promise<Result<{ pending: number; blocked: number }>>;
    list(): Promise<Result<SyncItem[]>>;
    /** A F9 em páginas, por data. */
    page(q: SyncQuery): Promise<Result<SyncPage>>;
    /** Venda de caixa já fechado que o StarChef não aceita mais nele: vai no caixa aberto agora. Devolve o que mudou. */
    moveToOpenCash(id: string): Promise<Result<string>>;
    retry(id: string): Promise<Result<null>>;
    /** Todas as pendentes de volta à fila, da mais antiga para a mais nova, e envia. Devolve quantas. */
    retryAll(): Promise<Result<number>>;
    /** Venda recusada porque o produto mudou: refaz com o cadastro de agora mantendo o valor cobrado. Devolve o que mudou. */
    redo(id: string): Promise<Result<string>>;
    /** Fura a vez: vai antes das outras da mesma fila, já. */
    prioritize(id: string): Promise<Result<null>>;
    /** Só lançamento de comanda recusado pelo StarChef. */
    discard(id: string): Promise<Result<null>>;
    now(): Promise<Result<null>>;
    /** Reenvio automático diário (F9 e F8 › Nota fiscal). */
    schedule(): Promise<Result<RetrySchedule>>;
    setSchedule(patch: Partial<Pick<RetrySchedule, "sync" | "fiscal" | "time">>): Promise<Result<RetrySchedule>>;
    onChange(fn: () => void): () => void;
  };
}
