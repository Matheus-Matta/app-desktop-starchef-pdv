/**
 * Sessão do operador: login online, login offline, loja e catálogo. Sem Electron (cofre e banco injetados).
 *
 * Política offline: só entra quem já entrou online neste terminal, na mesma loja, há no máximo 7 dias, e SÓ quando o
 * servidor não responde. Recusa do servidor (senha errada, conta inativa) nunca vira login offline.
 */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

import type { CatalogState, LoginResult, SessionInfo } from "../../shared/ipc.ts";
import type { Handle } from "../database/index.ts";
import { audit, DomainError } from "../services/common.ts";
import { adoptSeries, type Csc, fetchKit, fetchTerminalFiscal, saveKit } from "../fiscal/kit.ts";
import { syncCancelled } from "../fiscal/cancelled.ts";
import { ApiClient, ApiError, type Fetch, OfflineError, SessionExpired, type Tokens } from "./api.ts";
import { catalogState, syncCatalog } from "./catalog.ts";
import { CatalogLive, pdvSocketUrl, type SocketFactory } from "./realtime.ts";
import { fetchReference, loadReference, saveReference } from "./reference.ts";
import { cashProof, Grants, type Purpose, verifyDjangoHash } from "../security/approval.ts";

export type Identity = { userId: string; username: string; name: string; accountId: string; accountName: string; restaurantId: string; restaurantName: string; role?: string; superuser?: boolean; /** Códigos do StarChef. Ausente (login antigo): quem decide é o servidor. */ permissions?: string[] };
type OfflineCredential = Identity & { logins: string[]; salt: string; hash: string; lastOnlineAt: number };
export type VaultData = { /** Servidor que deu os tokens: eles nunca vão para outro endereço. */ server?: string; tokens: Tokens | null; identity: Identity | null; offline: OfflineCredential[];
  /** Hash da senha do restaurante, por loja (nunca o texto). Ausente: a loja não tem senha. */ cashAuth?: Record<string, string> };
export const EMPTY_VAULT: VaultData = { tokens: null, identity: null, offline: [] };

export type SessionDeps = {
  apiUrl: () => string; installationId: string;
  vault: { load(): Promise<VaultData>; save(v: VaultData): Promise<void> };
  openStore: (id: Identity) => Handle;
  /**
   * Logo antes de abrir o banco da loja (só quando vai abrir mesmo): o início mostra um aviso se a abertura vai migrar ou
   * conferir o banco, que segura o processo principal. Devolve o que fazer depois de aberto.
   */
  beforeOpen?: (id: Identity) => Promise<(() => void) | void>;
  onChange: (s: SessionInfo | null) => void;
  /** Endereço do servidor da loja, informado pelo StarChef (vazio = só nuvem). */
  onLocalServer?: (url: string) => void;
  /** CSC do cadastro fiscal da loja, para ir em cada pedido ao comunicador (null = o StarChef não tem). */
  onCsc?: (restaurantId: string, csc: Csc | null) => Promise<void>;
  now?: () => number; fetch?: Fetch; syncEveryMs?: number;
  /** Pedidos ou comandas mudaram no StarChef (aviso do canal ao vivo). */
  onOrders?: (coupons: boolean) => void;
  /** Catálogo ao vivo pelo canal do PDV. Desligado nos testes que não o pedem. */
  live?: boolean | SocketFactory;
};

export const OFFLINE_DAYS = 7;
/** De quanto em quanto tempo o PDV ligado renova o prazo do acesso offline (com o StarChef respondendo). */
const TOUCH_MS = 12 * 3_600_000;
const OFFLINE_MS = OFFLINE_DAYS * 86_400_000, CLOCK_SLACK_MS = 10 * 60_000, MAX_TRIES = 5, LOCK_MS = 60_000;

const derive = (password: string, salt: string) =>
  new Promise<Buffer>((ok, no) => scrypt(password, Buffer.from(salt, "hex"), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));
const str = (v: unknown) => (typeof v === "string" ? v : "");
const login_ = (s: string) => s.trim().toLowerCase();

