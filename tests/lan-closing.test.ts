import assert from "node:assert/strict";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { edPublic, identityFrom, newIdentityPem } from "../src/main/lan/channel.ts";
import * as C from "../src/main/lan/closing.ts";
import { acceptRemote, captureOwn, type LanEvent } from "../src/main/lan/store.ts";
import { enqueue, type Q } from "../src/main/services/common.ts";

const CMD = "cmd-150";

/** Três caixas em memória; `down` simula caixa desligado ou fora da rede (não responde). */
function store() {
  const ids = ["pdv01", "pdv02", "pdv03"] as const;
  const boxes = Object.fromEntries(ids.map((id) => [id, { id, h: open(":memory:"), me: identityFrom(id, newIdentityPem()) }])) as Record<(typeof ids)[number], { id: string; h: ReturnType<typeof open>; me: ReturnType<typeof identityFrom> }>;
  const down = new Set<string>();
  const keyOf = (id: string) => (boxes[id as keyof typeof boxes] ? edPublic(boxes[id as keyof typeof boxes].me.publicKey) : null);
  for (const b of Object.values(boxes)) captureOwn(b.h, b.me);
  const deliver = (to: string, events: LanEvent[]) => { const b = boxes[to as keyof typeof boxes]; const acc = acceptRemote(b.h, events, keyOf); C.ackOpen(b.h, acc); };
  const net = (self: string): C.Net => ({
    self, members: () => [...ids],
    ask: async (m, body) => (down.has(m) || (down.has(self) && m !== self) ? null : C.answer(boxes[m as keyof typeof boxes].h, body, (ev) => deliver(m, ev as LanEvent[]))),
    tell: (body) => { for (const m of ids) if (m !== self && !down.has(m)) C.answer(boxes[m].h, body); },
  });
  /** Lança na comanda no caixa `at` e espalha para `to` (quem estiver ligado aceita, se a comanda não estiver em fechamento). */
  const launch = (at: keyof typeof boxes, item: string, cents: number, to: string[]) => {
    const b = boxes[at];
    enqueue(b.h.db as unknown as Q, { eventType: "command.items", entityType: "command", entityId: CMD, operatorId: "op-" + at, payload: { item: { id: item, productId: "p", description: item, unit: "UN", qtyMilli: 1000, unitCents: cents, note: "" } } });
    const ev = captureOwn(b.h, b.me);
    C.ackOpen(b.h, ev);
    for (const t of to) if (!down.has(t)) deliver(t, ev);
    return ev;
  };
  const reserve = (at: keyof typeof boxes, attempt = `t-${at}`) => C.reserve(boxes[at].h, net(at), CMD, attempt, (ev) => deliver(at, ev));
  return { boxes, down, net, launch, reserve };
}

test("duas cobranças ao mesmo tempo: o grupo decide uma só; a outra vê quem cobra", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const [a, b] = await Promise.all([s.reserve("pdv02"), s.reserve("pdv03")]);
  const wins = [a, b].filter((r) => r.ok);
  assert.equal(wins.length, 1, "uma cobrança só");
  const loser = [a, b].find((r) => !r.ok) as { ok: false; reason: string; holder?: string };
  assert.equal(loser.reason, "em cobrança");
  for (const x of Object.values(s.boxes)) assert.equal(C.holderOf(x.h, CMD)?.holder ?? C.holderOf(s.boxes.pdv02.h, CMD)?.holder, C.holderOf(s.boxes.pdv02.h, CMD)?.holder);
});

test("exemplo do doc 10: prato do PDV 01 e bebida do PDV 02 confirmados; o 01 desliga; o 03 cobra R$ 59,94 uma vez", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  s.launch("pdv02", "bebida", 800, ["pdv01", "pdv03"]);
  s.down.add("pdv01");
  const r = await s.reserve("pdv03");
  assert.ok(r.ok, JSON.stringify(r));
  const total = (r as { items: LanEvent[] }).items.reduce((a, e) => a + Number(e.payload.unitCents), 0);
  assert.equal(total, 5994);
  // pagou: a vez termina paga; o PDV 02 não consegue cobrar de novo
  assert.deepEqual(await C.finish(s.boxes.pdv03.h, s.net("pdv03"), CMD, (r as { slot: number }).slot, { paid: "venda-03" }), { paid: "venda-03" });
  const again = await s.reserve("pdv02");
  assert.ok(again.ok, "nova vez da comanda (o próximo cliente)");
  assert.deepEqual((again as { items: LanEvent[] }).items, [], "nada do que foi pago volta a ser cobrado");
});

