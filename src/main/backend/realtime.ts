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
  private connectedOnce = false;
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
    for (const t of [this.retry, this.ping, this.quiet]) if (t) clearTimeout(t);
    this.retry = this.ping = this.quiet = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null; try { ws.close(); } catch { /* já fechado */ } }
  }

  private async connect() {
    if (this.stopped) return;
    let token: string | null = null;
    try { token = await this.d.token(this.renew); } catch { token = null; }
    this.renew = false;
    if (this.stopped) return;
    if (!token) return this.later();
    let ws: Socket;
    try { ws = (this.d.socket ?? nativeSocket)(this.d.url(), { Authorization: `Bearer ${token}` }); } catch { return this.later(); }
    this.ws = ws;
    ws.onopen = () => {
      // Voltou depois de cair: o que mudou enquanto isso não chegou por aqui.
      if (this.connectedOnce) this.changed();
      this.connectedOnce = true;
      this.tries = 0;
      this.ping = setInterval(() => { try { ws.send(JSON.stringify({ event: "ping" })); } catch { /* o onclose cuida */ } }, this.d.pingMs ?? 25_000);
      this.ping.unref?.();
    };
    ws.onmessage = (e) => {
      let m: { event?: unknown; payload?: { resource?: unknown } };
      try { m = JSON.parse(String(e.data)) as typeof m; } catch { return; }
      if (typeof m.event === "string" && m.event.startsWith("model.") && CATALOG_RESOURCES.has(String(m.payload?.resource ?? ""))) this.changed();
    };
    ws.onerror = () => undefined; // o onclose vem logo depois
    ws.onclose = (e) => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      if (this.ws !== ws) return;
      this.ws = null;
      if (e.code === 4401) this.renew = true; // token vencido: renova antes de tentar de novo
      this.later();
    };
  }

  /** 1 s, 2 s, 4 s... até 1 min. Recusa de loja (4403) também tenta de novo, devagar. */
  private later() {
    if (this.stopped) return;
    const wait = Math.min(60_000, 1000 * 2 ** this.tries++);
    this.retry = setTimeout(() => { this.retry = null; void this.connect(); }, wait);
    this.retry.unref?.();
  }

  /** Junta a rajada; se uma releitura está em curso, faz mais uma ao fim dela (o aviso pode ser posterior ao que ela leu). */
  private changed() {
    if (this.stopped) return;
    if (this.running) { this.again = true; return; }
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = setTimeout(() => {
      this.quiet = null;
      this.running = (async () => {
        try { await this.d.refresh(); } catch { /* a próxima tentativa (aviso ou relógio) resolve */ }
      })().finally(() => {
        this.running = null;
        if (this.again) { this.again = false; this.changed(); }
      });
    }, this.d.quietMs ?? 1500);
    this.quiet.unref?.();
  }
}