export class SessionService {
  private readonly d: SessionDeps;
  private readonly api: ApiClient;
  private vault: VaultData = EMPTY_VAULT;
  private identity: Identity | null = null;
  private mode: SessionInfo["mode"] = "offline";
  private store: Handle | null = null;
  private pending: { user: Record<string, unknown>; tokens: Tokens; login: string; password: string; options: Map<string, string> } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private liveUp = false;
  private syncing: Promise<CatalogState> | null = null;
  /** De quem é a sincronização em curso: quem entrou depois (outra loja, outro operador) não aproveita a do anterior. */
  private syncingFor: Identity | null = null;
  private products: Promise<void> | null = null;
  private productsFor: Identity | null = null;
  private live: CatalogLive | null = null;
  private probing: NodeJS.Timeout | null = null;
  private asking: Promise<void> | null = null;
  /** A última sincronização completa chegou ao fim (nada cortado por falta de rede). Aberto sem internet: ainda não. */
  private complete = false;
  private fullAt = 0;
  private tries = { n: 0, until: 0 };
  private approvalTries = { n: 0, until: 0 };
  readonly grants: Grants;
  private grantsOwner = "";

  constructor(d: SessionDeps) {
    this.d = d;
    this.grants = new Grants(() => this.now());
    this.api = new ApiClient({ baseUrl: d.apiUrl, installationId: d.installationId, fetch: d.fetch,
      onTokens: (t) => { void this.persist({ ...this.vault, tokens: t }).catch(() => undefined); } });
  }

  private now() { return (this.d.now ?? Date.now)(); }
  private async persist(v: VaultData) {
    this.vault = v;
    await this.d.vault.save(v);
  }

  /** Banco da loja atual. Toda operação de negócio passa por aqui: sem sessão não há banco. */
  handle(): Handle {
    if (!this.store) throw new DomainError("Entre no sistema para continuar.");
    return this.store;
  }
  /** Aprovar desconto sozinho: gerente ou acima (has_role_at_least(user, "manager") no backend). */
  get canDiscount(): boolean { return this.identity?.superuser === true || ["manager", "admin"].includes(this.identity?.role ?? ""); }
  can(...codes: string[]): boolean {
    const p = this.identity?.permissions;
    return p === undefined || this.identity?.superuser === true || p.includes("*") || codes.some((c) => p.includes(c));
  }
  /** Administrador da conta: vê o dinheiro da gaveta (o resto fecha às cegas). */
  get isAdmin(): boolean { return this.identity?.superuser === true || this.identity?.role === "admin"; }
  /** Editar as impressoras do StarChef: gerente ou administrador (o StarChef ainda confere `devices.manage`). */
  get canManageDevices(): boolean { return this.canDiscount || !!this.identity?.permissions?.some((p) => p === "*" || p === "devices.manage"); }
  /** Prova da senha do restaurante para o caixa remoto (null: a loja não tem senha neste terminal). */
  cashProof(remoteCashId: string, nonce: string): string | null {
    const hash = this.identity && this.vault.cashAuth?.[this.identity.restaurantId];
    return hash ? cashProof(hash, remoteCashId, nonce) : null;
  }
  /** A loja tem senha do restaurante (o hash baixado do StarChef). */
  get hasCashPassword(): boolean { return !!this.identity && !!this.vault.cashAuth?.[this.identity.restaurantId]; }
  get operatorName(): string { return this.identity ? this.identity.name || this.identity.username : ""; }
  /** Cancelar item ou venda em andamento: quem não é gerente digita a senha, se a loja tiver uma. */
  get needsPassword(): boolean { return !this.canDiscount && !!this.identity && !!this.vault.cashAuth?.[this.identity.restaurantId]; }
  /** "Cancelar item e pedido sem senha", da loja no StarChef (`/pdv/config/`). Guardado: vale sem rede, como da última vez. */
  get cancelFree(): boolean {
    return (this.store?.raw.prepare("SELECT value FROM settings WHERE key='store.cancel_without_password'").get() as { value: string } | undefined)?.value === "1";
  }
  need(what: string, ...codes: string[]) { if (!this.can(...codes)) throw new DomainError(`Seu usuário não tem permissão para ${what}.`); }
  /** Contexto para as filas, ou null fora de sessão. */
  context() { return this.identity && this.store ? { h: this.store, api: this.api, operatorId: this.identity.userId, restaurantId: this.identity.restaurantId } : null; }
  get operatorId(): string | null { return this.identity?.userId ?? null; }

