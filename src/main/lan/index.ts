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
import { fetchPeers, loadPeers, savePeers } from "./peers.ts";

const KEY = "lan.identity";

export function startLan(handle: Register, session: SessionService, installationId: string, onChange: () => void) {
  const allowed = app.isPackaged ? process.env.STARCHEF_REDE !== "0" : process.env.STARCHEF_REDE === "1";
  let me: Identity | null = null, node: LanNode | null = null, nodeH: Handle | null = null, why = allowed ? "" : "Rede da loja desligada neste modo (desenvolvimento).";
  let fetchedAt = 0, busy: Promise<void> | null = null;

  const identity = (allowed ? sealed.get(KEY).then(async (pem) => {
    let p = pem;
    if (!p) { p = newIdentityPem(); await sealed.set(KEY, p); }
    me = identityFrom(installationId, p);
  }) : Promise.resolve()).catch((e: unknown) => { why = `Sem o cofre do sistema para a chave da rede (${e instanceof Error ? e.message : "erro"}).`; });

  /** Acompanha a loja aberta: liga o nó dela, desliga o da anterior; com internet, baixa a lista de colegas. */
  const follow = (): Promise<void> => (busy ??= (async () => {
    await identity;
    const info = session.info(), h = info ? session.handle() : null;
    if (h !== nodeH) {
      node?.stop();
      node = null;
      nodeH = null;
      if (h && me) {
        const n = new LanNode({ me, h, peers: () => (h.raw.open ? loadPeers(h) : []), onChange, log: (m) => console.log(m) });
        try { await n.start(); node = n; nodeH = h; why = ""; } catch (e) { why = e instanceof Error ? e.message : "A rede da loja não abriu."; n.stop(); }
      }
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
  void follow();

  handle("lan:status", () => resultAsync(async (): Promise<LanStatus> => { session.handle(); return { on: !!node, port: node?.port ?? null, address: node?.address ?? null, peers: node?.status() ?? [], reason: why }; }));

  return {
    /** Entrou, saiu ou trocou de loja: segue na hora. */
    follow: () => void follow(),
    /** Para o relatório ao StarChef: a chave e o endereço desta instalação na rede da loja. */
    report: () => (me && node ? { publicKey: me.publicKey, address: node.address, port: node.port } : me ? { publicKey: me.publicKey, address: null, port: null } : null),
    /** Logo depois de uma operação de comanda: vai já aos colegas (sem esperar o ciclo de 2 s). */
    capture: () => node?.capture(),
    stop: () => { clearInterval(timer); node?.stop(); node = null; },
  };
}