test("com 2 de 3 caixas cobra; sozinho não", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  s.down.add("pdv02");
  s.down.add("pdv03");
  const alone = await s.reserve("pdv01");
  assert.equal(alone.ok, false);
  assert.match((alone as { reason: string }).reason, /sem a maioria dos caixas da loja \(2 de 3\)/);
  s.down.delete("pdv02");
  assert.ok((await s.reserve("pdv01")).ok);
});

test("item confirmado pela maioria nunca fica de fora, mesmo com quem lançou desligado e quem cobra sem tê-lo recebido", async () => {
  const s = store();
  // o 01 lança e só o 02 recebe (o 03 estava com a rede ruim): maioria 01+02 confirmou
  s.launch("pdv01", "prato", 5194, ["pdv02"]);
  s.down.add("pdv01");
  const r = await s.reserve("pdv03");
  assert.ok(r.ok);
  assert.deepEqual((r as { items: LanEvent[] }).items.map((e) => e.item), ["prato"], "o 02 contou o prato na promessa");
});

test("lançamento que chega durante a cobrança não entra nela: fica para a próxima vez, e o fechamento não se perde", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const r = await s.reserve("pdv03");
  assert.ok(r.ok);
  // garçom no 02 lança uma sobremesa enquanto o 03 está no pagamento
  const [late] = s.launch("pdv02", "sobremesa", 1500, ["pdv01", "pdv03"]);
  for (const b of Object.values(s.boxes)) {
    const acked = (b.h.raw.prepare("SELECT acked FROM lan_events WHERE origin=? AND seq=?").get(late!.origin, late!.seq) as { acked: number } | undefined)?.acked;
    assert.equal(acked ?? 0, 0, `${b.id}: em fechamento, não aceita`);
  }
  await C.finish(s.boxes.pdv03.h, s.net("pdv03"), CMD, (r as { slot: number }).slot, { paid: "v" });
  for (const b of Object.values(s.boxes)) C.ackPending(b.h);
  const next = await s.reserve("pdv01");
  assert.deepEqual((next as { items: LanEvent[] }).items.map((e) => e.item), ["sobremesa"], "a sobremesa vai na próxima vez, para conferir");
});

test("gerente libera a vez de um caixa que sumiu; se o caixa voltar com o 'paga', vale o que o grupo decidiu primeiro", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const r = await s.reserve("pdv03");
  s.down.add("pdv03");
  const forced = await C.finish(s.boxes.pdv02.h, s.net("pdv02"), CMD, (r as { slot: number }).slot, { released: "gerente", forced: true });
  assert.deepEqual(forced, { released: "gerente", forced: true });
  s.down.delete("pdv03");
  const late = await C.finish(s.boxes.pdv03.h, s.net("pdv03"), CMD, (r as { slot: number }).slot, { paid: "v-03" });
  assert.deepEqual(late, { released: "gerente", forced: true }, "uma decisão só: o 03 fica sabendo e a venda dele vai para conferência");
});

test("promessa abandonada (quem ia cobrar caiu antes de propor) expira e não segura a comanda", () => {
  const s = store();
  const h = s.boxes.pdv02.h;
  const t0 = Date.parse("2026-12-19T10:00:00Z");
  assert.equal(C.onPrepare(h, `res:${CMD}:1`, C.ballot(1, "pdv03"), t0).ok, true);
  assert.equal(C.fenced(h, CMD, t0 + 1_000), true);
  assert.equal(C.fenced(h, CMD, t0 + 61_000), false, "60 s sem aceite: expirou");
  assert.equal(C.onAccept(h, `res:${CMD}:1`, C.ballot(1, "pdv03"), { holder: "pdv03" }).ok, false, "o aceite atrasado de quem caiu é recusado");
});

test("40 rodadas com os três tentando cobrar ao mesmo tempo e caixas caindo ao acaso: nunca duas reservas, nunca decisões diferentes", async () => {
  for (let round = 0; round < 40; round++) {
    const s = store();
    s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
    const ids = ["pdv01", "pdv02", "pdv03"] as const;
    const victim = ids[round % 3]!;
    const results = await Promise.all(ids.map(async (id, i) => {
      if (round % 4 === 1 && i === 0) s.down.add(victim);
      await new Promise((r) => setTimeout(r, (round * 7 + i * 3) % 5));
      return s.reserve(id);
    }));
    s.down.clear();
    assert.ok(results.filter((r) => r.ok).length <= 1, `rodada ${round}: no máximo uma cobrança`);
    const seen = new Set(ids.map((id) => (s.boxes[id].h.raw.prepare("SELECT decided FROM lan_paxos WHERE key=?").get(`res:${CMD}:1`) as { decided: string | null } | undefined)?.decided).filter(Boolean));
    assert.ok(seen.size <= 1, `rodada ${round}: os caixas não divergem`);
  }
});