  info(): SessionInfo | null {
    if (!this.identity || !this.store) return null;
    const { userId, username, name, accountName, restaurantId, restaurantName } = this.identity;
    return { userId, name: name || username, accountName, restaurantId, restaurantName, canDiscount: this.canDiscount, canEditProducts: this.can("menu.manage"), canManageDevices: this.canManageDevices, isAdmin: this.isAdmin, scaleOnly: this.identity?.role === "scale", cashPassword: !!this.vault.cashAuth?.[restaurantId], terminal: this.d.installationId.replace(/-/g, "").slice(-6).toUpperCase(), cancelFree: this.cancelFree, mode: this.mode, catalog: catalogState(this.store), layout: loadReference(this.store).layout ?? "restaurant", live: this.liveUp };
  }

  /** Ao abrir o app: retoma a sessão guardada, dentro da validade offline. */
  async restore(): Promise<SessionInfo | null> {
    this.vault = await this.d.vault.load();
    const { identity, tokens } = this.vault;
    const cred = identity && this.vault.offline.find((c) => c.userId === identity.userId && c.restaurantId === identity.restaurantId);
    if (!identity || !tokens || !cred || !this.withinWindow(cred)) return null;
    this.api.tokens = this.sameServer() ? tokens : null;
    await this.entering(identity, "offline");
    void this.refreshCatalog().catch(() => undefined);
    return this.info();
  }

  private async matches(c: OfflineCredential, password: string) {
    return timingSafeEqual(await derive(password, c.salt), Buffer.from(c.hash, "hex"));
  }

  private sameServer() { return this.vault.server === undefined || this.vault.server === this.d.apiUrl(); }

  private withinWindow(c: OfflineCredential) {
    const age = this.now() - c.lastOnlineAt;
    return age >= -CLOCK_SLACK_MS && age <= OFFLINE_MS; // relógio atrasado não estende o prazo
  }

  /** `enter` com o aviso de `beforeOpen` quando o banco da loja vai abrir agora. */
  private async entering(identity: Identity, mode: SessionInfo["mode"]) {
    const opens = !this.store || this.identity?.restaurantId !== identity.restaurantId;
    const done = opens ? await this.d.beforeOpen?.(identity).catch(() => undefined) : undefined;
    try { this.enter(identity, mode); } finally { done?.(); }
  }

  private enter(identity: Identity, mode: SessionInfo["mode"]) {
    if (this.store && this.identity?.restaurantId !== identity.restaurantId) this.closeStore();
    this.store ??= this.d.openStore(identity);
    // Outra pessoa (ou outra loja) no caixa: as liberações da senha do restaurante eram de quem estava. O mesmo operador
    // entrando de novo (sessão vencida) segue com as dele: o desconto já liberado na venda aberta continua valendo.
    const owner = `${identity.userId}:${identity.restaurantId}`;
    if (this.grantsOwner !== owner) { this.grants.clear(); this.grantsOwner = owner; }
    this.identity = identity;
    this.mode = mode;
    this.complete = false;
    this.fullAt = 0;
    audit(this.store.db, `session.${mode}`, "user", identity.userId, "", identity.userId);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Sem releitura por relógio: o catálogo muda no login, no Sincronizar e pelo canal ao vivo (`syncEveryMs` só em teste).
    if (this.d.syncEveryMs) {
      this.timer = setInterval(() => void this.refreshCatalog().catch(() => undefined), this.d.syncEveryMs);
      this.timer.unref?.(); // não segura o processo aberto
    }
    this.startLive(identity);
    this.d.onChange(this.info());
  }

