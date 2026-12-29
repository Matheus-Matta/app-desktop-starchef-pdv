/**
 * Emissão local de NFC-e. Regras que não podem quebrar:
 * - "pode ter saído" (incerto, sem resposta, queda no meio) → consulta a chave ANTES de qualquer reenvio;
 * - contingência só quando a nota comprovadamente NÃO saiu por falta da SEFAZ, nunca por recusa;
 * - o mesmo número e o mesmo cNF em todas as tentativas da mesma venda;
 * - a venda nunca espera nem falha por causa da nota.
 */
import type { FiscalSetup, FiscalStatusInfo } from "../../shared/ipc.ts";
import type { Sale } from "../../shared/sale.ts";
import type { Handle } from "../database/index.ts";
import { nfceMode } from "../backend/reference.ts";
import { audit, DomainError, nowIso, type Q } from "../services/common.ts";
import type { Answer, FiscalTransport } from "./communicator.ts";
import { tefApproval } from "../tef/service.ts";
import * as V from "./voids.ts";
import * as D from "./documents.ts";
import { accessKey, buildIni, checkTotals, FiscalDocumentError, type Snapshot, snapshot, tzOffset } from "./ini.ts";
import { cleanCnpj, type Csc, emissionFor, type FiscalKit, kitVersion, loadKit, missing, serverSeries } from "./kit.ts";

export type TerminalFiscal = { enabled: boolean; series: number; cscId: string };
type Deps = {
  transport: FiscalTransport;
  /** CSC do cadastro fiscal do StarChef, guardado cifrado neste PC. null = o StarChef não entregou: vale o do comunicador. */
  csc?: () => Promise<Csc | null>;
  /** Ambiente de produção só no app instalado: a versão de desenvolvimento nunca emite nota válida. */
  allowProduction: boolean;
  now?: () => Date; onChange?: () => void;
};

const CONTINGENCY_REASON = "Sem comunicacao com a SEFAZ no momento da venda";
/** xJust da contingência quando a nota normal voltou com erro que não é de rede (rejeição, recusa do emissor). */
const FAILURE_REASON = "Falha na autorizacao da NFC-e no momento da venda";
/** Rejeições de número que já é de outra nota (539 duplicidade com chave diferente, 613 chave difere da existente). */
const TAKEN = new Set(["539", "613"]);
/** Números seguidos tentados sozinho antes de parar e pedir outra série. */
const MAX_RENUMBER = 30;
/**
 * Erro de schema que o comunicador (1c97370) devolve como "sem_comunicacao": a mensagem traz "http://www.portalfiscal…" e
 * o classificador dele confunde com rede. Sem isto, erro de cadastro viraria contingência.
 */
