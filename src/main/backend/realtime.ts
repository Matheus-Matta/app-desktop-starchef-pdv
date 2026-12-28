/**
 * Catálogo ao vivo: o canal do PDV no StarChef (`/ws/pdv/<loja>/`, JWT no cabeçalho) avisa cada cadastro salvo
 * (`model.created|updated|deleted` com o `resource`). Produto, preço, variação, adicional, categoria ou promoção
 * mudou: o catálogo é relido (a lista inteira, como sempre: o preço com promoção só o servidor calcula).
 *
 * O aviso é só um gatilho: perdido um (rede caiu), a volta do canal relê tudo, e a sincronização de 5 em 5 minutos
 * continua valendo. Rajada (importação de cardápio) vira uma releitura só.
 */
export const CATALOG_RESOURCES = new Set([
  "menu.product", "menu.productvariation", "menu.productaddon", "menu.productcategory",
  "promotions.promotion", "promotions.promotionproduct", "promotions.discounttable",
]);
/**
 * O que muda a configuração do PDV: relê tudo (kit da nota, série, cadastros, /pdv/config/), não só os produtos.
 * Perfil fiscal e cadastro fiscal (CRT/Simples, IBS/CBS, ambiente, contingência, perfil incompleto), opções da loja
 * (emissão e impressão da NFC-e, recibo, taxa, troco, layout, Balança Rápida, cancelar sem senha), a senha do
 * restaurante (`restaurants.cashauth`: evento sem a hash), a série deste terminal, impressoras, balanças e formas de
 * pagamento. Os caixas (`payments.cashstation`) ficam de fora: mudam a cada abertura/fechamento em qualquer PDV, e
 * abrir o caixa já relê os cadastros (`refreshReference`).
 */
export const STORE_RESOURCES = new Set([
  "invoices.fiscalprofile", "invoices.fiscalconfig", "invoices.seriedoterminal",
  "restaurants.restaurant", "restaurants.cashauth",
  "printers.printer", "printers.scale", "payments.paymentmethod",
]);
/** Pedido, comanda e mesa mudaram (outro PDV, o StarChef, o garçom): as telas abertas relêem. Nada é baixado aqui. */
export const ORDER_RESOURCES = new Set(["orders.order", "orders.orderitem", "orders.commanditem", "restaurants.command", "restaurants.table"]);
/** Cupom criado, alterado ou usado: a cópia dos cupons entra na próxima carga. */
export const COUPON_RESOURCES = new Set(["promotions.coupon"]);

