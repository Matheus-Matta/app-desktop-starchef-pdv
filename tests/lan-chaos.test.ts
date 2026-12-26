/**
 * Fechamento da comanda com falhas sorteadas (semente fixa: o mesmo cenário sempre). Mensagem perdida na ida ou na volta,
 * atraso, caixa fora do ar, lançamento e cobrança ao mesmo tempo. Depois de cada cenário, as garantias que protegem o
 * dinheiro: uma decisão por vez, nenhum item pago duas vezes, nenhum item confirmado pela maioria esquecido, nenhum
 * item cancelado cobrado. Inclui caixa que cai logo depois de receber (o "paga" chega tarde) e venda cancelada.
 * Mais cenários: STARCHEF_CAOS=2000 node --test tests/lan-chaos.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { edPublic, identityFrom, newIdentityPem } from "../src/main/lan/channel.ts";
import * as C from "../src/main/lan/closing.ts";
import { acceptRemote, captureOwn, type LanEvent } from "../src/main/lan/store.ts";
import { enqueue, type Q } from "../src/main/services/common.ts";

const CMD = "cmd";
function prng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const KEYS = Array.from({ length: 5 }, newIdentityPem);

async function scenario(seed: number) {
  const rnd = prng(seed), pick = <T,>(l: T[]) => l[Math.floor(rnd() * l.length)]!;
  const n = pick([3, 3, 3, 4, 5]), loss = pick([0, 0.1, 0.3]), ids = Array.from({ length: n }, (_, i) => `pdv${i + 1}`), need = Math.floor(n / 2) + 1;
  const box = new Map(ids.map((id, i) => [id, { h: open(":memory:"), me: identityFrom(id, KEYS[i]!) }]));
  const keyOf = (id: string) => (box.has(id) ? edPublic(box.get(id)!.me.publicKey) : null);
  for (const b of box.values()) captureOwn(b.h, b.me);
  const down = new Set<string>(), gap = () => new Promise<void>((r) => setImmediate(r));
  const take = (to: string, ev: LanEvent[]) => { const h = box.get(to)!.h; C.ackOpen(h, acceptRemote(h, ev, keyOf)); };
  const net = (self: string): C.Net => ({ self, members: () => ids,
    ask: async (m, body) => {
      if (m === self) return C.answer(box.get(m)!.h, body, (ev) => take(m, ev as LanEvent[]));
      for (let i = Math.floor(rnd() * 3); i > 0; i--) await gap();
      if (down.has(m) || down.has(self) || rnd() < loss) return null; // perdida na ida
      const r = JSON.parse(JSON.stringify(C.answer(box.get(m)!.h, body, (ev) => take(m, ev as LanEvent[])))) as unknown;
      for (let i = Math.floor(rnd() * 3); i > 0; i--) await gap();
      return rnd() < loss ? null : r; // processada lá e perdida na volta
    },
    tell: (body) => { for (const m of ids) if (m !== self && !down.has(m) && !down.has(self) && rnd() >= loss) C.answer(box.get(m)!.h, JSON.parse(JSON.stringify(body)) as Record<string, unknown>); } });
  const acked = (item: string) => ids.filter((id) => box.get(id)!.h.raw.prepare("SELECT 1 FROM lan_events WHERE item=? AND type='items' AND acked=1").get(item)).length;

  const everPaid = new Set<string>(), launched: string[] = [], paidBy = new Map<string, string[]>(), log: string[] = [];
  const launch = async (at: string) => {
    const item = `i${launched.length + 1}`, b = box.get(at)!;
    launched.push(item);
    enqueue(b.h.db as unknown as Q, { eventType: "command.items", entityType: "command", entityId: CMD, operatorId: "o", payload: { item: { id: item, productId: "p", description: item, unit: "UN", qtyMilli: 1000, unitCents: 100, note: "" } } });
    const ev = captureOwn(b.h, b.me);
    C.ackOpen(b.h, ev);
    for (const t of ids) if (t !== at) { await gap(); if (!down.has(t) && !down.has(at) && rnd() >= loss) take(t, ev); }
    log.push(`${at} lança ${item}`);
  };
  const voids = new Set<string>(), late: { at: string; slot: number; out: C.Outcome }[] = [], settled: { at: string; slot: number; out: C.Outcome }[] = [];
  const voidSure = (item: string) => ids.filter((id) => box.get(id)!.h.raw.prepare("SELECT 1 FROM lan_events WHERE item=? AND type='void' AND acked=1").get(item)).length >= need;
  const cancel = async (at: string) => {
    const b = box.get(at)!, mine = C.openEvents(b.h, CMD).filter((e) => e.type === "items" && !voids.has(e.item));
    if (!mine.length) return;
    const item = pick(mine).item;
    voids.add(item);
    enqueue(b.h.db as unknown as Q, { eventType: "command.void", entityType: "command", entityId: CMD, operatorId: "o", payload: { itemId: item } });
    const ev = captureOwn(b.h, b.me);
    C.ackOpen(b.h, ev);
    for (const t of ids) if (t !== at) { await gap(); if (!down.has(t) && !down.has(at) && rnd() >= loss) take(t, ev); }
    log.push(`${at} cancela ${item}`);
  };
  // a venda inteira cancelada no StarChef: os itens dela voltam a ser cobráveis (e cobrar de novo não é cobrança dupla)
  const refund = async () => {
    const x = settled.splice(Math.floor(rnd() * settled.length), 1)[0];
    if (!x) return;
    for (const i of x.out.items!) paidBy.delete(i);
    const done = await C.reopen(box.get(x.at)!.h, net(x.at), CMD, x.slot, x.out.paid!);
    log.push(`${x.out.paid} cancelada (${done ? "reaberta" : "sem maioria"})`);
  };
  let sale = 0;
  const charge = async (at: string) => {
    const h = box.get(at)!.h, sure = launched.filter((i) => acked(i) >= need); // confirmados pela maioria ANTES de cobrar
    const gone = [...voids].filter(voidSure);
    const r = await C.reserve(h, net(at), CMD, `${at}-${++sale}`, (ev) => take(at, ev));
    log.push(`${at} reserva: ${r.ok ? r.items.map((e) => e.item).join(",") : r.reason}`);
    if (!r.ok) return;
    const all = r.items.map((e) => e.item);
    for (const i of sure) assert.ok(all.includes(i) || paidBy.has(i) || voids.has(i) || everPaid.has(i), `${i} estava confirmado na loja e ficou de fora da cobrança de ${at}`);
    for (const i of gone) assert.ok(!all.includes(i), `${i} foi cancelado na loja e entrou na cobrança de ${at}`);
    await gap();
    const what = rnd();
    const out: C.Outcome = what < 0.25 ? { released: at } : { paid: `v${sale}`, items: what < 0.5 ? all.filter(() => rnd() < 0.5) : all };
    if (out.paid) for (const i of out.items!) { everPaid.add(i); paidBy.set(i, [...(paidBy.get(i) ?? []), out.paid]); } // a venda existe já, antes de o grupo saber
    log.push(`${at} ${JSON.stringify(out)}`);
    if (rnd() < 0.15) { down.add(at); late.push({ at, slot: r.slot, out }); log.push(`${at} cai antes de avisar o grupo`); return; }
    for (let t = 0; t < 12; t++) { if (await C.finish(h, net(at), CMD, r.slot, out)) { if (out.paid) settled.push({ at, slot: r.slot, out }); return; } down.delete(at); await gap(); }
  };
  const why = () => `semente ${seed}, ${n} caixas, perda ${loss}\n${log.join("\n")}`;
  try {
    for (let s = 0; s < 14; s++) {
      if (rnd() < 0.25) { down.clear(); if (rnd() < 0.6) down.add(pick(ids)); }
      const jobs = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => (rnd() < 0.5 ? launch(pick(ids)) : rnd() < 0.8 ? charge(pick(ids)) : rnd() < 0.5 ? cancel(pick(ids)) : refund()));
      await Promise.all(jobs);
      // quem caiu depois de receber volta e leva o desfecho ao grupo
      for (const x of late.splice(0)) if (down.has(x.at) || !(await C.finish(box.get(x.at)!.h, net(x.at), CMD, x.slot, x.out))) late.push(x); else if (x.out.paid) settled.push(x);
      for (const b of box.values()) C.ackPending(b.h);
      for (const [i, sales] of paidBy) assert.ok(sales.length === 1, `${i} cobrado ${sales.length} vezes: ${sales.join(", ")}`);
      const decided = new Map<string, Set<string>>();
      for (const b of box.values()) for (const r of b.h.raw.prepare("SELECT key, decided FROM lan_paxos WHERE decided IS NOT NULL").all() as { key: string; decided: string }[]) decided.set(r.key, (decided.get(r.key) ?? new Set()).add(r.decided));
      for (const [k, v] of decided) assert.equal(v.size, 1, `duas decisões em ${k}`);
    }
  } catch (e) { throw new Error(`${e instanceof Error ? e.message : String(e)}\n${why()}`); }
  for (const b of box.values()) b.h.raw.close();
  return paidBy.size;
}

test("fechamento com falhas sorteadas: nunca cobra duas vezes, nunca decide duas coisas, nunca esquece item confirmado", async () => {
  let paid = 0;
  const total = Number(process.env.STARCHEF_CAOS ?? 60);
  for (let seed = 1; seed <= total; seed++) paid += await scenario(seed);
  assert.ok(paid > total, "os cenários cobram de verdade");
});