  /** Preço, produto ou promoção salvo no StarChef chega aqui em segundos (o canal só avisa; quem lê é `refreshProducts`). */
  private startLive(identity: Identity) {
    this.live?.stop();
    this.live = null;
    if (this.probing) clearInterval(this.probing);
    this.probing = null;
    this.liveUp = false;
    if (!this.d.live) return;
    this.live = new CatalogLive({
      url: () => pdvSocketUrl(this.d.apiUrl(), identity.restaurantId),
      token: async (renew) => (this.identity === identity && this.sameServer() ? this.api.accessToken(renew) : null),
      refresh: () => this.refreshProducts(),
      refreshAll: () => this.refreshCatalog(),
      orders: (coupons) => this.d.onOrders?.(coupons),
      state: (up) => { if (this.liveUp !== up) { this.liveUp = up; this.d.onChange(this.info()); if (!up) void this.probe(); } },
      ...(typeof this.d.live === "function" ? { socket: this.d.live } : {}),
    });
    this.live.start();
    this.probing = setInterval(() => { if (!this.liveUp || this.mode === "offline" || this.due() || this.oweFull()) void this.probe(); }, 20_000);
    this.probing.unref?.();
  }

  /**
   * A internet caiu (ou voltou)? Só com o canal ao vivo fora ou o caixa já sem rede: uma pergunta leve ao StarChef. Sem
   * ela o caixa ficava "online" a queda inteira, até alguém apertar Sincronizar, e a comanda não podia ser reservada
   * entre os caixas (lan/). Duas falhas seguidas valem como queda; qualquer resposta do servidor vale como rede.
   */
  private probe(): Promise<void> {
    return (this.asking ??= (async () => {
      const id = this.identity;
      const alive = async () => {
        try { await this.api.request("GET", "/pdv/config/"); if (this.identity === id) await this.touch(); return true; } catch (e) {
          // O StarChef recusou renovar a sessão: o caminho de sempre a marca como vencida (senão a tela seguia "online").
          if (e instanceof SessionExpired && this.api.tokens && this.identity === id) await this.refreshCatalog().catch(() => undefined);
          return !(e instanceof OfflineError);
        }
      };
      if (!id || this.mode === "expired") return;
      if (await alive()) {
        if (this.identity === id && (this.mode === "offline" || this.oweFull())) await this.refreshProducts().catch(() => undefined); // voltou: atualiza e fica online
        return;
      }
      if (this.mode === "offline") return;
      await new Promise((r) => setTimeout(r, 5_000));
      if (this.identity !== id || (await alive())) return;
      if (this.identity === id && this.mode === "online") this.setMode("offline");
    })().finally(() => { this.asking = null; }));
  }

  private credential() { const id = this.identity; return id ? this.vault.offline.find((c) => c.userId === id.userId && c.restaurantId === id.restaurantId) : undefined; }
  private due() { const c = this.credential(); return !!c && Math.abs(this.now() - c.lastOnlineAt) > TOUCH_MS; }
  /**
   * O StarChef respondeu a ESTE operador: os 7 dias do acesso offline contam de agora. Só o login e a sincronização
   * completa renovavam: o PDV ligado há mais de uma semana, sempre online, perdia o acesso offline ao reiniciar sem rede.
   */
  private async touch() {
    const c = this.credential();
    if (!c || !this.due()) return;
    await this.persist({ ...this.vault, offline: this.vault.offline.map((x) => (x === c ? { ...x, lastOnlineAt: this.now() } : x)) }).catch(() => undefined);
  }

  /**
   * Falta a sincronização completa: o PDV abriu sem internet, ou ela caiu no meio. Sem isto o kit fiscal, o CSC, a senha
   * do restaurante e as opções da loja ficavam os de antes até alguém apertar Sincronizar. Com rede, uma a cada 5 min.
   * Completa, ela é refeita a cada hora com o caixa online: a senha cadastrada, ou o "cancelar sem senha" ligado, no meio
   * do dia chega sem ninguém sair do sistema.
   */
  private oweFull() {
    const age = Math.abs(this.now() - this.fullAt);
    return !this.complete ? this.mode === "offline" || age > 5 * 60_000 : this.mode === "online" && age > 3_600_000;
  }