/** https://host/api/v1 → wss://host/ws/pdv/<loja>/ (o canal fica na origem da API). */
export function pdvSocketUrl(apiUrl: string, restaurantId: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = `/ws/pdv/${encodeURIComponent(restaurantId)}/`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

type Socket = { onopen: (() => void) | null; onmessage: ((e: { data: unknown }) => void) | null; onclose: ((e: { code: number }) => void) | null; onerror: (() => void) | null; send(data: string): void; close(): void };
export type SocketFactory = (url: string, headers: Record<string, string>) => Socket;

export type LiveDeps = {
  url: () => string;
  /** `renew`: o servidor recusou o token (4401). null: sem sessão online, não conecta. */
  token: (renew: boolean) => Promise<string | null>;
  /** Releitura do catálogo; o canal espera ela acabar antes da próxima. */
  refresh: () => Promise<unknown>;
  /** Releitura completa (kit fiscal, opções da loja). Sem ela, vale `refresh`. */
  refreshAll?: () => Promise<unknown>;
  /** Pedidos, comandas ou (`coupons`) cupons mudaram: só avisa; quem baixa é quem chama. */
  orders?: (coupons: boolean) => void;
  /** Relógio (teste). */
  now?: () => number;
  /** O canal abriu (true) ou caiu (false). */
  state?: (up: boolean) => void;
  socket?: SocketFactory;
  /** Espera para juntar a rajada e o intervalo do ping. */
  quietMs?: number; pingMs?: number;
};

const nativeSocket: SocketFactory = (url, headers) =>
  // O WebSocket do Node (undici) aceita cabeçalhos: o token não vai na URL, que acaba em log de proxy.
  new (WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => Socket)(url, { headers });

export class CatalogLive {
  private ws: Socket | null = null;
  private stopped = true;
  private tries = 0;
  private retry: NodeJS.Timeout | null = null;
  private ping: NodeJS.Timeout | null = null;
  private quiet: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private renew = false;
  /** Última renovação pedida por queda sem abrir: no máximo uma a cada 2 min (canal bloqueado no proxy não vira rajada). */
  private renewedAt = -Infinity;
  private now() { return this.d.now?.() ?? Date.now(); }
  private full = false;
  private ordersTimer: NodeJS.Timeout | null = null;
  private connectedOnce = false;
  private coupons = false;
  private readonly d: LiveDeps;

  constructor(d: LiveDeps) { this.d = d; }

  start() {
    this.stop();
    this.stopped = false;
    this.connectedOnce = false;
    void this.connect();
  }

  stop() {
    this.stopped = true;
    for (const t of [this.retry, this.ping, this.quiet, this.ordersTimer]) if (t) clearTimeout(t);
    this.retry = this.ping = this.quiet = this.ordersTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null; try { ws.close(); } catch { /* já fechado */ } }
  }

  private async connect() {
    if (this.stopped) return;
    let token: string | null = null;
    if (this.renew) this.renewedAt = this.now();
    try { token = await this.d.token(this.renew); } catch { token = null; }
    this.renew = false;
    if (this.stopped) return;
    if (!token) return this.later();
    let ws: Socket;
    try { ws = (this.d.socket ?? nativeSocket)(this.d.url(), { Authorization: `Bearer ${token}` }); } catch { return this.later(); }
    this.ws = ws;
    let opened = false, unanswered = 0, openedAt = 0;
    const closed = (code: number) => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      if (this.ws !== ws) return;
      this.ws = null;
      if (opened) this.d.state?.(false);
      // Ficou de pé um tempo: volta a tentar logo. Aceito e derrubado em seguida: a espera continua crescendo (até 1 min).
      if (opened && this.now() - openedAt >= 10_000) this.tries = 0;
      // Token vencido: renova antes de tentar de novo. O StarChef recusa ANTES de aceitar (o Channels responde 403 no
      // aperto de mão), então o 4401 não chega: o cliente só vê 1006. Caiu sem nunca abrir = renova também — senão o
      // canal tentaria para sempre com o token velho (o PDV não faz outra chamada que o renovasse).
      if (code === 4401 || (!opened && this.now() - this.renewedAt >= 120_000)) this.renew = true;
      this.later();
    };
    ws.onopen = () => {
      opened = true;
      // Voltou depois de cair: o que mudou enquanto isso (cadastro fiscal e opções da loja também) não chegou por aqui.
      if (this.connectedOnce) { this.changed(true); this.ordersChanged(true); }
      this.d.state?.(true);
      this.connectedOnce = true;
      openedAt = this.now();
      this.ping = setInterval(() => {
        // O StarChef responde todo ping. Dois sem resposta: a internet caiu sem fechar a conexão (cabo, roteador), e o
        // sistema pode levar minutos para perceber; enquanto isso o caixa se acharia ao vivo com a cópia parada.
        if (unanswered >= 2) {
          ws.onclose = ws.onmessage = null;
          try { ws.close(); } catch { /* já caiu */ }
          return closed(1006);
        }
        unanswered++;
        try { ws.send(JSON.stringify({ event: "ping" })); } catch { /* o onclose cuida */ }
      }, this.d.pingMs ?? 25_000);
      this.ping.unref?.();
    };
    ws.onmessage = (e) => {
      unanswered = 0;
      let m: { event?: unknown; payload?: { resource?: unknown } };
      try { m = JSON.parse(String(e.data)) as typeof m; } catch { return; }
      if (typeof m.event !== "string" || !m.event.startsWith("model.")) return;
      const resource = String(m.payload?.resource ?? "");
      if (CATALOG_RESOURCES.has(resource)) this.changed();
      else if (STORE_RESOURCES.has(resource)) this.changed(true);
      else if (ORDER_RESOURCES.has(resource)) this.ordersChanged();
      else if (COUPON_RESOURCES.has(resource)) this.ordersChanged(true);
    };
    ws.onerror = () => undefined; // o onclose vem logo depois
    ws.onclose = (e) => closed(e.code);
  }

  /** 1 s, 2 s, 4 s... até 1 min. Recusa de loja (4403) também tenta de novo, devagar. */
  private later() {
    if (this.stopped) return;
    const wait = Math.min(60_000, 1000 * 2 ** this.tries++);
    this.retry = setTimeout(() => { this.retry = null; void this.connect(); }, wait);
    this.retry.unref?.();
  }

  /** Rajada de pedidos (uma venda salva o pedido várias vezes) vira um aviso só, logo. */
  private ordersChanged(coupons = false) {
    if (coupons) this.coupons = true;
    if (this.stopped || !this.d.orders || this.ordersTimer) return;
    this.ordersTimer = setTimeout(() => { this.ordersTimer = null; const c = this.coupons; this.coupons = false; this.d.orders?.(c); }, 300);
    this.ordersTimer.unref?.();
  }

  /** Junta a rajada; se uma releitura está em curso, faz mais uma ao fim dela (o aviso pode ser posterior ao que ela leu). */
  private changed(full = false) {
    if (this.stopped) return;
    if (full) this.full = true;
    if (this.running) { this.again = true; return; }
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = setTimeout(() => {
      this.quiet = null;
      this.running = (async () => {
        const all = this.full && !!this.d.refreshAll;
        this.full = false;
        try { await (all ? this.d.refreshAll!() : this.d.refresh()); } catch { /* a próxima tentativa (aviso ou relógio) resolve */ }
      })().finally(() => {
        this.running = null;
        if (this.again) { this.again = false; this.changed(); }
      });
    }, this.d.quietMs ?? 600);
    this.quiet.unref?.();
  }
}
