/**
 * O certificado A1 vem do StarChef, não do pendrive de cada caixa. O cadastro fiscal do restaurante já guarda o A1 e a
 * senha (é com eles que a nota da nuvem é assinada); `GET /fiscal/config/{id}/desktop-certificate/` (StarChef 3.2.21+)
 * os entrega a gerente ou administrador da loja, e este PC os passa direto ao Comunicador Fiscal dele
 * (`/v1/config/emitente`), que guarda cifrado. O PDV não grava o arquivo nem a senha: aqui fica só a impressão digital
 * (SHA-256), a validade e quando chegou, para perguntar depois "mudou?" sem tirar outra cópia.
 *
 * Quando: ao entrar um gerente neste caixa (o operador de caixa não exporta o A1), quando o comunicador sobe sem o
 * emitente (reinstalado, pasta apagada) e a cada 15 min enquanto o gerente estiver logado — a renovação do A1 no
 * StarChef chega sozinha. Só no caixa que emite (F8 › "Emitir pelo Comunicador local"): terminal que não emite não
 * recebe material de assinatura.
 */
import type { ApiClient } from "../backend/api.ts";
import { ApiError, OfflineError } from "../backend/api.ts";
import type { Handle } from "../database/index.ts";
import { audit, nowIso, type Q } from "../services/common.ts";
import type { FiscalTransport } from "./communicator.ts";
import { cleanCnpj, loadKit } from "./kit.ts";

const KEY = "fiscal.certificate";

export type CertificateState = {
  status: "ok" | "needs_manager" | "not_configured" | "old_server" | "refused" | "unknown";
  message: string;
  sha256: string | null;
  until: string | null;
  at: string | null;
};
const EMPTY: CertificateState = { status: "unknown", message: "", sha256: null, until: null, at: null };

export function certificateState(h: Handle): CertificateState {
  const row = h.raw.prepare("SELECT value FROM settings WHERE key=?").get(KEY) as { value: string } | undefined;
  if (!row) return { ...EMPTY };
  try { return { ...EMPTY, ...(JSON.parse(row.value) as Partial<CertificateState>) }; } catch { return { ...EMPTY }; }
}

function save(h: Handle, s: CertificateState): CertificateState {
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(KEY, JSON.stringify(s), nowIso());
  return s;
}


/** O comunicador já tem o A1 deste emitente? (não volta segredo: só se existe e a validade) */
async function stored(transport: FiscalTransport, cnpj: string): Promise<{ present: boolean; until: string | null } | null> {
  const a = await transport.call("/v1/config/ler", {});
  if (a.status !== 200) return null;
  const list = (Array.isArray(a.data.emitentes) ? a.data.emitentes : []) as { cnpj?: unknown; certificado?: Record<string, unknown> }[];
  const e = list.find((x) => cleanCnpj(x.cnpj) === cleanCnpj(cnpj)); // CNPJ de 2026 tem letras: não só os dígitos
  return { present: e?.certificado?.presente === true, until: typeof e?.certificado?.vence_em === "string" ? e.certificado.vence_em : null };
}

export type ProvisionInput = {
  h: Handle; api: ApiClient; transport: FiscalTransport;
  /** Gerente ou administrador logado: só ele baixa o A1. */
  manager: boolean;
  operatorId: string | null;
  /** Baixa de novo mesmo que pareça igual (botão da F8). */
  force?: boolean;
};

/**
 * Confere e, se preciso, baixa o A1 do StarChef para o comunicador. Nunca lança por falta de rede ou de permissão:
 * devolve (e guarda) o estado, que a F8 mostra. Sem rede, nada muda: vale o A1 que o comunicador já tem.
 */
export async function provisionCertificate(o: ProvisionInput): Promise<CertificateState> {
  const { h } = o, now = certificateState(h), kit = loadKit(h);
  if (!kit?.configId || !kit.issuer.cnpj) return now;
  const have = await stored(o.transport, kit.issuer.cnpj).catch(() => null);
  if (!have) return now; // comunicador fora do ar: a F8 já diz isso
  if (!o.manager) {
    if (have.present) return now.status === "ok" ? now : save(h, { ...now, status: "ok", message: "", until: have.until ?? now.until });
    return save(h, { ...now, status: "needs_manager", message: "O certificado A1 vem do StarChef quando um gerente ou administrador entra neste caixa (uma vez, e de novo só quando o A1 mudar)." });
  }
  const tenho = have.present && now.sha256 && !o.force ? now.sha256 : "";
  let d: Record<string, unknown>;
  try {
    d = (await o.api.request("GET", `/fiscal/config/${kit.configId}/desktop-certificate/${tenho ? `?tenho=${tenho}` : ""}`)) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof OfflineError) return now;
    if (e instanceof ApiError && [404, 405].includes(e.status)) {
      return save(h, { ...now, status: have.present ? "ok" : "old_server", message: have.present ? "" : "O StarChef deste servidor ainda não entrega o certificado ao caixa (precisa da versão 3.2.21): escolha o A1 abaixo ou atualize o servidor." });
    }
    if (e instanceof ApiError) return save(h, { ...now, status: have.present ? "ok" : "refused", message: have.present ? "" : e.message });
    throw e;
  }
  if (d.configurado !== true) {
    return save(h, { ...now, status: have.present ? "ok" : "not_configured", message: have.present ? "" : "Não há certificado A1 no cadastro fiscal do StarChef (Restaurantes › Configuração fiscal). Cadastre lá e entre de novo neste caixa." });
  }
  const sha256 = typeof d.sha256 === "string" ? d.sha256 : null, until = typeof d.vence_em === "string" ? d.vence_em : null;
  if (d.mudou === false) return save(h, { ...now, status: "ok", message: "", sha256, until: until ?? have.until });
  const pfx = typeof d.pfx_base64 === "string" ? d.pfx_base64 : "", senha = typeof d.senha === "string" ? d.senha : "";
  if (!pfx) return now;
  const a = await o.transport.call("/v1/config/emitente", { cnpj: kit.issuer.cnpj, certificado: { pfx_base64: pfx, senha } });
  if (a.status !== 200) {
    const why = String(a.data.mensagem ?? a.data.detail ?? `o comunicador respondeu ${a.status}`);
    audit(h.db as unknown as Q, "fiscal.certificate_refused", "settings", null, why.slice(0, 200), o.operatorId);
    return save(h, { ...now, status: "refused", message: `O Comunicador Fiscal não aceitou o A1 do StarChef: ${why}` });
  }
  const after = await stored(o.transport, kit.issuer.cnpj).catch(() => null);
  audit(h.db as unknown as Q, "fiscal.certificate_provisioned", "settings", null, `A1 do StarChef (${(sha256 ?? "").slice(0, 12)}), válido até ${after?.until ?? until ?? "?"}`, o.operatorId);
  return save(h, { status: "ok", message: "", sha256, until: after?.until ?? until, at: nowIso() });
}