  /** Só o catálogo, sem kit fiscal nem cadastros: é o que o aviso do canal muda. Espera a sincronização completa em curso. */
  refreshProducts(): Promise<void> {
    if (this.products && this.productsFor !== this.identity) return this.products.catch(() => undefined).then(() => this.refreshProducts());
    if (!this.products) this.productsFor = this.identity;
    return (this.products ??= (async () => {
      await this.syncing?.catch(() => undefined);
      const id = this.identity, store = this.store;
      if (!id || !store) return;
      if (this.oweFull()) { await this.refreshCatalog(); return; }
      try {
        await syncCatalog(this.api, store, id.restaurantId);
        if (this.identity === id && this.store === store) {
          this.mode = "online";
          this.d.onChange(this.info());
          await this.touch();
        }
      } catch (e) {
        if (this.identity === id && e instanceof OfflineError) this.setMode("offline");
        throw e;
      }
    })().finally(() => { this.products = null; }));
  }

  private setMode(mode: SessionInfo["mode"]) {
    if (this.mode === mode || !this.identity) return;
    this.mode = mode;
    this.d.onChange(this.info());
  }

  async login(rawLogin: string, password: string): Promise<LoginResult> {
    const login = login_(String(rawLogin));
    if (!login || !password) throw new DomainError("Informe usuário e senha.");
    this.pending = null;
    let answer: Awaited<ReturnType<ApiClient["login"]>>;
    try {
      answer = await this.api.login(login.includes("@") ? login : String(rawLogin).trim(), String(password));
    } catch (e) {
      if (e instanceof OfflineError) return this.loginOffline(login, String(password));
      if (e instanceof ApiError) {
        // O servidor recusou uma senha que aqui ainda valia: senha trocada ou acesso cortado (usuário desativado responde
        // igual a senha errada). O acesso offline acaba. Senha simplesmente errada não corta o de ninguém.
        if (e.status === 401 || e.status === 403) {
          const dead: OfflineCredential[] = [];
          for (const c of this.vault.offline) if (c.logins.includes(login) && (await this.matches(c, String(password)))) dead.push(c);
          if (dead.length > 0) await this.revoke((c) => dead.includes(c));
        }
        throw new DomainError(e.status === 401 && e.code === "authentication_failed" ? "Usuário ou senha incorretos." : e.message);
      }
      throw e;
    }
    const { user, tokens } = answer;
    if (str(user.restaurant_id)) {
      return this.finishOnline(user, tokens, login, String(password), str(user.restaurant_id), str(user.restaurant_name));
    }
    // Administrador da conta: escolhe a loja.
    this.api.tokens = tokens;
    const list = (await this.api.request("GET", "/restaurants/?page_size=100").catch((e: unknown) => {
      throw e instanceof ApiError || e instanceof OfflineError ? new DomainError(e.message) : e;
    })) as Record<string, unknown>;
    const options = new Map<string, string>();
    for (const r of (Array.isArray(list.results) ? list.results : []) as Record<string, unknown>[]) {
      if (str(r.id)) options.set(str(r.id), str(r.trade_name) || "Loja sem nome");
    }
    if (options.size === 0) throw new DomainError("Seu usuário não tem acesso a nenhuma loja.");
    if (options.size === 1) {
      const [id, name] = [...options][0]!;
      return this.finishOnline(user, tokens, login, String(password), id, name);
    }
    this.pending = { user, tokens, login, password: String(password), options };
    return { status: "choose", restaurants: [...options].map(([id, name]) => ({ id, name })) };
  }

  async choose(restaurantId: string): Promise<LoginResult> {
    const p = this.pending;
    const name = p?.options.get(String(restaurantId));
    if (!p || name === undefined) throw new DomainError("Loja não autorizada. Entre novamente.");
    this.pending = null;
    return this.finishOnline(p.user, p.tokens, p.login, p.password, String(restaurantId), name);
  }

