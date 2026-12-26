/**
 * Quem pode conversar com este caixa na rede da loja: os terminais ATIVOS deste restaurante no StarChef que já
 * mandaram a chave da rede (`/pdv-terminals/`, relatório do terminal). A lista é baixada com internet e guardada
 * neste PC: é com ela que os caixas se reconhecem quando a internet cai. Terminal revogado sai da lista na próxima
 * baixa; o endereço de cada um vem do relatório dele e é atualizado pelo aviso assinado na rede (`node.ts`).
 */
import type { ApiClient } from "../backend/api.ts";
import type { Handle } from "../database/index.ts";
import { nowIso } from "../services/common.ts";

/** `reportedAt`: o último relatório dele ao StarChef (o PC que saiu de uso para de mandar). */
export type Peer = { id: string; name: string; key: string; address: string | null; port: number | null; reportedAt?: string | null };

/** Sem relatório há mais que isto: PC trocado ou reinstalado (virou outro terminal). Não conta mais na maioria. */
export const STALE_MS = 30 * 86_400_000;

const KEY = "lan.peers";
const str = (v: unknown) => (typeof v === "string" ? v : "");
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** Lê a lista do StarChef. Só os desta loja, ativos, com a chave da rede, e nunca este próprio caixa. */
export async function fetchPeers(api: ApiClient, restaurantId: string, self: string): Promise<Peer[]> {
  const out: Peer[] = [];
  for (let page = 1; page <= 5; page++) {
    // `restaurant`: o administrador de uma conta com várias lojas recebia os terminais de todas (e só os 500 primeiros)
    const d = (await api.request("GET", `/pdv-terminals/?restaurant=${encodeURIComponent(restaurantId)}&is_active=true&page_size=100&page=${page}`)) as { results?: unknown; next?: unknown };
    for (const r of (Array.isArray(d.results) ? d.results : []) as Record<string, unknown>[]) {
      const id = str(r.installation_id), key = str(r.lan_public_key), lan = ((r.report as Record<string, unknown> | null)?.lan ?? null) as Record<string, unknown> | null;
      // só os desta loja: terminal sem loja (administrador sem loja fixa) não entra na maioria de loja nenhuma
      if (!id || id === self || !key || Buffer.from(key, "base64").length !== 32 || r.revoked_at || r.restaurant !== restaurantId) continue;
      // PC que saiu de uso sem ser revogado (trocado, reinstalado: virou outro terminal) não segura a maioria da loja
      const reportedAt = str(r.reported_at) || null;
      if (reportedAt && Date.now() - Date.parse(reportedAt) > STALE_MS) continue;
      const address = str(lan?.address), port = Number(lan?.port);
      out.push({ id, name: str(r.name) || `Terminal ${id.slice(0, 8)}`, key, address: PRIVATE.test(address) ? address : null, port: Number.isInteger(port) && port > 1023 && port < 65536 ? port : null, reportedAt });
    }
    if (!d.next) break;
  }
  return out;
}

export function loadPeers(h: Handle): Peer[] {
  const r = h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(KEY) as { v: string } | undefined;
  try { return r ? (JSON.parse(r.v) as Peer[]) : []; } catch { return []; }
}

export function savePeers(h: Handle, peers: Peer[]) {
  if (h.raw.open) h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(KEY, JSON.stringify(peers), nowIso());
}