test("caixa que estava fora quando a vez anterior foi paga NÃO cobra de novo os itens dela", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const r = await s.reserve("pdv02");
  assert.ok(r.ok);
  s.down.add("pdv03");
  await C.finish(s.boxes.pdv02.h, s.net("pdv02"), CMD, (r as { slot: number }).slot, { paid: "v-02" });
  s.down.delete("pdv03");
  const again = await s.reserve("pdv03");
  assert.ok(again.ok, JSON.stringify(again));
  assert.deepEqual((again as { items: LanEvent[] }).items, [], "o prato já foi pago no 02");
});

test("buraco nas vezes: o caixa que conhece a vez 2 e nunca soube da 1 NÃO cobra de novo os itens da 1", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]); // o 03 recebeu e aceitou o prato
  s.down.add("pdv03");
  const one = await s.reserve("pdv01", "t1");
  await C.finish(s.boxes.pdv01.h, s.net("pdv01"), CMD, (one as { slot: number }).slot, { paid: "v1" });
  const two = await s.reserve("pdv02", "t2");
  await C.finish(s.boxes.pdv02.h, s.net("pdv02"), CMD, (two as { slot: number }).slot, { paid: "v2" });
  s.down.delete("pdv03");
  // só a vez 2 chega ao 03 (a mensagem da 1 se perdeu)
  for (const t of ["res", "out"]) C.onLearn(s.boxes.pdv03.h, `${t}:${CMD}:2`, JSON.parse((s.boxes.pdv02.h.raw.prepare("SELECT decided d FROM lan_paxos WHERE key=?").get(`${t}:${CMD}:2`) as { d: string }).d));
  const r = await s.reserve("pdv03", "t3");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal((r as { slot: number }).slot, 3);
  assert.deepEqual((r as { items: LanEvent[] }).items, [], "o prato já foi pago na vez 1");
});

test("cartão com 900 vezes: quem esteve fora se atualiza em partes (nenhuma resposta grande) e depois só pede o que falta", async () => {
  const s = store();
  const res = (k: number) => ({ holder: "pdv01", attempt: `a${k}`, at: "2026-12-20T10:00:00.000Z", items: [{ origin: "pdv01", seq: k, item: `i${k}` }] });
  for (const id of ["pdv01", "pdv02"] as const) s.boxes[id].h.raw.transaction(() => {
    for (let k = 1; k <= 900; k++) { C.onLearn(s.boxes[id].h, `res:${CMD}:${k}`, res(k)); C.onLearn(s.boxes[id].h, `out:${CMD}:${k}`, { paid: `v${k}` }); }
  })();
  let biggest = 0, total = 0;
  const net = s.net("pdv03"), counted: C.Net = { ...net, ask: async (m, b) => { const r = await net.ask(m, b); const n = JSON.stringify(r ?? null).length; biggest = Math.max(biggest, n); total += n; return r; } };
  const r = await C.reserve(s.boxes.pdv03.h, counted, CMD, "t", () => {});
  assert.ok(r.ok && r.slot === 901, JSON.stringify(r));
  assert.equal(C.paidItems(s.boxes.pdv03.h, CMD).size, 900);
  assert.ok(biggest < 100_000, `maior resposta: ${biggest}`);
  await C.finish(s.boxes.pdv03.h, counted, CMD, 901, { paid: "v901" });
  total = 0;
  assert.ok((await C.reserve(s.boxes.pdv03.h, counted, CMD, "t2", () => {})).ok);
  assert.ok(total < 10_000, `em dia, quase nada trafega: ${total}`);
});

test("colega sem energia (ainda 'conectado', mas mudo): com a maioria respondendo, a cobrança não espera por ele", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const net = s.net("pdv01");
  const mute: C.Net = { ...net, ask: (m, b) => (m === "pdv03" ? new Promise((r) => setTimeout(() => r(null), 3_000)) : net.ask(m, b)) };
  const t = Date.now();
  const r = await C.reserve(s.boxes.pdv01.h, mute, CMD, "t", () => {});
  assert.ok(r.ok && r.items.length === 1);
  assert.ok(await C.finish(s.boxes.pdv01.h, mute, CMD, 1, { paid: "v" }));
  assert.ok(Date.now() - t < 3_000, `reserva e desfecho em ${Date.now() - t} ms`);
});