  private async finishOnline(user: Record<string, unknown>, tokens: Tokens, login: string, password: string, restaurantId: string, restaurantName: string): Promise<LoginResult> {
    const identity: Identity = { userId: str(user.id), username: str(user.username), name: str(user.name), accountId: str(user.account_id), accountName: str(user.account_name), restaurantId, restaurantName, role: str(user.profile_type), superuser: user.is_superuser === true,
      ...(Array.isArray(user.permissions) ? { permissions: user.permissions.filter((p): p is string => typeof p === "string") } : {}) };
    if (!identity.userId || !identity.accountId) throw new DomainError("Resposta inesperada do servidor.");
    const salt = randomBytes(16).toString("hex");
    const hash = (await derive(password, salt)).toString("hex");
    const logins = [...new Set([login, login_(identity.username), login_(str(user.email))].filter(Boolean))];
    const others = this.vault.offline.filter((c) => !(c.userId === identity.userId && c.restaurantId === restaurantId));
    this.api.tokens = tokens;
    await this.persist({ server: this.d.apiUrl(), tokens, identity, offline: [...others, { ...identity, logins, salt, hash, lastOnlineAt: this.now() }] });
    this.tries = { n: 0, until: 0 };
    await this.entering(identity, "online");
    // Falhou o catálogo: a sessão vale, e a tela avisa que não há produtos (ou usa a cópia anterior).
    await this.refreshCatalog().catch(() => undefined);
    return { status: "ok", session: this.info()! };
  }

  private async loginOffline(login: string, password: string): Promise<LoginResult> {
    if (this.now() < this.tries.until) throw new DomainError("Muitas tentativas. Aguarde um minuto.");
    const candidates = this.vault.offline.filter((c) => c.logins.includes(login));
    if (candidates.length === 0) throw new DomainError("Servidor sem resposta. O primeiro acesso neste terminal precisa de conexão.");
    const matches: OfflineCredential[] = [];
    for (const c of candidates) if (await this.matches(c, password)) matches.push(c);
    if (matches.length === 0) {
      this.tries.n += 1;
      if (this.tries.n >= MAX_TRIES) this.tries = { n: 0, until: this.now() + LOCK_MS };
      throw new DomainError("Usuário ou senha incorretos.");
    }
    const usable = matches.filter((c) => this.withinWindow(c)).sort((a, b) => b.lastOnlineAt - a.lastOnlineAt)[0];
    if (!usable) throw new DomainError(`O acesso offline vale ${OFFLINE_DAYS} dias. Conecte este terminal e entre de novo.`);
    this.tries = { n: 0, until: 0 };
    const { logins: _l, salt: _s, hash: _h, lastOnlineAt: _a, ...identity } = usable;
    // O token guardado só serve se for DESTE usuário: um operador nunca usa a sessão de outro.
    const same = this.sameServer() && this.vault.identity?.userId === identity.userId && this.vault.identity.restaurantId === identity.restaurantId;
    this.api.tokens = same ? this.vault.tokens : null;
    await this.persist({ ...this.vault, identity, tokens: this.api.tokens });
    await this.entering(identity, "offline");
    return { status: "ok", session: this.info()! };
  }

  private async revoke(match: (c: OfflineCredential) => boolean) {
    await this.persist({ ...this.vault, offline: this.vault.offline.filter((c) => !match(c)) });
  }

  /** Baixa o hash da senha do restaurante. Sem permissão ou sem rede: fica o guardado. */
  /** true: o StarChef respondeu (com ou sem senha cadastrada). */
  async refreshCashAuth(onCut?: () => void): Promise<boolean> {
    const id = this.identity;
    if (!id) return false;
    const d = (await this.api.request("GET", `/restaurants/${id.restaurantId}/cash-auth/`).catch((e: unknown) => {
      if (e instanceof OfflineError) onCut?.();
      if (e instanceof ApiError || e instanceof OfflineError || e instanceof SessionExpired) return null;
      throw e;
    })) as Record<string, unknown> | null;
    if (!d || this.identity !== id) return false;
    const all = { ...this.vault.cashAuth };
    const hash = str(d.password_hash);
    if (d.algorithm === "pbkdf2_sha256" && hash) all[id.restaurantId] = hash; else delete all[id.restaurantId];
    if (all[id.restaurantId] === this.vault.cashAuth?.[id.restaurantId]) return true;
    await this.persist({ ...this.vault, cashAuth: all });
    if (this.identity === id && this.store) this.d.onChange(this.info());
    return true;
  }

