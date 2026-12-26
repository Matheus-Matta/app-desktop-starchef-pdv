/**
 * Liga o nó da rede (`node.ts`) ao fechamento da comanda (`closing.ts`) para a loja aberta: responde aos pedidos dos
 * colegas, aceita para o grupo os lançamentos fora de um fechamento, conta quem confirmou as operações deste caixa,
 * troca o que foi decidido com quem esteve fora e leva ao grupo o "paga" das vendas que este caixa gravou.
 */
import { randomUUID } from "node:crypto";

import type { Handle } from "../database/index.ts";
import * as C from "./closing.ts";
import type { LanNode } from "./node.ts";
import { audit, type Q } from "../services/common.ts";

export class StoreGroup {
  readonly net: C.Net;
  private readonly node: LanNode;
  private readonly h: Handle;
  private timer: NodeJS.Timeout | null = null;
  constructor(node: LanNode, h: Handle, /** outro caixa reservou, cobrou ou liberou uma comanda: as telas daqui mudam */ onChange?: () => void) {
    this.node = node;
    this.h = h;
    this.net = {
      self: node.self,
      members: () => node.members(),
      ask: (m, body, ms) => (m === node.self ? Promise.resolve(C.answer(h, body)) : node.request(m, body, ms)),
      tell: (body) => node.tell(body),
    };
    // "aceitei" vale pelo colega autenticado do canal, não pelo nome que vem na mensagem
    node.onRequest((from, body) => {
      const r = C.answer(h, body.t === "acked" ? { ...body, by: from } : body, (events) => node.acceptSigned(events));
      if (body.t === "learn" || body.t === "decisions") onChange?.();
      return r;
    });
    // em lotes (loja movimentada: milhares de decisões passariam do limite de um quadro e a conexão cairia sempre);
    // dos últimos 2 dias — a mais velha que alguém precise, ele recupera do grupo ao reservar
    node.onAttach((peer) => {
      const all = C.decisions(h, Date.now() - 2 * 86_400_000);
      for (let i = 0; i < all.length; i += 300) void node.request(peer, { t: "decisions", list: all.slice(i, i + 300) }, 5_000);
    });
    node.onEvents((events) => {
      if (!h.raw.open) return;
      const acked = [...C.ackOpen(h, events), ...C.ackPending(h)];
      if (acked.length) node.tell({ t: "acked", by: node.self, list: acked });
    });
    this.timer = setInterval(() => void this.settle().catch((e: unknown) => console.error("[rede] pendências do fechamento", e instanceof Error ? e.message : "erro")), 5_000);
    this.timer.unref();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** Quantos membros a loja tem (este caixa e os colegas da lista). 1 = sozinho: não há o que combinar. */
  get size() { return this.node.members().length; }
  /** Quantos estão ao alcance agora (este e os conectados). */
  get reachable() { return 1 + this.node.members().filter((m) => m !== this.node.self && this.node.connected(m)).length; }

  /** Reserva a comanda para este caixa cobrar. A tentativa fica guardada: abrir de novo a mesma comanda reaproveita. */
  async reserve(command: string): Promise<C.ReserveResult> {
    const key = `lan.attempt:${command}`;
    const saved = (this.h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(key) as { v: string } | undefined)?.v;
    const attempt = saved ?? randomUUID();
    if (!saved) this.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,datetime('now'))").run(key, attempt);
    // O que este caixa acabou de lançar ainda pode estar só na fila (a captura roda a cada 2 s): entra na rede antes da
    // reserva, senão fica fora dela e a venda que o traz é recusada ("chegou depois").
    this.node.capture();
    return C.reserve(this.h, this.net, command, attempt, (events) => this.node.acceptSigned(events));
  }

  /**
   * Libera a reserva desta comanda. `forced`: o gerente libera a de OUTRO caixa que não responde (só quando se sabe
   * que ele não cobrou: a decisão é do grupo, e o "paga" dele não entra depois).
   */
  async release(command: string, by: string, forced: boolean): Promise<C.Outcome | null> {
    const held = C.holderOf(this.h, command);
    if (!held) return { released: by };
    if (!forced && held.holder !== this.node.self) return null;
    // A venda desta vez já foi gravada aqui e o "paga" ainda está a caminho do grupo: liberar agora deixaria os itens
    // como não cobrados (e outro caixa os cobraria de novo). Leva o "paga" já.
    const paying = C.unfinishedPaid(this.h).find((x) => x.command === command && x.slot === held.slot);
    if (paying && held.holder === this.node.self) {
      const out = paying.known ?? await C.finish(this.h, this.net, command, held.slot, { paid: paying.sale, ...(paying.items ? { items: paying.items } : {}), ...(paying.at ? { at: paying.at } : {}) });
      if (out) this.close(paying, out);
      return out;
    }
    const out = await C.finish(this.h, this.net, command, held.slot, { released: by, ...(forced ? { forced: true } : {}) });
    if (out?.released) this.h.raw.prepare("DELETE FROM settings WHERE key=?").run(`lan.attempt:${command}`);
    return out;
  }

