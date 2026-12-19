/**
 * O Comunicador Fiscal (app-fiscal-acbr, modo local) é um programa à parte, aberto e deixado aberto neste PC, como no
 * STARRP. Aqui só se fala com ele: `http://127.0.0.1:8030` (ou outra porta deste PC), JSON comum e o token da tela
 * "Acesso" dele no `Authorization: Bearer`. Endereço e token ficam cifrados no cofre do Windows; a tela só sabe SE há token.
 * Só endereços deste computador: o certificado A1 e o CSC vão para ele ao salvar.
 */
export type Answer = {
  status: number; data: Record<string, unknown>;
  /** false = não há decisão fiscal confiável: depois de um envio, é "incerto". */
  trusted: boolean;
  /** true = o pedido certamente não chegou ao comunicador. */
  notSent: boolean;
};
/** `version`: a do pacote do comunicador (v1.3.3+; antes, ausente). */
export type Health = { ok: boolean; engine: string; message: string; version?: string };
export interface FiscalTransport {
  call(path: string, body: Record<string, unknown>): Promise<Answer>;
  /** `cached`: vale a última conferência (de até 15 s), sem chamada nova. */
  health(cached?: boolean): Promise<Health>;
}

export type Connection = { url: string; token: string };
export const DEFAULT_URL = "http://127.0.0.1:8030";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const UNTRUSTED = new Set([401, 403, 404, 413, 429]);
/** Sem conexão nenhuma: o pedido não saiu daqui. */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH"]);

export const CLOSED = "O Comunicador Fiscal não está aberto neste computador. Abra o Comunicador Fiscal e deixe-o aberto.";
export const NO_TOKEN = "Falta o token do Comunicador Fiscal (tela Acesso dele) em F8 › Nota fiscal.";
export const BAD_TOKEN = "O Comunicador Fiscal recusou o token. Copie de novo o token da tela Acesso dele.";

/** Normaliza o endereço; erro em texto para o operador. */
export function normalizeUrl(value: string): string {
  const text = value.trim().replace(/\/+$/, "") || DEFAULT_URL;
  let url: URL;
  try { url = new URL(text); } catch { throw new Error("Endereço do comunicador inválido (ex.: http://127.0.0.1:8030)."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("O endereço do comunicador começa com http://.");
  if (!LOOPBACK.has(url.hostname)) throw new Error("O Comunicador Fiscal precisa estar neste computador (127.0.0.1 ou localhost).");
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("Informe só o endereço e a porta (ex.: http://127.0.0.1:8030).");
  return `${url.protocol}//${url.host}`;
}

export class ExternalCommunicator implements FiscalTransport {
  private readonly access: () => Connection | null;
  private readonly timeoutMs: number;
  constructor(access: () => Connection | null, timeoutMs = 75_000) { this.access = access; this.timeoutMs = timeoutMs; }

  async call(path: string, body: Record<string, unknown>): Promise<Answer> {
    const c = this.access();
    if (!c?.token) return { status: 0, data: { mensagem: NO_TOKEN }, trusted: false, notSent: true };
    let response: Response;
    try {
      response = await fetch(`${c.url}${path}`, { method: "POST", redirect: "error", headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      const code = String((e as { cause?: { code?: string } }).cause?.code ?? "");
      return { status: 0, data: { mensagem: NOT_SENT.has(code) ? CLOSED : "O Comunicador Fiscal não respondeu." }, trusted: false, notSent: NOT_SENT.has(code) };
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 401) data.mensagem = BAD_TOKEN;
    const fiscal = "situacao" in data || "erro" in data || (response.ok && Object.keys(data).length > 0);
    return { status: response.status, data, trusted: !UNTRUSTED.has(response.status) && fiscal && data.erro !== "sigilo", notSent: false };
  }

  private last: { at: number; key: string; value: Health } | null = null;

  /** Aberto, com a ACBrLib carregada e aceitando o token. `cached`: a última conferência serve (o status da tela). */
  async health(cached = false): Promise<Health> {
    const c = this.access(), key = `${c?.url ?? ""}|${c?.token ?? ""}`;
    if (cached && this.last && this.last.key === key && Date.now() - this.last.at < 15_000) return this.last.value;
    const value = await this.check(c);
    this.last = { at: Date.now(), key, value };
    return value;
  }

  private async check(c: Connection | null): Promise<Health> {
    const url = c?.url ?? DEFAULT_URL;
    let d: Record<string, unknown>;
    try {
      // Com o token: o comunicador novo confere na mesma chamada (`token`). Uma ida e volta, não duas.
      const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000), ...(c?.token ? { headers: { Authorization: `Bearer ${c.token}` } } : {}) });
      d = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok || d.ok === false) return { ok: false, engine: String(d.motor ?? ""), message: String(d.mensagem ?? `O Comunicador Fiscal respondeu ${r.status}.`) };
    } catch {
      return { ok: false, engine: "", message: CLOSED };
    }
    if (d.modo !== undefined && d.modo !== "local") return { ok: false, engine: "", message: "O comunicador neste endereço não está no modo local (Comunicador Fiscal desktop)." };
    const engine = String(d.motor ?? "");
    if (!c?.token) return { ok: false, engine, message: NO_TOKEN };
    if (d.token === "ok") return { ok: true, engine, message: "", ...(typeof d.versao === "string" ? { version: d.versao } : {}) };
    if (d.token === "invalido") return { ok: false, engine, message: BAD_TOKEN };
    if (d.token === "bloqueado") return { ok: false, engine, message: "O Comunicador Fiscal bloqueou este computador por token errado. Espere alguns minutos e confira o token." };
    // Comunicador anterior à v1.3.0: confere o token numa segunda chamada, como antes.
    const a = await this.call("/v1/config/ler", {});
    if (a.status === 401) return { ok: false, engine, message: BAD_TOKEN };
    if (a.status !== 200) return { ok: false, engine, message: String(a.data.mensagem ?? a.data.detail ?? `O Comunicador Fiscal respondeu ${a.status}.`) };
    return { ok: true, engine, message: "" };
  }
}