  /** Confere a senha do restaurante (sem rede) e devolve uma liberação de uso único para `purpose`. */
  async approve(password: string, purpose: Purpose, detail = ""): Promise<string> {
    const id = this.identity;
    if (!id || !this.store) throw new DomainError("Entre no sistema para continuar.");
    if (this.now() < this.approvalTries.until) throw new DomainError("Muitas tentativas. Espere um minuto.");
    const hash = this.vault.cashAuth?.[id.restaurantId];
    if (!hash) throw new DomainError("Esta loja não tem senha do restaurante no StarChef (ou ela ainda não chegou a este terminal). Cadastre no StarChef ou entre com um gerente.");
    if (!(await verifyDjangoHash(String(password ?? ""), hash))) {
      this.approvalTries.n++;
      if (this.approvalTries.n >= MAX_TRIES) this.approvalTries = { n: 0, until: this.now() + LOCK_MS };
      audit(this.store.db, "approval.refused", null, null, purpose, id.userId);
      throw new DomainError("Senha do restaurante incorreta.");
    }
    this.approvalTries = { n: 0, until: 0 };
    audit(this.store.db, "approval.granted", null, null, `${purpose} ${detail}`.trim().slice(0, 150), id.userId);
    return this.grants.issue(purpose, String(password));
  }

  /** Espera a sincronização em andamento (login, retomada da sessão), sem falhar: quem lê os cadastros logo depois não pega a cópia de antes. */
  async synced(): Promise<void> {
    await this.syncing?.catch(() => undefined);
  }

  /**
   * Só os cadastros (caixas e quem está com cada um), sem o catálogo: para abrir o caixa com o estado de agora.
   * Sem rede ou sem resposta: vale a cópia guardada.
   */
  async refreshReference(): Promise<void> {
    const id = this.identity, store = this.store;
    if (!id || !store || this.mode !== "online") return;
    const reference = await fetchReference(this.api, id.restaurantId, id.userId, this.d.installationId).catch((e: unknown) => {
      if (e instanceof ApiError || e instanceof OfflineError) return undefined;
      throw e;
    });
    if (reference && this.identity === id && this.store === store) saveReference(store, reference);
  }

