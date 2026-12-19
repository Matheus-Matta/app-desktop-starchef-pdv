/**
 * O terminal conta ao StarChef o que está valendo nele (`POST /pdv-terminals/report/`, StarChef 3.2.21+; doc 10,
 * seção 9): versões do PDV e do Comunicador Fiscal, a revisão das regras da loja que aplicou (o `updated_at` do
 * restaurante e da configuração fiscal baixados), quem emite a nota aqui, a validade do A1, o que falta enviar e o
 * motivo de algum bloqueio. A tela de terminais do StarChef compara com o cadastro de agora e diz se está em dia.
 * Vai junto a chave pública da rede local e o endereço deste PC na loja (`lan/`): é por eles que os colegas o acham.
 *
 * Ao entrar, ao sincronizar e a cada 15 minutos, com rede. StarChef anterior (sem a rota): nada acontece. Nunca leva
 * segredo: nem A1, nem senha, nem CSC, nem token.
 */
import type { ApiClient } from "./api.ts";
import { ApiError, OfflineError } from "./api.ts";

export type ReportInput = {
  /** A loja que este caixa está operando (o StarChef grava no terminal: é por ela que os colegas o acham). */
  restaurant?: string | null;
  appVersion: string;
  communicatorVersion: string | null;
  restaurantRevision: string | null;
  fiscalRevision: string | null;
  emission: "terminal" | "cloud" | "none";
  certificateUntil: string | null;
  pending: number;
  blocked: number;
  lan: { publicKey: string; address: string | null; port: number | null } | null;
};

/** O corpo do relatório: só o que a tela de terminais mostra. */
export function reportBody(i: ReportInput): Record<string, unknown> {
  return {
    ...(i.restaurant ? { restaurant: i.restaurant } : {}),
    app_version: i.appVersion,
    ...(i.communicatorVersion ? { communicator_version: i.communicatorVersion } : {}),
    ...(i.restaurantRevision ? { restaurant_rules: i.restaurantRevision } : {}),
    ...(i.fiscalRevision ? { fiscal_rules: i.fiscalRevision } : {}),
    emission: i.emission,
    ...(i.certificateUntil ? { certificate_until: i.certificateUntil } : {}),
    pending: Math.max(0, Math.trunc(i.pending)),
    ...(i.blocked > 0 ? { blocked_reason: `${i.blocked} ${i.blocked === 1 ? "envio recusado" : "envios recusados"} pelo StarChef esperando alguém (F9).` } : {}),
    ...(i.lan ? { lan_public_key: i.lan.publicKey, ...(i.lan.address && i.lan.port ? { lan_address: i.lan.address, lan_port: i.lan.port } : {}) } : {}),
  };
}

/**
 * Envia. false = StarChef sem a rota (anterior), sem rede ou recusado: fica para a próxima. "needs_manager" = o
 * StarChef não aceitou a chave da rede NOVA deste caixa (reinstalado): só com um gerente logado nele.
 */
export async function sendReport(api: ApiClient, body: Record<string, unknown>): Promise<boolean | "needs_manager" | "revoked"> {
  try {
    const r = (await api.request("POST", "/pdv-terminals/report/", body, undefined)) as { lan_key?: unknown } | null;
    return r?.lan_key === "precisa_gerente" ? "needs_manager" : true;
  } catch (e) {
    // revogado no StarChef: o caixa se desativa (fiscal/service.ts › deactivate)
    if (e instanceof ApiError && e.status === 403 && /revogad/i.test(e.message)) return "revoked";
    if (e instanceof ApiError || e instanceof OfflineError) return false;
    throw e;
  }
}