const SCHEMA_ERROR = /falha na valida|facet '|element '\{/i;
const str = (v: unknown) => (typeof v === "string" ? v : "");
/** Notas ao mesmo tempo no comunicador (ele tem 4 vias; o anterior, uma: as outras esperam lá a vez). */
const PARALLEL = 4;
/**
 * Quanto a nota normal espera a SEFAZ (segundos). Ela responde em menos de 1 s; passado isto, a resposta é "incerto" e a
 * venda segue em contingência na hora (conferida antes de transmitir: se a normal tiver saído, vale ela).
 */
const EMIT_TIMEOUT = 8;
const backoff = (attempts: number) => Math.min(15_000 * 2 ** Math.min(attempts, 6), 10 * 60_000);

/** A SEFAZ respondeu ao cancelamento e recusou (prazo vencido, por exemplo): repetir o mesmo pedido não muda nada. */
export class CancelRefused extends DomainError {}

export class FiscalService {
  private running: Promise<void> | null = null;
  /** Notas sendo enviadas agora (fila ou botão): ninguém mais mexe nelas até a resposta. */
  private readonly inFlight = new Set<string>();
  /** Quantas trocas (comunicador, A1) estão com a fila parada agora: só anda quando nenhuma precisa dela parada. */
  private pauses = 0;
  private get paused() { return this.pauses > 0; }
  private again = false;
  private readonly d: Deps;
  constructor(d: Deps) { this.d = d; }
  private now() { return this.d.now?.() ?? new Date(); }

  terminal(h: Handle): TerminalFiscal {
    const row = h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.terminal'").get() as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as TerminalFiscal) : { enabled: false, series: 0, cscId: "" };
  }

  /**
   * Terminal revogado no StarChef (doc 10, seção 5.3, `deactivate`): este caixa para de emitir — a emissão daqui é
   * desligada e o A1 sai do comunicador (PC roubado ou descartado sem formatar não emite mais, nem sem internet). As
   * notas já emitidas e a fila de envio ficam como estão. Comunicador fechado na hora: a retirada do A1 é tentada de novo
   * a cada relatório que ainda diga "revogado". Devolve se mudou algo (para auditar uma vez só).
   */
  async deactivate(h: Handle, operatorId: string | null): Promise<boolean> {
    const t = this.terminal(h), kit = loadKit(h);
    const read = (key: string) => (h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(key) as { v: string } | undefined)?.v;
    const write = (key: string, value: string) => h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(key, value, nowIso());
    const fresh = read("terminal.revoked") !== "1" || t.enabled;
    if (!fresh && read("terminal.revoked.a1") !== "pending") return false;
    if (fresh) {
      h.raw.transaction(() => {
        write("fiscal.terminal", JSON.stringify({ ...t, enabled: false }));
        write("terminal.revoked", "1");
        write("terminal.revoked.a1", "pending");
        audit(h.db as unknown as Q, "fiscal.deactivated_revoked", "settings", null, "Terminal revogado no StarChef: emissão desligada", operatorId);
      })();
      this.d.onChange?.();
    }
    if (!kit?.issuer.cnpj) return fresh;
    const a = await this.d.transport.call("/v1/config/emitente/remover", { cnpj: cleanCnpj(kit.issuer.cnpj) }).catch(() => null);
    if (!h.raw.open || !a || (a.status !== 200 && a.data.erro !== "emitente_nao_configurado")) return fresh; // fica pendente
    // reativado no meio (a marca saiu): nada a registrar como pendência resolvida
    if (read("terminal.revoked.a1") === "pending") {
      write("terminal.revoked.a1", "removed");
      audit(h.db as unknown as Q, "fiscal.certificate_removed_revoked", "settings", null, "Certificado retirado do comunicador (terminal revogado)", operatorId);
    }
    return fresh;
  }

  // ---------------------------------------------------------------- configuração

  /** Grava certificado, senha e CSC no comunicador (que confere senha, validade e CNPJ) e a série deste terminal. */
  async configure(h: Handle, input: FiscalSetup, pfx: Buffer | null, operatorId: string | null): Promise<void> {
    const kit = this.kit(h);
    // A série dada pelo StarChef (3.2.6) vale sobre a digitada: é a que nenhum outro PDV usa.
    const series = serverSeries(h) || input.series, { nextNumber } = input;
    if (!Number.isSafeInteger(series) || series < 1 || series > 889) throw new DomainError("Série inválida: use de 1 a 889.");
    if (kit.backendSeries.includes(series)) throw new DomainError(`A série ${series} já é usada pelo StarChef (loja ou nuvem). Escolha outra só para este terminal.`);
    if (!Number.isSafeInteger(nextNumber) || nextNumber < 1 || nextNumber > 999_999_999) throw new DomainError("Próximo número inválido.");
    const cscId = kit.cscId;
    if (pfx && !input.password) throw new DomainError("Informe a senha do certificado.");
    // Só o certificado e a senha ficam no comunicador. O CSC vai em cada pedido, do cadastro fiscal do StarChef.
    if (pfx) {
      const a = await this.d.transport.call("/v1/config/emitente", { cnpj: kit.issuer.cnpj, certificado: { pfx_base64: pfx.toString("base64"), senha: input.password } });
      if (!a.trusted || a.status !== 200) throw new DomainError(this.message(a) || "O emissor fiscal não aceitou o certificado.");
    }
    if (input.enabled) {
      const s = await this.stored(kit);
      if (!s.certificate) throw new DomainError("Falta o certificado A1 deste emitente no Comunicador Fiscal.");
      if (s.expired) throw new DomainError("O certificado A1 está vencido.");
      if (!(await this.d.csc?.()) && !s.csc) {
        const route = (h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.csc.route'").get() as { value: string } | undefined)?.value;
        throw new DomainError(route === "missing"
          ? "O StarChef deste servidor não entregou o CSC a este terminal: o servidor precisa estar na versão 3.2.4 ou mais nova (ou este usuário não tem acesso ao cadastro fiscal). Atualize o servidor e entre de novo."
          : "Falta o CSC no cadastro fiscal do StarChef (Restaurantes › Configuração fiscal). Cadastre lá e entre de novo neste terminal.");
      }
    }
    h.raw.transaction(() => {
      D.setNextNumber(h, kit.environment, series, nextNumber);
      const value = JSON.stringify({ enabled: input.enabled, series, cscId } satisfies TerminalFiscal);
      h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.terminal',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(value, nowIso());
      audit(h.db as unknown as Q, "fiscal.configure", "settings", null, `série ${series}, próximo ${nextNumber}, ${input.enabled ? "ligado" : "desligado"}`, operatorId);
      // ligou de novo (terminal reativado no StarChef): sai a marca de revogado; se ainda estiver revogado, o próximo
      // relatório ao StarChef desativa de novo
      if (input.enabled) h.raw.prepare("DELETE FROM settings WHERE key IN ('terminal.revoked','terminal.revoked.a1')").run();
    })();
  }

  private kit(h: Handle): FiscalKit {
    const kit = loadKit(h);
    if (!kit) throw new DomainError("Dados fiscais da loja ainda não baixados do StarChef.");
    return kit;
  }

  private async stored(kit: FiscalKit) {
    const a = await this.d.transport.call("/v1/config/ler", {});
    const list = (a.trusted && Array.isArray(a.data.emitentes) ? a.data.emitentes : []) as { cnpj?: string; certificado?: Record<string, unknown>; csc?: Record<string, unknown> }[];
    const e = list.find((x) => cleanCnpj(x.cnpj) === kit.issuer.cnpj);
    return { certificate: e?.certificado?.presente === true, holder: str(e?.certificado?.titular), until: str(e?.certificado?.vence_em), expired: e?.certificado?.vencido === true, csc: e?.csc?.configurado === true };
  }

  /** `deep`: a F8 aberta (lê o certificado no comunicador). Sem ele, vale a última conferência do comunicador. */
  async info(h: Handle, deep = false): Promise<FiscalStatusInfo> {
    const kit = loadKit(h), t = this.terminal(h);
    const health = await this.d.transport.health(!deep);
    const due = (h.raw.prepare("SELECT min(contingency_at) t FROM fiscal_documents WHERE status='contingency'").get() as { t: string | null }).t;
    const s = deep && kit && health.ok ? await this.stored(kit) : null;
    const next = kit && t.series ? (h.raw.prepare("SELECT next_number n FROM fiscal_sequences WHERE environment=? AND series=?").get(kit.environment, t.series) as { n: number } | undefined)?.n : undefined;
    return {
      ready: kit !== null && t.enabled && health.ok && missing(kit).length === 0, emitter: { ok: health.ok, engine: health.engine, message: health.message },
      kit: kit && { environment: kit.environment, cnpj: kit.issuer.cnpj, legalName: kit.issuer.legalName, uf: kit.issuer.uf, cscId: kit.cscId, missing: missing(kit), backendSeries: kit.backendSeries, contingency: kit.offlineContingency, fetchedAt: kit.fetchedAt },
      certificate: s && s.certificate ? { holder: s.holder, until: s.until, expired: s.expired } : null, csc: (await this.d.csc?.()) != null || (s?.csc ?? false),
      cloud: (h.raw.prepare("SELECT number n, cloud_fiscal c FROM sales WHERE cloud_fiscal IS NOT NULL ORDER BY completed_at DESC LIMIT 20").all() as { n: number; c: string }[])
        .map((r) => { const c = JSON.parse(r.c) as Record<string, string>; return { saleNumber: r.n, state: c.state ?? "", number: c.number ?? "", message: c.message ?? "", at: c.at ?? "" }; }),
      emission: emissionFor(kit, t.enabled),
      oldest: oldestOpen(h),
      enabled: t.enabled, series: t.series, seriesFromServer: serverSeries(h) > 0, nextNumber: next ?? 1, cscId: t.cscId, pending: D.pendingCount(h), sefaz: this.sefaz, kitVersion: kitVersion(h), contingencyDue: due ? new Date(Date.parse(due) + 86_400_000).toISOString() : null,
    };
  }

  private sefaz: FiscalStatusInfo["sefaz"] = { state: "unknown", message: "", at: null };
  /** Consulta o serviço da SEFAZ. Espaçada por quem chama: consulta em excesso é bloqueada por ela. Só informa; não decide contingência. */
  async checkSefaz(h: Handle): Promise<void> {
    const kit = loadKit(h);
    if (!kit || !this.terminal(h).enabled || missing(kit).length > 0 || (kit.environment === "1" && !this.d.allowProduction)) return this.setSefaz("unknown", "");
    const a = await this.d.transport.call("/v1/status-servico", { modelo: "65", ambiente: kit.environment, uf: kit.issuer.uf, cnpj: kit.issuer.cnpj, fuso: tzOffset(this.now()) });
    if (a.trusted && typeof a.data.online === "boolean") return this.setSefaz(a.data.online ? "online" : "offline", this.message(a));
    if (a.trusted && a.data.erro === "sem_comunicacao") return this.setSefaz("offline", this.message(a));
    this.setSefaz("unknown", this.message(a));
  }
  private setSefaz(state: FiscalStatusInfo["sefaz"]["state"], message: string) {
    const changed = state !== this.sefaz.state;
    this.sefaz = { state, message, at: state === "unknown" && !message ? this.sefaz.at ?? null : this.now().toISOString() };
    if (changed) this.d.onChange?.();
  }

  // ---------------------------------------------------------------- venda → documento

  /** Chamada DENTRO da transação da venda. Problema fiscal não derruba a venda: vira pendência visível. */
  onSale(h: Handle, sale: Sale) {
    const t = this.terminal(h), kit = loadKit(h);
    // A nota da nuvem: nada aqui. O envio leva a venda e pede a emissão ao StarChef (sync/commercial.ts).
    if (emissionFor(kit, t.enabled) !== "terminal") return;
    // Loja que emite só ao confirmar a impressão, ou nunca sozinha: a nota (e o número) nasce quando alguém pede — o "sim"
    // do "Imprimir a NFC-e?", o botão Nota fiscal do pedido ou o "Emitir nota" da retaguarda (`issueNow`). Reservar agora deixaria buraco no "não".
    if (nfceMode(h) !== "always") return;
    this.create(h, sale, t.series, kit!);
  }

  private create(h: Handle, sale: Sale, series: number, kit: FiscalKit): string {
    try {
      return D.createDocument(h, sale.id, series, this.snapshot(h, sale, kit));
    } catch (e) {
      if (!(e instanceof FiscalDocumentError || e instanceof DomainError)) throw e;
      return D.createBlocked(h, sale.id, kit.environment, e.message);
    }
  }

  /**
   * A nota da venda que nasceu sem ela (loja que emite ao confirmar a impressão, ou nunca sozinha), pedida agora: o "sim"
   * do "Imprimir a NFC-e?" (`print`), o botão Nota fiscal do pedido (`button`) ou o "Emitir nota" da retaguarda (`redo`).
   * Número reservado agora; vai à SEFAZ pela fila, como qualquer outra. Já existindo (duas respostas), devolve a mesma.
   */
  issueNow(h: Handle, sale: Sale, operatorId: string | null, origin: "print" | "button" | "redo"): string {
    const t = this.terminal(h), kit = loadKit(h);
    if (emissionFor(kit, t.enabled) !== "terminal") throw new DomainError("A NFC-e desta venda não é emitida por este terminal.");
    if ((h.raw.prepare("SELECT status s FROM sales WHERE id=?").get(sale.id) as { s: string } | undefined)?.s !== "completed") throw new DomainError("Só venda concluída e não cancelada tem nota.");
    const id = h.raw.transaction(() => {
      const had = h.raw.prepare("SELECT id FROM fiscal_documents WHERE sale_id=? ORDER BY created_at DESC LIMIT 1").get(sale.id) as { id: string } | undefined;
      if (had) return had.id;
      // Loja que emite sempre: a venda sem documento foi feita com a emissão daqui desligada; já no StarChef (sem a marca
      // do terminal, ver sync/commercial.ts), a nota é da nuvem — outra daqui seria a segunda nota da mesma venda.
      const sent = h.raw.prepare("SELECT 1 FROM sync_outbox WHERE event_type='sale.completed' AND entity_id=? AND status='sent'").get(sale.id);
      if (sent && nfceMode(h) === "always") throw new DomainError("Esta venda foi feita com a emissão deste terminal desligada e já está no StarChef: a NFC-e dela é da nuvem. Emita pelo pedido no StarChef.");
      const made = this.create(h, sale, t.series, kit!);
      audit(h.db as unknown as Q, `fiscal.issued_${origin}`, "fiscal_document", made, "", operatorId);
      return made;
    })();
    this.d.onChange?.();
    return id;
  }

  private snapshot(h: Handle, sale: Sale, kit: FiscalKit): Snapshot {
    if (kit.environment === "1" && !this.d.allowProduction) throw new FiscalDocumentError("Versão de desenvolvimento não emite em produção.");
    const profile = h.raw.prepare("SELECT fiscal_profile_id p FROM products WHERE id=?");
    const s = snapshot(sale, kit, (id) => (profile.get(id) as { p: string | null } | undefined)?.p ?? null, this.now());
    s.payments.forEach((p, i) => { // a ordem é a da venda
      const id = sale.payments[i]?.tefId, a = id ? tefApproval(h, id) : null;
      if (a) p.card = { acquirerCnpj: a.acquirerCnpj, brand: a.brand, authorization: a.authorization };
    });
    checkTotals(s);
    return s;
  }

  // ---------------------------------------------------------------- fila fiscal

  /**
   * Até `PARALLEL` notas ao mesmo tempo (o comunicador v1.3.0 tem 4 vias): uma nota lenta na SEFAZ não segura as outras.
   * Cada nota avisa a tela (e a impressora) assim que termina. Chamadas durante o processamento pedem só mais uma volta.
   */
  process(h: Handle): Promise<void> {
    if (this.paused) return Promise.resolve(); // trocando o comunicador: as notas esperam na fila
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        const docs = D.due(h, this.now().toISOString());
        let next = 0;
        const worker = async () => {
          while (next < docs.length && h.raw.open && !this.paused) {
            await this.step(h, docs[next++]!);
            if (h.raw.open) this.d.onChange?.(); // o DANFE desta sai já, sem esperar as outras
          }
        };
        await Promise.all(Array.from({ length: Math.min(PARALLEL, docs.length) }, worker));
      } while (this.again && h.raw.open && !this.paused);
    })().finally(() => {
      this.running = null;
      this.d.onChange?.();
    });
    return this.running;
  }

  /**
   * Para a fila e espera as notas que já foram ao comunicador (até `waitMs`). false = alguma ainda está lá: a troca
   * espera outra hora (fila liberada de novo). Depois da troca, `resume`.
   */
  async drain(waitMs = 60_000): Promise<boolean> {
    this.pauses++;
    const until = Date.now() + waitMs;
    while ((this.inFlight.size > 0 || this.running) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    if (this.inFlight.size === 0 && !this.running) return true;
    this.pauses = Math.max(0, this.pauses - 1);
    return false;
  }
  /** Uma troca terminou (cada `drain` que deu certo tem o seu `resume`). */
  resume() { this.pauses = Math.max(0, this.pauses - 1); }

  private async step(h: Handle, listed: D.DocRow) {
    // A lista foi lida no começo da volta: o botão do pedido pode ter mexido nesta nota no meio-tempo.
    const doc = D.getDoc(h, listed.id);
    if (!doc || doc.updated_at !== listed.updated_at || this.inFlight.has(doc.id)) return;
    this.inFlight.add(doc.id);
    try { await this.stepOne(h, doc); } finally { this.inFlight.delete(doc.id); }
  }

  private async stepOne(h: Handle, doc: D.DocRow) {
    if (doc.status === "contingency") return this.transmit(h, doc);
    // Queda no meio do envio: pode ter saído. Contingência só assina localmente, então repetir é seguro.
    if (doc.status === "sending" && doc.tp_emis === "9") return this.emit(h, doc, "9");
    if (doc.status === "sending" || doc.status === "uncertain") return this.consult(h, doc);
    return this.emit(h, doc, "1");
  }

  /** Em toda chamada: quem emite e onde, e o CSC do StarChef (sem ele, o comunicador usa o que tiver guardado). */
  private async context(s: Snapshot) {
    const csc = await this.d.csc?.().catch(() => null);
    return { modelo: "65", ambiente: s.environment, uf: s.issuer.uf, cnpj: s.issuer.cnpj, fuso: tzOffset(this.now()), ...(csc ? { csc: { id: csc.id, token: csc.token } } : {}) };
  }
  private message(a: Answer) { return [a.data.cstat, a.data.motivo_texto ?? a.data.mensagem ?? a.data.motivo ?? a.data.detail].filter((x) => typeof x === "string" && x).join(" ").slice(0, 300); }

  private later(h: Handle, doc: D.DocRow, message: string, patch: Partial<D.DocRow> = {}) {
    const attempts = doc.attempts + 1, status = patch.status ?? "pending";
    // O erro novo de uma nota que ainda não saiu vai ao StarChef (só registro). A mesma mensagem a cada tentativa, não.
    const publish = status !== "contingency" && (status !== doc.status || message !== doc.message);
    D.update(h, doc.id, { status: "pending", ...patch, attempts, message, next_attempt_at: new Date(this.now().getTime() + backoff(attempts)).toISOString() }, publish);
  }

  /**
   * A nota normal não saiu, por QUALQUER motivo (rede, sem resposta, SEFAZ fora, rejeição, recusa do emissor): com
   * "Permitir contingência" no cadastro fiscal, vira contingência na hora e o DANFE sai (decisão da loja, 28/11/2026).
   * Erro de dados volta na transmissão e fica para o contador. null = a loja não permite: segue o tratamento normal.
   */
  private fallback(h: Handle, doc: D.DocRow, key: string | null, reason: string): Promise<void> | null {
    if (!loadKit(h)?.offlineContingency) return null;
    return this.emit(h, { ...doc, previous_key: key ?? doc.previous_key }, "9", reason);
  }

  private async emit(h: Handle, doc: D.DocRow, tpEmis: "1" | "9", reason = CONTINGENCY_REASON): Promise<void> {
    const s = JSON.parse(doc.snapshot) as Snapshot;
    if (s.environment === "1" && !this.d.allowProduction) return D.update(h, doc.id, { status: "blocked", message: "Versão de desenvolvimento não emite em produção." });
    const at = this.now();
    const key = accessKey({ cityIbge: s.issuer.cityIbge, issuedAt: at, cnpj: s.issuer.cnpj, series: doc.series, number: doc.number, tpEmis, cNF: doc.cnf });
    // Contingência que não chegou a ser assinada: a nota volta a ser a normal, com a chave dela.
    const normal: Partial<D.DocRow> = { tp_emis: "1", ...(tpEmis === "9" ? { access_key: doc.previous_key, previous_key: null } : {}) };
    let ini: string;
    try {
      ini = buildIni(s, { series: doc.series, number: doc.number, cNF: doc.cnf, issuedAt: at, tpEmis, ...(tpEmis === "9" ? { contingency: { at, reason } } : {}) });
    } catch (e) {
      if (!(e instanceof FiscalDocumentError)) throw e;
      return D.update(h, doc.id, { status: "blocked", ...normal, message: e.message }, true); // ex.: virou o ano sem alíquota
    }
    // Em disco ANTES de sair: se cair agora, a chave existe para consultar.
    // Na contingência, também a chave da normal que pode ter saído: sem ela, a queda (ou o comunicador sem resposta)
    // fazia a contingência ser transmitida sem conferir a normal.
    D.update(h, doc.id, { status: "sending", tp_emis: tpEmis, access_key: key, issued_at: at.toISOString(), ...(tpEmis === "9" ? { previous_key: doc.previous_key } : {}) });
    // A normal não prende o caixa: passado o tempo, "incerto" → contingência na hora (comunicador v1.3.0; o anterior ignora).
    const a = await this.d.transport.call("/v1/nfe/emitir", { ...(await this.context(s)), referencia: doc.id, ini, tp_emis: tpEmis, ...(tpEmis === "1" ? { timeout: EMIT_TIMEOUT } : {}) });
    if (!h.raw.open) return; // saiu da loja no meio: fica "sending" e será consultada na volta
    const sent = { ...doc, access_key: key };
    if (a.trusted && str(a.data.situacao)) return this.settle(h, sent, a, tpEmis);
    const error = str(a.data.erro);
    // Comunicador fechado ou sem token: ninguém assina, nem a contingência. Tenta de novo quando ele voltar.
    if (a.notSent) return this.later(h, doc, this.message(a), normal);
    const schema = SCHEMA_ERROR.test(str(a.data.mensagem));
    // Comunicador ocupado com outra nota: a contingência também esperaria a vez. Só espera.
    if (tpEmis === "1" && a.data.motivo !== "comunicador_ocupado") {
      const network = !a.trusted || error === "incerto" || (error === "sem_comunicacao" && !schema);
      const fell = this.fallback(h, doc, key, network ? CONTINGENCY_REASON : FAILURE_REASON);
      if (fell) return fell;
    }
    if (!a.trusted || error === "incerto") {
      if (tpEmis === "9") return this.later(h, doc, this.message(a), { status: "sending" }); // só assinatura: repete
      return this.later(h, doc, "Resultado desconhecido: consultando antes de reenviar.", { status: "uncertain" });
    }
    if (error === "sem_comunicacao" && !schema) return this.later(h, doc, this.message(a), normal);
    // documento_invalido ou configuracao: nada saiu e repetir dá no mesmo. Espera correção.
    D.update(h, doc.id, { status: "blocked", ...normal, message: this.message(a) || "O emissor recusou o documento." }, true);
  }

  private async settle(h: Handle, doc: D.DocRow, a: Answer, tpEmis: "1" | "9"): Promise<void> {
    await this.record(h, doc, a, tpEmis);
    // Situação final gravada: o recibo desta chave no comunicador não é mais preciso (só depois de gravar sem erro).
    const situation = str(a.data.situacao), returned = str(a.data.chave);
    if (["autorizada", "contingencia", "rejeitada", "denegada"].includes(situation)) this.confirmReceipt(/^[0-9A-Z]{44}$/.test(returned) ? returned : doc.access_key);
  }

  private async record(h: Handle, doc: D.DocRow, a: Answer, tpEmis: "1" | "9"): Promise<void> {
    const situation = str(a.data.situacao), xml = str(a.data.xml) || null;
    const returned = str(a.data.chave);
    const common = { access_key: /^[0-9A-Z]{44}$/.test(returned) ? returned : doc.access_key, message: this.message(a), next_attempt_at: null as string | null };
    if (situation === "autorizada") {
      return D.update(h, doc.id, { ...common, status: "authorized", tp_emis: tpEmis, protocol: str(a.data.protocolo) || null, ...(xml ? { xml } : {}), ...(str(a.data.qrcode) ? { qrcode: str(a.data.qrcode) } : {}) }, true);
    }
    if (situation === "contingencia") {
      if (!xml) return this.later(h, doc, "Contingência sem XML assinado.", { status: "sending", tp_emis: "9" });
      return D.update(h, doc.id, { ...common, status: "contingency", tp_emis: "9", xml, qrcode: str(a.data.qrcode) || null, previous_key: doc.previous_key, contingency_at: this.now().toISOString(), message: "Emitida em contingência: transmitir em até 24 h.",
        next_attempt_at: new Date(this.now().getTime() + 60_000).toISOString() }, true);
    }
    // O número já é de OUTRA nota na SEFAZ (outro terminal na mesma série, ou banco novo neste): contingência no mesmo
    // número seria recusada igual. A nota pega o próximo número e sai de novo, já — até `MAX_RENUMBER` vezes.
    if (situation === "rejeitada" && TAKEN.has(str(a.data.cstat)) && doc.attempts < MAX_RENUMBER) {
      const old = `${doc.series}/${doc.number}`;
      D.renumber(h, doc.id);
      this.again = true;
      return D.update(h, doc.id, { status: "pending", tp_emis: "1", attempts: doc.attempts + 1, next_attempt_at: null,
        message: `O número ${old} já era de outra nota na SEFAZ (outro terminal com a mesma série?): emitida com o próximo número. Dê a cada PDV uma série só dele (F8 › Nota fiscal).` }, true);
    }
    // Rejeitada não usa o número: a contingência sai com ele. Denegada usa (o número fica da SEFAZ): não há como repetir.
    if (situation === "rejeitada" && tpEmis === "1") {
      const fell = this.fallback(h, doc, doc.access_key, FAILURE_REASON);
      if (fell) return fell;
    }
    if (situation === "rejeitada" || situation === "denegada") return D.update(h, doc.id, { ...common, status: "rejected" }, true);
    return this.later(h, doc, this.message(a) || "A SEFAZ ainda está processando.", { status: tpEmis === "9" ? "contingency" : "uncertain" });
  }

  /**
   * O recibo que o comunicador guardou desta chave (v1.3.3+, `/v1/nfe/recibo`): a resposta que se perdeu no caminho,
   * com o XML, sem depender da SEFAZ. null = não há (ou comunicador anterior).
   */
  private async receipt(chave: string | null): Promise<Answer | null> {
    if (!chave) return null;
    const a = await this.d.transport.call("/v1/nfe/recibo", { chave }).catch(() => null);
    return a && a.trusted && a.status === 200 && ["autorizada", "contingencia", "rejeitada", "denegada"].includes(str(a.data.situacao)) ? a : null;
  }

  /** Gravou aqui: o comunicador pode apagar o recibo (sem esperar; o que não for confirmado sai sozinho em 7 dias). */
  private confirmReceipt(...chaves: (string | null)[]) {
    const list = chaves.filter((c): c is string => !!c);
    if (list.length) void this.d.transport.call("/v1/nfe/recibo/confirmar", { chaves: list }).catch(() => undefined);
  }

  private async consult(h: Handle, doc: D.DocRow) {
    const s = JSON.parse(doc.snapshot) as Snapshot;
    // A resposta da emissão se perdeu (o PDV caiu logo depois): o comunicador guardou, com o XML. Vale ela.
    const kept = await this.receipt(doc.access_key);
    if (!h.raw.open) return;
    if (kept) return this.settle(h, doc, kept, str(kept.data.situacao) === "contingencia" ? "9" : doc.tp_emis === "9" ? "9" : "1");
    const a = await this.d.transport.call("/v1/nfe/consultar", { ...(await this.context(s)), chave: doc.access_key });
    if (!h.raw.open) return;
    const situation = a.trusted ? str(a.data.situacao) : "";
    if (situation === "nao_encontrada") return this.emit(h, doc, "1"); // a SEFAZ não tem: mesmo número, mesmo cNF
    if (["autorizada", "rejeitada", "denegada"].includes(situation)) return this.settle(h, doc, a, doc.tp_emis);
    if (situation === "cancelada") return D.update(h, doc.id, { status: "rejected", message: "Esta nota consta como cancelada na SEFAZ." }, true);
    this.later(h, doc, "Resultado desconhecido: aguardando para consultar de novo.", { status: "uncertain" });
  }

  /** Transmite a contingência com o XML EXATAMENTE como foi assinado e impresso. */
  private async transmit(h: Handle, doc: D.DocRow) {
    const s = JSON.parse(doc.snapshot) as Snapshot;
    // A normal ficou sem resposta (ou foi recusada) e a contingência saiu no lugar: a normal pode ter sido autorizada
    // depois. Confere uma vez antes de transmitir — autorizada, vale ela e a contingência impressa é descartada.
    if (doc.previous_key) {
      // A resposta da normal guardada no comunicador traz o XML dela (a consulta à SEFAZ traz só o protocolo).
      const c = (await this.receipt(doc.previous_key)) ?? await this.d.transport.call("/v1/nfe/consultar", { ...(await this.context(s)), chave: doc.previous_key });
      if (!h.raw.open) return;
      const situation = c.trusted ? str(c.data.situacao) : "";
      if (situation === "autorizada") {
        await this.settle(h, { ...doc, access_key: doc.previous_key, previous_key: null }, c, "1");
        return D.update(h, doc.id, { previous_key: null, contingency_at: null, ...(str(c.data.qrcode) ? {} : { qrcode: null }),
          // só o protocolo veio: o XML guardado é o da contingência descartada, de outra chave
          ...(str(c.data.xml) ? {} : { xml: null }), message: "A nota normal foi autorizada (a resposta chegou depois): vale ela; a contingência impressa foi descartada." }, true);
      }
      if (situation !== "nao_encontrada" && situation !== "rejeitada" && situation !== "denegada") return this.later(h, doc, "Em contingência: conferindo a nota normal antes de transmitir.", { status: "contingency" });
      D.update(h, doc.id, { previous_key: null }); // a normal não existe: só a contingência vale
      doc = { ...doc, previous_key: null };
    }
    const a = await this.d.transport.call("/v1/nfe/transmitir", { ...(await this.context(s)), xml: doc.xml });
    if (!h.raw.open) return;
    if (a.trusted && str(a.data.situacao) && a.data.situacao !== "processando") {
      if (a.data.situacao === "autorizada" || a.data.situacao === "rejeitada" || a.data.situacao === "denegada") return this.settle(h, doc, a, "9");
    }
    this.later(h, doc, "Em contingência: aguardando a SEFAZ.", { status: "contingency" });
  }

  /** Cancela na SEFAZ uma nota autorizada. `CancelRefused`: a SEFAZ respondeu e recusou (não adianta repetir igual). Resultado perdido é conferido por consulta antes de qualquer novo pedido. */
  async cancel(h: Handle, id: string, reason: string): Promise<void> {
    const doc = D.getDoc(h, id);
    if (!doc || doc.status === "cancelled") return;
    if (doc.status !== "authorized" || !doc.access_key || !doc.protocol) throw new DomainError("Só uma nota autorizada pode ser cancelada.");
    const s = JSON.parse(doc.snapshot) as Snapshot, ctx = await this.context(s);
    const done = (protocol: string, xml = "") => D.update(h, id, { status: "cancelled", cancel_protocol: protocol, cancel_xml: xml || null, cancel_reason: doc.cancel_reason ?? reason, cancel_state: null, message: "Cancelada na SEFAZ." }, true);
    if (doc.cancel_state === "uncertain") {
      const q = await this.d.transport.call("/v1/nfe/consultar", { ...ctx, chave: doc.access_key });
      if (!q.trusted || !str(q.data.situacao)) throw new DomainError("Não se sabe se a SEFAZ cancelou esta nota. Tente de novo em instantes.");
      if (q.data.situacao === "cancelada") return done(str(q.data.protocolo) || doc.protocol);
    }
    // Gravado ANTES: queda no meio volta como "incerto" e é consultada.
    D.update(h, id, { cancel_state: "uncertain", cancel_reason: reason });
    const a = await this.d.transport.call("/v1/nfe/cancelar", { ...ctx, chave: doc.access_key, protocolo: doc.protocol, justificativa: reason });
    if (!h.raw.open) throw new DomainError("A sessão mudou durante o cancelamento.");
    const situation = a.trusted ? str(a.data.situacao) : "";
    if (situation === "cancelada") return done(str(a.data.protocolo), str(a.data.xml));
    if (situation || a.notSent || (a.trusted && str(a.data.erro) && a.data.erro !== "incerto")) {
      D.update(h, id, { cancel_state: null, cancel_reason: null });
      const why = `A NFC-e não foi cancelada: ${this.message(a) || "a SEFAZ recusou"}`;
      throw situation ? new CancelRefused(why) : new DomainError(why); // com `situacao`, quem respondeu foi a SEFAZ
    }
    throw new DomainError("A SEFAZ não respondeu ao cancelamento. Tente de novo: a situação será conferida antes.");
  }

  private voiding = false;
  async voidNumbers(h: Handle, input: { series: number; first: number; last: number; reason: string }, operatorId: string | null): Promise<void> {
    if (this.voiding) throw new DomainError("Já há uma inutilização em andamento.");
    const kit = this.kit(h);
    if (kit.environment === "1" && !this.d.allowProduction) throw new DomainError("Versão de desenvolvimento não inutiliza em produção.");
    this.voiding = true;
    try {
      const reason = input.reason.replace(/\s+/g, " ").trim();
      const v = V.begin(h, kit.environment, { ...input, reason }, operatorId);
      const a = await this.d.transport.call("/v1/nfe/inutilizar", { modelo: "65", ambiente: kit.environment, uf: kit.issuer.uf, cnpj: kit.issuer.cnpj, fuso: tzOffset(this.now()),
        ano: v.year % 100, serie: input.series, numero_inicial: input.first, numero_final: input.last, justificativa: reason });
      if (!h.raw.open) throw new DomainError("A sessão mudou durante a inutilização.");
      const situation = a.trusted ? str(a.data.situacao) : "";
      if (situation === "inutilizada") return V.finish(h, v.id, "done", { protocol: str(a.data.protocolo), xml: str(a.data.xml), message: this.message(a) || "Inutilizada" });
      const why = a.status === 404 ? "O emissor desta versão não faz inutilização. Atualize o StarChef Desktop." : this.message(a);
      if (situation || a.notSent || a.status === 404 || (a.trusted && str(a.data.erro) && a.data.erro !== "incerto")) {
        V.finish(h, v.id, "rejected", { message: why || "A SEFAZ recusou" });
        throw new DomainError(`Não foi inutilizado: ${why || "a SEFAZ recusou"}`);
      }
      throw new DomainError("A SEFAZ não respondeu. Repita a MESMA faixa: se já foi inutilizada, ela confirma.");
    } finally {
      this.voiding = false;
      this.d.onChange?.();
    }
  }

  voids(h: Handle) {
    const kit = this.kit(h);
    return { candidates: V.candidates(h, kit.environment), voids: V.listVoids(h) };
  }

  /**
   * "Refazer todas": cada recusada e bloqueada, da mais antiga para a mais nova, como o Refazer de uma. A que não dá
   * (venda cancelada, contingência impressa recusada, produto sem perfil) fica como está; volta quantas e por quê.
   */
  retryAll(h: Handle, saleOf: (id: string) => Sale | null, operatorId: string | null): { done: number; skipped: number; reasons: string[] } {
    const rows = h.raw.prepare("SELECT d.id, d.sale_id, s.number n FROM fiscal_documents d JOIN sales s ON s.id=d.sale_id WHERE d.status IN ('rejected','blocked') ORDER BY d.created_at").all() as { id: string; sale_id: string; n: number }[];
    const out = { done: 0, skipped: 0, reasons: [] as string[] };
    for (const r of rows) {
      try {
        this.retry(h, r.id, saleOf(r.sale_id), operatorId);
        out.done++;
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        out.skipped++;
        if (out.reasons.length < 5) out.reasons.push(`Venda ${r.n}: ${e.message}`);
      }
    }
    if (out.done) audit(h.db as unknown as Q, "fiscal.retry_all", "fiscal_document", "", `${out.done} refeita(s), ${out.skipped} não`, operatorId);
    return out;
  }

  /** Nota recusada ou bloqueada: refaz com o cadastro atual, no MESMO número. */
  retry(h: Handle, id: string, sale: Sale | null, operatorId: string | null) {
    const doc = D.getDoc(h, id);
    if (!doc || !sale) throw new DomainError("Nota não encontrada.");
    if (doc.status !== "rejected" && doc.status !== "blocked") throw new DomainError("Só nota recusada ou bloqueada pode ser refeita.");
    if ((h.raw.prepare("SELECT status s FROM sales WHERE id=?").get(doc.sale_id) as { s: string }).s === "cancelled") throw new DomainError("A venda desta nota foi cancelada.");
    if (doc.tp_emis === "9" && doc.status === "rejected") throw new DomainError("Contingência recusada depois de impressa: trate com o contador antes de refazer.");
    const voided = V.voidOf(h, doc.environment, doc.series, doc.number);
    if (voided === "sending") throw new DomainError("O número desta nota está sendo inutilizado. Conclua a inutilização antes.");
    let s: Snapshot;
    try {
      s = this.snapshot(h, sale, this.kit(h));
    } catch (e) {
      throw e instanceof FiscalDocumentError ? new DomainError(e.message) : e;
    }
    const t = this.terminal(h);
    h.raw.transaction(() => {
      audit(h.db as unknown as Q, "fiscal.retry", "fiscal_document", id, "", operatorId);
      if (doc.number === null) { // nunca teve número
        if (!t.enabled) throw new DomainError("A emissão está desligada neste terminal.");
        h.raw.prepare("DELETE FROM fiscal_documents WHERE id=?").run(id);
        D.createDocument(h, doc.sale_id, t.series, s);
      } else {
        if (voided === "done") D.renumber(h, id);
        // Recusada porque o número já é de outra nota: refazer com o MESMO número dava a mesma recusa para sempre.
        // Vai com o próximo da série atual do terminal (trocada na F8 depois do conflito, se for o caso).
        else if (doc.status === "rejected" && TAKEN.has(doc.message.slice(0, 3))) D.renumber(h, id, t.series);
        if (s.environment !== doc.environment) throw new DomainError("O ambiente fiscal mudou: esta nota não pode ser refeita.");
        D.update(h, id, { status: "pending", tp_emis: "1", snapshot: JSON.stringify(s), kit_version: kitVersion(h)?.version ?? null, message: D.warned(s), attempts: 0, next_attempt_at: null });
      }
    })();
  }

  /**
   * Botão "Nota fiscal" do pedido sem nota para imprimir: a NFC-e sai em contingência agora, pedida pelo operador.
   * Sem nota, bloqueada (perfil fiscal com problema), recusada, na fila ou sem resposta: tudo vira contingência no
   * número dela (ou num novo, se não tinha). A normal que possa ter chegado à SEFAZ é conferida antes de transmitir.
   */
  async contingencyNow(h: Handle, sale: Sale, operatorId: string | null): Promise<void> {
    const kit = loadKit(h), t = this.terminal(h);
    if (!kit) throw new DomainError("Dados fiscais da loja ainda não baixados do StarChef.");
    if (!t.enabled) throw new DomainError("A emissão de NFC-e está desligada neste terminal (F8 › Nota fiscal).");
    if ((h.raw.prepare("SELECT status s FROM sales WHERE id=?").get(sale.id) as { s: string } | undefined)?.s !== "completed") throw new DomainError("Só venda concluída e não cancelada tem nota.");
    let doc = h.raw.prepare("SELECT * FROM fiscal_documents WHERE sale_id=? ORDER BY created_at DESC LIMIT 1").get(sale.id) as D.DocRow | undefined;
    if (doc?.status === "authorized" || doc?.status === "contingency") return;
    if (doc?.status === "cancelled") throw new DomainError("A NFC-e desta venda foi cancelada.");
    if (doc && this.inFlight.has(doc.id)) throw new DomainError("A NFC-e desta venda está sendo enviada agora. Aguarde uns segundos e tente de novo.");
    if (doc?.tp_emis === "9" && doc.status === "rejected") throw new DomainError("Contingência recusada depois de impressa: trate com o contador antes de refazer.");
    const voided = doc?.number != null ? V.voidOf(h, doc.environment, doc.series, doc.number) : null;
    if (voided === "sending") throw new DomainError("O número desta nota está sendo inutilizado. Conclua a inutilização antes.");
    let s: Snapshot | null = null;
    // Recusada também usa o cadastro de agora (como o Refazer): com o retrato que a SEFAZ recusou, a correção feita no
    // StarChef não valia e a contingência impressa seria recusada de novo na transmissão.
    if (!doc || doc.status === "blocked" || doc.status === "rejected" || doc.number === null) {
      try { s = this.snapshot(h, sale, kit); } catch (e) { throw e instanceof FiscalDocumentError ? new DomainError(e.message) : e; }
    }
    const id = h.raw.transaction(() => {
      if (!doc || doc.number === null) { // nunca teve número
        if (doc) h.raw.prepare("DELETE FROM fiscal_documents WHERE id=?").run(doc.id);
        return D.createDocument(h, sale.id, t.series, s!);
      }
      if (voided === "done") D.renumber(h, doc.id);
      else if (doc.status === "rejected" && TAKEN.has(doc.message.slice(0, 3))) D.renumber(h, doc.id, t.series);
      // número de um ambiente, retrato de outro: a nota sairia com a numeração errada (o Refazer recusa igual)
      if (s && s.environment !== doc.environment) throw new DomainError("O ambiente fiscal mudou: esta nota não pode sair em contingência.");
      if (s) D.update(h, doc.id, { snapshot: JSON.stringify(s), kit_version: kitVersion(h)?.version ?? null, message: D.warned(s) });
      return doc.id;
    })();
    audit(h.db as unknown as Q, "fiscal.contingency_now", "fiscal_document", id, "", operatorId);
    doc = D.getDoc(h, id)!;
    this.inFlight.add(id);
    try {
      // A normal pode ter chegado à SEFAZ (enviando, sem resposta): a chave dela fica para a conferência antes de transmitir.
      await this.emit(h, { ...doc, previous_key: doc.tp_emis === "9" ? doc.previous_key : doc.access_key ?? doc.previous_key }, "9", FAILURE_REASON);
    } finally {
      this.inFlight.delete(id);
      this.d.onChange?.();
    }
    const after = D.getDoc(h, id);
    if (after?.status !== "contingency" && after?.status !== "authorized") throw new DomainError(`A NFC-e em contingência não saiu: ${after?.message || "o Comunicador Fiscal não respondeu"}.`);
  }
}

/** A nota mais antiga ainda sem resolver (F8): na fila, em contingência, recusada ou bloqueada, de venda não cancelada. */
export function oldestOpen(h: Handle): FiscalStatusInfo["oldest"] {
  const r = h.raw.prepare(`SELECT s.number sn, d.number n, d.status st, d.created_at at, d.message m FROM fiscal_documents d JOIN sales s ON s.id = d.sale_id
    WHERE d.status IN ('pending','sending','uncertain','contingency','rejected','blocked') AND s.status <> 'cancelled' ORDER BY d.created_at LIMIT 1`).get() as { sn: number; n: number | null; st: string; at: string; m: string } | undefined;
  return r ? { saleNumber: r.sn, number: r.n, status: r.st, at: r.at, message: r.m ?? "" } : null;
}
