/**
 * Liga a rede da loja ao app (doc 10, seção 8; Entrega 6): a identidade desta instalação na rede (chave Ed25519 no
 * cofre do Windows, separada da que assina as vendas), o nó (`node.ts`) da loja aberta, a lista de colegas baixada do
 * StarChef a cada 15 minutos com internet, e o estado para a F9.
 *
 * Só no app instalado; em desenvolvimento e nos testes, só com STARCHEF_REDE=1 (não abre porta na rede sem pedir).
 */
import { app } from "electron";

import type { LanStatus } from "../../shared/ipc.ts";
import type { SessionService } from "../backend/session.ts";
import type { Handle } from "../database/index.ts";
import { type Register, resultAsync } from "../ipc.ts";
import { sealed } from "../security/vault.ts";
import { type Identity, identityFrom, newIdentityPem } from "./channel.ts";
import { LanNode } from "./node.ts";
import { StoreGroup } from "./group.ts";
import { holderOf } from "./closing.ts";
import { audit, DomainError, type Q } from "../services/common.ts";
import { fetchPeers, loadPeers, savePeers } from "./peers.ts";

const KEY = "lan.identity";

export function startLan(handle: Register, session: SessionService, installationId: string, onChange: () => void) {
  const allowed = app.isPackaged ? process.env.STARCHEF_REDE !== "0" : process.env.STARCHEF_REDE === "1";
  let group: StoreGroup | null = null;
  let me: Identity | null = null, node: LanNode | null = null, nodeH: Handle | null = null, why = allowed ? "" : "Rede da loja desligada neste modo (desenvolvimento).";
  let fetchedAt = 0, busy: Promise<void> | null = null;

  const load = () => (allowed ? sealed.get(KEY).then(async (pem) => {
    let p = pem;
    if (!p) { p = newIdentityPem(); await sealed.set(KEY, p); }
    me = identityFrom(installationId, p);
    why = "";
  }) : Promise.resolve()).catch((e: unknown) => { why = `Sem o cofre do sistema para a chave da rede (${e instanceof Error ? e.message : "erro"}).`; });
  let identity = load();

  /** Acompanha a loja aberta: liga o nó dela, desliga o da anterior; com internet, baixa a lista de colegas. */
  const follow = (): Promise<void> => (busy ??= (async () => {
    await identity;
    // O cofre não respondeu ao abrir (Linux: o PDV sobe com o sistema antes de o chaveiro ser destravado): tenta de novo.
    // A leitura lança nesse caso (security/vault.ts): a chave guardada nunca é trocada por uma nova sem o cofre ler.
    if (allowed && !me) await (identity = load());
    const info = session.info(), h = info ? session.handle() : null;
    if (h !== nodeH) {
      group?.stop();
      node?.stop();
      group = null;
      node = null;
      nodeH = null;
      fetchedAt = 0; // outra loja: a lista de colegas dela vem já (não 15 min depois da baixa da anterior)
      if (h && me) {
        // Caixa que ligou depois da última baixa da lista: baixa de novo já (no máximo uma vez por minuto), não 15 min depois.
        const unknown = () => { fetchedAt = Math.min(fetchedAt, Date.now() - 14 * 60_000); };
        const n = new LanNode({ me, h, peers: () => (h.raw.open ? loadPeers(h) : []), onChange, log: (m) => console.log(m), unknown, nameOf: (id) => (id === session.operatorId ? session.operatorName : "") });
        try { await n.start(); node = n; nodeH = h; group = new StoreGroup(n, h, onChange); why = ""; } catch (e) { why = e instanceof Error ? e.message : "A rede da loja não abriu."; n.stop(); }
      }
    }
    // Sem internet, a comanda só é cobrada com a reserva do grupo (services/commands.ts e sales.ts leem isto).
    if (h?.raw.open) {
      const offline = info?.mode !== "online" ? "1" : "0";
      const was = (h.raw.prepare("SELECT value v FROM settings WHERE key='lan.offline'").get() as { v: string } | undefined)?.v;
      if (was !== offline) { h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.offline',?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(offline); onChange(); }
    }
    const c = session.context();
    if (c && me && info?.mode === "online" && Date.now() - fetchedAt > 15 * 60_000) {
      fetchedAt = Date.now();
      try { savePeers(c.h, await fetchPeers(c.api, c.restaurantId, installationId)); onChange(); }
      catch { fetchedAt = Date.now() - 14 * 60_000; /* sem rede ou StarChef anterior: tenta de novo em 1 min */ }
    }
  })().finally(() => { busy = null; }));

  const timer = setInterval(() => void follow().catch((e: unknown) => console.error("[rede]", e instanceof Error ? e.message : "erro")), 10_000);
  timer.unref();
  void follow().catch((e: unknown) => console.error("[rede]", e instanceof Error ? e.message : "erro"));

  /** Reserva a comanda para este caixa cobrar sem internet (o grupo decide; `closing.ts`). */
  handle("lan:reserve", (command: unknown) => resultAsync(async () => {
    const h = session.handle();
    if (!group || !node || nodeH !== h) throw new DomainError(why || "A rede da loja não está ligada neste caixa.");
    const r = await group.reserve(String(command ?? ""));
    if (r.ok) {
      audit(h.db as unknown as Q, "lan.reserve", "command", String(command ?? ""), `vez ${r.slot}, ${r.items.length} item(ns) da rede`, session.operatorId);
      onChange();
      return { slot: r.slot, items: r.items.length };
    }
    const name = r.holder ? (r.holder === node.self ? "este caixa (outra tentativa)" : loadPeers(h).find((p) => p.id === r.holder)?.name ?? "outro caixa") : "";
    throw new DomainError(r.reason === "em cobrança" ? `Comanda em cobrança em ${name}.` : `Não deu para reservar: ${r.reason}.`);
  }));
  /** Libera a reserva: a deste caixa, ou (gerente) a de outro que não responde. */
  handle("lan:release", (command: unknown, forced: unknown) => resultAsync(async () => {
    const h = session.handle();
    if (!group || nodeH !== h) throw new DomainError(why || "A rede da loja não está ligada neste caixa.");
    if (forced === true && !session.canDiscount) throw new DomainError("Liberar a comanda de outro caixa precisa de um gerente.");
    const held = holderOf(h, String(command ?? ""));
    // de outro caixa, sem forçar: o grupo nem é consultado (antes a resposta era "sem a maioria", com a rede em ordem)
    if (forced !== true && held && held.holder !== node?.self) {
      throw new DomainError(`A comanda está reservada em ${loadPeers(h).find((p) => p.id === held.holder)?.name ?? "outro caixa"}: libere por lá, ou um gerente libera daqui se aquele caixa não responde.`);
    }
    const out = await group.release(String(command ?? ""), session.info()?.name ?? "operador", forced === true);
    if (!out) throw new DomainError("Sem a maioria dos caixas da loja para liberar agora.");
    if (out.paid) throw new DomainError("Essa comanda já foi cobrada (a venda vale; não há o que liberar).");
    // liberar a comanda de OUTRO caixa é o ato mais sensível do fechamento: quem, de quem, quando
    audit(h.db as unknown as Q, forced === true ? "lan.release_forced" : "lan.release", "command", String(command ?? ""),
      held ? `reservada por ${held.holder === node?.self ? "este caixa" : loadPeers(h).find((p) => p.id === held.holder)?.name ?? held.holder} desde ${held.at}` : "sem reserva", session.operatorId);
    onChange();
    return null;
  }));

  /** "Conferido": o gerente viu os conflitos do fechamento (auditoria `lan.conflict`) e tira o aviso da F9. */
  handle("lan:conflicts-checked", () => resultAsync(async () => {
    const h = session.handle();
    if (!session.canDiscount) throw new DomainError("Só um gerente marca os conflitos como conferidos.");
    h.raw.prepare("DELETE FROM settings WHERE key='lan.conflicts'").run();
    audit(h.db as unknown as Q, "lan.conflicts_checked", "settings", null, "Conflitos do fechamento da loja conferidos", session.operatorId);
    return null;
  }));

  handle("lan:status", () => resultAsync(async (): Promise<LanStatus> => {
    const h = session.handle();
    const pending = (h.raw.prepare("SELECT value v FROM settings WHERE key='lan.key_pending'").get() as { v: string } | undefined)?.v === "1";
    if (pending) return { on: false, port: node?.port ?? null, address: node?.address ?? null, peers: node?.status() ?? [], reason: "Este caixa foi reinstalado e tem uma chave da rede nova: um gerente precisa entrar nele (com internet) para o StarChef registrá-la. Até lá, os colegas não o reconhecem." };
    const conflicts = Number((h.raw.prepare("SELECT value v FROM settings WHERE key='lan.conflicts'").get() as { v: string } | undefined)?.v ?? "0") || 0;
    return { on: !!node, port: node?.port ?? null, address: node?.address ?? null, peers: node?.status() ?? [], reason: why, conflicts }; }));

  /**
   * Antes de gravar uma venda com itens de comanda: com internet e a maioria dos caixas ao alcance, reserva a comanda
   * no grupo (como sem internet), para o "paga" desta venda chegar aos colegas — senão um deles, ficando sem internet
   * depois, cobraria de novo do próximo cliente do cartão o que esta venda já cobrou. Sem a maioria ao alcance, quem
   * coordena é o StarChef, como sempre. Sem internet, a reserva é a do botão "Reservar para cobrar" (sales.ts confere).
   */
  // Com ou sem internet: o caixa cuja internet caiu entre abrir a comanda e concluir o pagamento reserva aqui, sem voltar
  // à comanda para tocar em Reservar. A reserva é a mesma da tela (maioria da loja); item fora dela, a venda recusa.
  const beforeSale = async (h: Handle, raw: unknown, _online: boolean): Promise<string[]> => {
    const done: string[] = [];
    if (!group || nodeH !== h || group.size < 2) return done;
    const items = ((raw as { items?: { cancelled?: boolean; command?: { id?: unknown } }[] } | null)?.items ?? []);
    const commands = [...new Set(items.filter((i) => !i.cancelled && typeof i.command?.id === "string").map((i) => String(i.command!.id)))];
    for (const command of commands) {
      const held = holderOf(h, command);
      if (held?.holder === node?.self) continue;
      if (group.reachable < Math.floor(group.size / 2) + 1) return done;
      const r = await group.reserve(command);
      if (r.ok) { done.push(command); continue; }
      // recusada: as que já entraram nesta venda saem (senão ficariam "em cobrança" para os colegas sem venda nenhuma)
      if (!/sem a maioria/.test(r.reason)) undo(h, done);
      if (r.reason === "em cobrança") throw new DomainError(`Comanda em cobrança em ${r.holder === node?.self ? "este caixa (outra tentativa: libere a comanda)" : loadPeers(h).find((p) => p.id === r.holder)?.name ?? "outro caixa"}.`);
      if (/sem a maioria/.test(r.reason)) return done; // os colegas caíram no meio: o StarChef coordena
      throw new DomainError(`Não deu para reservar a comanda: ${r.reason}.`);
    }
    return done;
  };
  /** A venda não gravou: as reservas automáticas dela saem (em segundo plano). */
  const undo = (h: Handle, commands: string[]) => {
    if (!group || nodeH !== h) return;
    for (const c of commands) void group.release(c, "venda não gravada", false).catch(() => null);
  };

  /** Venda cancelada no StarChef: reabre no grupo o que ela pagou de comanda. */
  const cancelled = (h: Handle, sale: string) => { if (group && nodeH === h) void group.reopenSale(sale).catch(() => undefined); };

  return {
    beforeSale,
    cancelled,
    undo,
    /** A venda foi gravada: o "paga" das comandas dela vai já ao grupo. */
    paid: () => void group?.settle().catch(() => undefined),
    /** Entrou, saiu ou trocou de loja: segue na hora. */
    follow: () => void follow().catch((e: unknown) => console.error("[rede]", e instanceof Error ? e.message : "erro")),
    /** Para o relatório ao StarChef: a chave e o endereço desta instalação na rede da loja. */
    report: () => (me && node ? { publicKey: me.publicKey, address: node.address, port: node.port } : me ? { publicKey: me.publicKey, address: null, port: null } : null),
    /** Logo depois de uma operação de comanda: vai já aos colegas (sem esperar o ciclo de 2 s). */
    capture: () => node?.capture(),
    stop: () => { clearInterval(timer); group?.stop(); node?.stop(); node = null; group = null; },
  };
}
