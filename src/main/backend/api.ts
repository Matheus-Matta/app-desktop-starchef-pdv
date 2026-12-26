/**
 * Cliente HTTP do backend StarChef (release/v3.0.0). O token vive só aqui, no processo principal.
 * Contratos: POST /auth/login/ {username,password} → {access,refresh,user}; POST /auth/refresh/ {refresh} (rotaciona);
 * Authorization: Bearer; X-Terminal-Id identifica a instalação (o terminal nasce sozinho no backend).
 */
export type Tokens = { access: string; refresh: string };
export type Fetch = typeof fetch;

/** Sem resposta confiável do servidor: rede, tempo esgotado ou 5xx. É o que permite operar offline. */
export class OfflineError extends Error {
  /** 5xx do servidor; 0 = sem rede. */
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}
/** O servidor respondeu e recusou. Nunca vira operação offline. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code = "") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
/** O refresh foi recusado: a sessão acabou no servidor. */
export class SessionExpired extends Error {}

/** https em qualquer lugar; http só nesta máquina ou na rede local (servidor da loja). */
export function apiUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Endereço do servidor inválido.";
  }
  if (url.username || url.password || url.search || url.hash) return "Endereço do servidor inválido.";
  if (url.protocol === "https:") return null;
  const local = /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(url.hostname);
  return url.protocol === "http:" && local ? null : "Fora da rede local o servidor precisa usar https.";
}

/**
 * Erros reais da v3: {"success":false,"error":{"code":"authentication_failed","message":{"detail":"...","code":"profile_inactive"}}}
 * ou, com texto direto, {"error":{"code":"not_authenticated","message":"..."}}. O código mais interno é o específico.
 */
function messageOf(data: unknown, status: number): { message: string; code: string } {
  const obj = (v: unknown) => (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const root = obj(data), error = obj(root.error), inner = obj(error.message);
  const flat = (x: unknown) => (Array.isArray(x) ? x.filter((y) => typeof y === "string").join(" ") : x);
  const first = (...xs: unknown[]) => xs.map(flat).find((x): x is string => typeof x === "string" && x !== "");
  // Erro dentro de um item ({"items":[{"product":["…"]}]}): o primeiro texto que houver, em vez de só o número do status.
  const deep = (x: unknown, level = 0): string | undefined => {
    if (typeof x === "string") return x.trim() || undefined;
    if (typeof x !== "object" || x === null || level > 6) return undefined;
    for (const [k, v] of Object.entries(x)) { const t = k === "code" || k === "status" ? undefined : deep(v, level + 1); if (t) return t; }
    return undefined;
  };
  return { message: (first(inner.detail, error.message, root.detail, ...Object.values(inner), ...(root.error ? [] : Object.values(root))) ?? deep(data) ?? `O servidor recusou a operação (${status}).`).slice(0, 300),
    code: first(inner.code, error.code, root.code) ?? "" };
}

export class ApiClient {
  private refreshing: Promise<Tokens> | null = null;
  tokens: Tokens | null = null;
  private readonly o: { baseUrl: () => string; installationId: string; onTokens: (t: Tokens) => void; fetch?: Fetch; timeoutMs?: number };
  constructor(o: ApiClient["o"]) { this.o = o; }

  private async send(method: string, path: string, body: unknown, token: string | null, idempotencyKey?: string): Promise<unknown> {
    const problem = apiUrlProblem(this.o.baseUrl());
    if (problem) throw new ApiError(0, problem);
    let response: Response;
    let data: unknown;
    try {
      response = await (this.o.fetch ?? fetch)(`${this.o.baseUrl().replace(/\/+$/, "")}${path}`, {
        method,
        redirect: "error", // o token nunca segue para outro endereço
        headers: { Accept: "application/json", "X-Terminal-Id": this.o.installationId,
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000),
      });
      data = await response.json().catch(() => null);
    } catch {
      throw new OfflineError("Servidor sem resposta.");
    }
    if (response.status >= 500 || response.status === 408) throw new OfflineError(`Servidor indisponível (${response.status}).`, response.status);
    if (!response.ok) {
      const { message, code } = messageOf(data, response.status);
      throw new ApiError(response.status, message, code);
    }
    if (response.status === 204) return {};
    // 200 que não é JSON é portal de Wi-Fi ou proxy, não o backend
    if (typeof data !== "object" || data === null) throw new OfflineError("Resposta inesperada do servidor.");
    return data;
  }

  async login(username: string, password: string): Promise<{ tokens: Tokens; user: Record<string, unknown> }> {
    const d = (await this.send("POST", "/auth/login/", { username, password }, null)) as Record<string, unknown>;
    if (typeof d.access !== "string" || typeof d.refresh !== "string" || typeof d.user !== "object" || d.user === null) {
      throw new OfflineError("Resposta inesperada do servidor.");
    }
    return { tokens: { access: d.access, refresh: d.refresh }, user: d.user as Record<string, unknown> };
  }

  /** Um refresh por vez: o token antigo é invalidado na rotação. */
  private refresh(): Promise<Tokens> {
    return (this.refreshing ??= (async () => {
      const current = this.tokens;
      if (!current) throw new SessionExpired("Entre novamente.");
      try {
        const d = (await this.send("POST", "/auth/refresh/", { refresh: current.refresh }, null)) as Record<string, unknown>;
        if (typeof d.access !== "string") throw new OfflineError("Resposta inesperada do servidor.");
        const next = { access: d.access, refresh: typeof d.refresh === "string" ? d.refresh : current.refresh };
        if (this.tokens === current) { // logout no meio: não ressuscita a sessão
          this.tokens = next;
          this.o.onTokens(next);
        }
        return next;
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) throw new SessionExpired(e.message);
        throw e;
      }
    })().finally(() => { this.refreshing = null; }));
  }

  async request(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<unknown> {
    if (!this.tokens) throw new SessionExpired("Entre novamente.");
    try {
      return await this.send(method, path, body, this.tokens.access, idempotencyKey);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401) throw e;
      return this.send(method, path, body, (await this.refresh()).access, idempotencyKey);
    }
  }

  /** O token para o canal em tempo real (que não passa por `request`). `renew`: o servidor recusou o atual. Sem sessão: null. */
  async accessToken(renew = false): Promise<string | null> {
    if (!this.tokens) return null;
    return renew ? (await this.refresh()).access : this.tokens.access;
  }

  async logout(): Promise<void> {
    const t = this.tokens;
    this.tokens = null;
    if (t) await this.send("POST", "/auth/logout/", { refresh: t.refresh }, t.access).catch(() => undefined);
  }
}