  /** Uma sincronização por vez. Também é o termômetro da conexão. */
  refreshCatalog(): Promise<CatalogState> {
    // A do operador (ou da loja) anterior ainda corre: espera e faz a deste, senão ele entraria sem catálogo.
    if (this.syncing && this.syncingFor !== this.identity) return this.syncing.then(() => undefined, () => undefined).then(() => this.refreshCatalog());
    if (!this.syncing) this.syncingFor = this.identity;
    return (this.syncing ??= (async () => {
      const id = this.identity, store = this.store;
      if (!id || !store) throw new DomainError("Entre no sistema para continuar.");
      const current = () => this.identity === id && this.store === store;
      // A rede caiu no meio: o que faltou vem na próxima (`oweFull`). Recusa do StarChef (sem permissão) não é falta.
      let cut = false;
      const lost = (e: unknown) => { if (e instanceof OfflineError) cut = true; return e instanceof ApiError || e instanceof OfflineError; };
      this.fullAt = this.now();
      try {
        const state = await syncCatalog(this.api, store, id.restaurantId);
        // Sem permissão ou sem resposta: vale o kit guardado. Só um retrato completo substitui o anterior.
        const kit = await fetchKit(this.api, id.restaurantId).catch((e: unknown) => {
          if (lost(e)) return undefined;
          throw e;
        });
        if (kit !== undefined && current()) saveKit(store, kit);
        // O CSC vem por rota própria (é segredo): StarChef antigo, sem a rota, não muda o guardado.
        // A série deste terminal vem no mesmo pedido (o StarChef distribui): adotada aqui, a numeração segue nela.
        const mine = Number((JSON.parse((store.raw.prepare("SELECT value FROM settings WHERE key='fiscal.terminal'").get() as { value: string } | undefined)?.value ?? "{}") as { series?: unknown }).series) || 0;
        const terminal = kit?.configId ? await fetchTerminalFiscal(this.api, kit.configId, mine).catch((e: unknown) => {
          if (lost(e)) return undefined;
          throw e;
        }) : undefined;
        const csc = terminal?.csc;
        if (terminal !== undefined && current()) await this.d.onCsc?.(id.restaurantId, terminal.csc).catch(() => undefined);
        if (terminal?.series && kit && current()) adoptSeries(store, kit.environment, terminal.series);
        // Notas deste terminal canceladas no StarChef (web, outro PDV): uma consulta, só havendo nota autorizada aqui.
        if (current()) await syncCancelled(this.api, store, Date.now(), id.restaurantId).catch((e: unknown) => void lost(e));
        // Sem rede não se sabe nada; com resposta, guarda se o StarChef entregou o CSC (a F8 diz o porquê quando não).
        if (kit?.configId && this.mode === "online" && current()) {
          store.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.csc.route',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
            .run(csc === undefined ? "missing" : "ok", new Date().toISOString());
        }
        const reference = await fetchReference(this.api, id.restaurantId, id.userId, this.d.installationId).catch((e: unknown) => {
          if (lost(e)) return undefined;
          throw e;
        });
        if (reference && current()) saveReference(store, reference);
        if (current()) await this.refreshCashAuth(() => { cut = true; });
        const pdv = (await this.api.request("GET", "/pdv/config/").catch((e: unknown) => {
          if (lost(e)) return null;
          throw e;
        })) as Record<string, unknown> | null;
        // administrador sem loja no perfil recebe restaurant nulo: não diz nada sobre esta
        if (pdv?.restaurant === id.restaurantId && current()) this.d.onLocalServer?.(str(pdv.ip_server_local));
        // "Cancelar sem senha" da loja escolhida: o administrador sem loja fixa lê do cadastro dela (o mesmo campo), senão
        // a opção da loja nunca valia no caixa dele.
        const shop = pdv?.restaurant === id.restaurantId ? pdv : pdv ? ((await this.api.request("GET", `/restaurants/${id.restaurantId}/`).catch((e: unknown) => { lost(e); return null; })) as Record<string, unknown> | null) : null;
        if (shop && current()) {
          // StarChef anterior (sem o campo): pede senha, como sempre.
          store.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('store.cancel_without_password',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
            .run(shop.cancel_without_password === true ? "1" : "0", new Date().toISOString());
        }
        if (current()) {
          await this.persist({ ...this.vault, offline: this.vault.offline.map((c) => (c.userId === id.userId && c.restaurantId === id.restaurantId ? { ...c, lastOnlineAt: this.now() } : c)) });
          this.mode = "online";
          this.complete = !cut;
          this.d.onChange(this.info());
        }
        return state;
      } catch (e) {
        if (current()) {
          if (e instanceof OfflineError) { this.complete = false; this.setMode("offline"); }
          else if (e instanceof SessionExpired) {
            // Recusado pelo servidor (revogado ou vencido): a venda aberta continua, mas o próximo acesso exige login online.
            if (this.api.tokens) await this.revoke((c) => c.userId === id.userId);
            this.setMode("expired");
          }
        }
        if (e instanceof OfflineError || e instanceof ApiError || e instanceof SessionExpired) throw new DomainError(e.message);
        throw e;
      }
    })().finally(() => { this.syncing = null; }));
  }

  async logout() {
    const id = this.identity;
    this.identity = null;
    this.pending = null;
    if (id && this.store) audit(this.store.db, "session.logout", "user", id.userId, "", id.userId);
    this.closeStore();
    await this.persist({ ...this.vault, tokens: null, identity: null });
    void this.api.logout();
    this.d.onChange(null);
  }

  closeStore() {
    this.live?.stop();
    this.live = null;
    if (this.probing) clearInterval(this.probing);
    this.probing = null;
    this.liveUp = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.store?.raw.close();
    this.store = null;
  }
}