test("'paga' aceito pela maioria mas ninguém aprendeu (quem pagou caiu na hora): quem reserva recupera e não cobra de novo", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const r = await s.reserve("pdv02");
  const key = `out:${CMD}:${(r as { slot: number }).slot}`, b = C.ballot(5, "pdv02");
  for (const id of ["pdv01", "pdv02"] as const) { C.onPrepare(s.boxes[id].h, key, b); C.onAccept(s.boxes[id].h, key, b, { paid: "v-02" }); }
  s.down.add("pdv02");
  const again = await s.reserve("pdv03");
  assert.ok(again.ok, JSON.stringify(again));
  assert.deepEqual((again as { items: LanEvent[] }).items, [], "recuperou o 'paga' do 01 e não cobrou o prato de novo");
  // e se ninguém aceitou desfecho nenhum: a comanda continua em cobrança no 02 (não se inventa o desfecho dele)
  const t = store();
  t.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  await t.reserve("pdv02");
  t.down.add("pdv02");
  const held = await t.reserve("pdv03");
  assert.deepEqual([held.ok, (held as { holder?: string }).holder], [false, "pdv02"]);
});

test("cobrança parcial com a comanda reservada: o que não foi cobrado volta a ficar em aberto na próxima vez", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  s.launch("pdv01", "bebida", 800, ["pdv02", "pdv03"]);
  const r = await s.reserve("pdv03");
  await C.finish(s.boxes.pdv03.h, s.net("pdv03"), CMD, (r as { slot: number }).slot, { paid: "v-parcial", items: ["prato"] });
  const next = await s.reserve("pdv02");
  assert.deepEqual((next as { items: LanEvent[] }).items.map((e) => e.item), ["bebida"], "a bebida não foi cobrada: continua na comanda");
});

test("venda cobrada no fechamento da loja e cancelada depois no StarChef: os itens voltam a ser cobráveis em todos os caixas", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const r = await s.reserve("pdv03");
  await C.finish(s.boxes.pdv03.h, s.net("pdv03"), CMD, (r as { slot: number }).slot, { paid: "v-03", items: ["prato"] });
  assert.deepEqual([...C.paidItems(s.boxes.pdv02.h, CMD)], ["prato"]);
  assert.deepEqual(C.slotsPaidBy(s.boxes.pdv03.h, "v-03"), [{ command: CMD, slot: (r as { slot: number }).slot }]);
  assert.equal(await C.reopen(s.boxes.pdv03.h, s.net("pdv03"), CMD, (r as { slot: number }).slot, "v-03"), true);
  assert.deepEqual([...C.paidItems(s.boxes.pdv02.h, CMD)], [], "o 02 soube da reabertura");
  const again = await s.reserve("pdv02");
  assert.deepEqual((again as { items: LanEvent[] }).items.map((e) => e.item), ["prato"], "cobra de novo");
});

test("comandas reservadas por este caixa e sem desfecho (para avisar ao sair do app)", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  const r = await s.reserve("pdv03");
  assert.equal(C.heldBy(s.boxes.pdv03.h, "pdv03"), 1);
  assert.equal(C.heldBy(s.boxes.pdv02.h, "pdv02"), 0);
  await C.finish(s.boxes.pdv03.h, s.net("pdv03"), CMD, (r as { slot: number }).slot, { released: "op" });
  assert.equal(C.heldBy(s.boxes.pdv03.h, "pdv03"), 0);
});

test("o item que este caixa acabou de ver fechado no StarChef não entra na reserva, mesmo antes de o aviso sair ao grupo", async () => {
  const s = store();
  s.launch("pdv01", "prato", 5194, ["pdv02", "pdv03"]);
  s.launch("pdv01", "suco", 900, ["pdv02", "pdv03"]);
  // a leitura do StarChef no PDV 03 não trouxe o prato (pago sem internet em outro caixa): anotado para avisar na próxima captura
  s.boxes.pdv03.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lan.cloudclosed',?,'')").run(JSON.stringify([{ command: CMD, item: "prato" }]));
  const r = await s.reserve("pdv03");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual((r as { items: LanEvent[] }).items.map((e) => e.item), ["suco"], "o prato pago não é cobrado de novo");
});