  /**
   * A venda foi cancelada no StarChef: as vezes de comanda que ela pagou são reabertas no grupo (os itens voltam a ser
   * cobráveis em qualquer caixa). Sem a maioria agora, fica anotado e é refeito a cada 5 s.
   */
  async reopenSale(sale: string) {
    // Anotada ANTES de perguntar ao grupo, e a lista é relida a cada gravação: a queda no meio, ou outra venda cancelada
    // ao mesmo tempo, não pode apagar esta (os itens ficariam como pagos na loja para sempre).
    this.reopening((l) => l.add(sale));
    // O "paga" dela ainda a caminho do grupo: fica anotada até ele entrar (reabrir antes não acharia nada, e a comanda
    // terminaria paga por uma venda cancelada).
    let ok = !C.unfinishedPaid(this.h).some((x) => x.sale === sale);
    for (const x of C.slotsPaidBy(this.h, sale)) ok = (await C.reopen(this.h, this.net, x.command, x.slot, sale).catch(() => false)) && ok;
    if (ok && this.h.raw.open) this.reopening((l) => l.delete(sale));
  }
  /** As vendas canceladas que ainda esperam a reabertura no grupo; `change` muda a lista e grava. */
  private reopening(change?: (list: Set<string>) => void): string[] {
    let saved: unknown = [];
    try { saved = JSON.parse((this.h.raw.prepare("SELECT value v FROM settings WHERE key='lan.reopen'").get() as { v: string } | undefined)?.v ?? "[]"); } catch { /* ilegível: recomeça */ }
    const list = new Set((Array.isArray(saved) ? saved : []).filter((s): s is string => typeof s === "string"));
    if (change) {
      change(list);
      this.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.reopen',?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify([...list]));
    }
    return [...list];
  }

  /**
   * Leva ao grupo o que está pendente. Chamado logo depois de cada venda (senão a comanda ficaria "em cobrança" para os
   * colegas, sem aceitar lançamento, até o próximo ciclo) e a cada 5 s, para o que não deu. Um por vez.
   */
  settle(): Promise<void> {
    if (this.settling) { this.again = true; return this.settling; }
    return (this.settling = (async () => { do { this.again = false; await this.retryPaid(); } while (this.again); })().finally(() => { this.settling = null; }));
  }
  private settling: Promise<void> | null = null;
  private again = false;

  /** As vendas gravadas aqui cuja vez ainda não foi fechada no grupo ("paga"): tenta de novo até a maioria aprender. */
  private async retryPaid() {
    if (!this.h.raw.open) return;
    for (const s of this.reopening()) await this.reopenSale(s).catch(() => undefined);
    for (const x of C.unfinishedPaid(this.h)) {
      const out = x.known ?? await C.finish(this.h, this.net, x.command, x.slot, { paid: x.sale, ...(x.items ? { items: x.items } : {}), ...(x.at ? { at: x.at } : {}) }).catch(() => null);
      if (out) this.close(x, out);
    }
  }

  /** O grupo decidiu esta vez: sai da lista, e o que não bate com o que foi cobrado aqui vai para a conferência (F9). */
  private close(x: { command: string; slot: number; sale: string }, out: C.Outcome) {
    if (!this.h.raw.open) return;
    // relido: outra venda da mesma comanda pode ter entrado na vez enquanto o grupo decidia
    const now = C.unfinishedPaid(this.h).find((y) => y.command === x.command && y.slot === x.slot);
    C.rememberPaying(this.h, null, x);
    this.h.raw.prepare("DELETE FROM settings WHERE key=?").run(`lan.attempt:${x.command}`);
    if (!now) return; // já fechada por outra chamada
    const known = new Set(out.items ?? []), missing = out.paid && out.items ? (now.items ?? []).filter((i) => !known.has(i)).length : 0;
    if (out.paid && missing === 0) return;
    // a venda vale (o cliente pagou), mas o grupo liberou a comanda (ou não soube destes itens): alguém pode cobrar de novo
    const why = out.paid ? `a vez ${x.slot} terminou sem ${missing} item(ns) cobrados aqui` : `a vez ${x.slot} foi liberada (${out.released ?? "?"}) depois desta venda gravada aqui`;
    audit(this.h.db as unknown as Q, "lan.conflict", "sale", x.sale, `Comanda ${x.command}: ${why}. Confira se os itens não foram cobrados de novo.`, null);
    this.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.conflicts',?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1, updated_at=excluded.updated_at").run("1");
  }
}
