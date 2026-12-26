import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { acceptChannel, connectChannel, edPublic, identityFrom, newIdentityPem, signObject } from "../src/main/lan/channel.ts";
import { LanNode } from "../src/main/lan/node.ts";
import type { Peer } from "../src/main/lan/peers.ts";
import { acceptRemote, captureOwn, peerItems } from "../src/main/lan/store.ts";
import { enqueue, type Q } from "../src/main/services/common.ts";

const COMANDA = "cmd-150";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (cond()) return;
  throw new Error(`Tempo esgotado: ${what}`);
}

type Box = { id: string; name: string; h: ReturnType<typeof open>; me: ReturnType<typeof identityFrom>; node: LanNode | null };
function box(id: string, name: string): Box {
  return { id, name, h: open(":memory:"), me: identityFrom(id, newIdentityPem()), node: null };
}
/** A lista de cada caixa: os outros, com a chave e a porta de agora (o que o StarChef e o aviso na rede dariam). */
const peersOf = (all: Box[], me: Box) => (): Peer[] => all.filter((b) => b !== me).map((b) => ({ id: b.id, name: b.name, key: b.me.publicKey, address: "127.0.0.1", port: b.node?.port ?? null }));
async function start(all: Box[], b: Box) {
  b.node = new LanNode({ me: b.me, h: b.h, peers: peersOf(all, b), port: 0, loopbackOnly: true });
  await b.node.start();
}
function launch(b: Box, itemId: string, grams: number) {
  enqueue(b.h.db as unknown as Q, { eventType: "command.items", entityType: "command", entityId: COMANDA, operatorId: "u",
    payload: { item: { id: itemId, productId: "kilo", description: "Refeição por Kilo", unit: "KG", qtyMilli: grams, unitCents: 7990, note: "" }, weighing: { id: "w", scale: null, code: "150", grams, tareGrams: 0 } } });
}

test("rede da loja, três caixas: o prato pesado no PDV 01 aparece nos outros, o estado acompanha e um repassa o do outro", async () => {
  const a = box("a-pdv01", "PDV 01"), b = box("b-pdv02", "PDV 02"), c = box("c-pdv03", "PDV 03"), all = [a, b, c];
  try {
    await start(all, c); await start(all, b); await start(all, a);
    await until(() => a.node!.status().every((p) => p.connected) && b.node!.status().every((p) => p.connected), "os três se conectarem");

    // Sem internet, a balança do PDV 01 registra 650 g na comanda 150
    launch(a, "item-prato", 650);
    a.node!.capture();
    await until(() => peerItems(b.h, COMANDA).length === 1 && peerItems(c.h, COMANDA).length === 1, "o prato chegar no 02 e no 03");
    const [p] = peerItems(c.h, COMANDA);
    assert.deepEqual([p!.description, p!.qtyMilli, p!.unitCents, p!.origin, p!.state], ["Refeição por Kilo", 650, 7990, "a-pdv01", "local"]);
    assert.deepEqual(peerItems(a.h, COMANDA), [], "o próprio caixa não vê o seu como de colega");

    // O PDV 02 lança uma bebida; o 01 e o 03 veem
    enqueue(b.h.db as unknown as Q, { eventType: "command.items", entityType: "command", entityId: COMANDA, operatorId: "u",
      payload: { item: { id: "item-bebida", productId: "p2", description: "Bebida", unit: "UN", qtyMilli: 1000, unitCents: 800, note: "" } } });
    b.node!.capture();
    await until(() => peerItems(a.h, COMANDA).length === 1 && peerItems(c.h, COMANDA).length === 2, "a bebida chegar");

    // O StarChef recebeu o prato (fila do 01 enviada): o estado muda nos outros
    a.h.raw.prepare("UPDATE sync_outbox SET status='sent' WHERE json_extract(payload,'$.item.id')='item-prato'").run();
    a.node!.capture();
    await until(() => peerItems(c.h, COMANDA).find((x) => x.id === "item-prato")?.state === "cloud", "o estado 'recebido na nuvem' chegar");

    // Recuperação de pares: o 03 desliga; o 01 lança outro prato e desliga também; o 03 volta e recebe pelo 02
    c.node!.stop();
    launch(a, "item-prato-2", 300);
    a.node!.capture();
    await until(() => peerItems(b.h, COMANDA).some((x) => x.id === "item-prato-2"), "o 02 receber o segundo prato");
    a.node!.stop();
    await start(all, c);
    await until(() => peerItems(c.h, COMANDA).some((x) => x.id === "item-prato-2"), "o 03 receber do 02 o prato do 01 (desligado)");

    // Cancelado no 01 antes de ir ao StarChef (saiu da fila): some nos colegas
    a.h.raw.prepare("DELETE FROM sync_outbox WHERE json_extract(payload,'$.item.id')='item-prato-2'").run();
    await start(all, a);
    await until(() => !peerItems(c.h, COMANDA).some((x) => x.id === "item-prato-2"), "o cancelamento chegar");
  } finally {
    for (const x of all) x.node?.stop();
  }
});

test("estranho não conversa: instalação fora da lista da loja é recusada, e chave errada também", async () => {
  const a = box("a", "A"), b = box("b", "B"), intruso = box("z", "Z");
  await start([a, b], a);
  try {
    const keys = (id: string) => (id === "b" ? edPublic(b.me.publicKey) : null);
    // o intruso tenta se passar por "b", sem a chave de "b"
    const fake = { ...intruso.me, id: "b" };
    const s = createConnection(a.node!.port!, "127.0.0.1");
    await new Promise((r) => s.once("connect", r));
    // o intruso nem chega a ser aceito: o caixa "a" confere a prova com a chave de "b" e fecha a conexão
    const ch = await connectChannel(s, fake, "a", (id) => (id === "a" ? edPublic(a.me.publicKey) : null));
    assert.equal(await ch.receive(), null, "a conexão foi fechada pelo caixa a");
    assert.equal(a.node!.status().find((p) => p.id === "b")?.connected, false);
    // um servidor que só conhece "b" recusa o "z"
    const { createServer } = await import("node:net");
    const srv = createServer((sock) => void acceptChannel(sock, b.me, keys).catch(() => undefined));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const s2 = createConnection((srv.address() as { port: number }).port, "127.0.0.1");
    await new Promise((r) => s2.once("connect", r));
    await assert.rejects(connectChannel(s2, intruso.me, "b", () => edPublic(b.me.publicKey)));
    srv.close();
  } finally {
    a.node?.stop();
  }
});

test("evento adulterado no caminho (ou de origem desconhecida) não entra", () => {
  const a = box("a", "A"), b = box("b", "B");
  launch(a, "item-1", 500);
  const [e] = captureOwn(a.h, a.me);
  captureOwn(b.h, b.me); // b sabe quem é ele
  const keyOf = (id: string) => (id === "a" ? edPublic(a.me.publicKey) : null);
  assert.equal(acceptRemote(b.h, [{ ...e, payload: { ...e!.payload, qtyMilli: 50 } }], keyOf).length, 0, "peso trocado: assinatura não confere");
  assert.equal(acceptRemote(b.h, [{ ...e, origin: "x" }], keyOf).length, 0, "origem desconhecida");
  const forged = { ...e!, origin: "a", seq: 99, rev: 99 };
  assert.equal(acceptRemote(b.h, [{ ...forged, sig: signObject({ ...forged, sig: undefined }, b.me.key) }], keyOf).length, 0, "assinado por outro em nome de a");
  assert.equal(acceptRemote(b.h, [e], keyOf).length, 1);
  assert.equal(acceptRemote(b.h, [e], keyOf).length, 0, "o mesmo de novo não conta");
});

test("fechamento pela rede de verdade (TCP): o 03 reserva com os outros; o 02 vê em cobrança; o 01 desligado não impede (2 de 3)", async () => {
  const { StoreGroup } = await import("../src/main/lan/group.ts");
  const { holderOf } = await import("../src/main/lan/closing.ts");
  const a = box("a-pdv01", "PDV 01"), b = box("b-pdv02", "PDV 02"), c = box("c-pdv03", "PDV 03"), all = [a, b, c];
  const groups = new Map<string, InstanceType<typeof StoreGroup>>();
  const up = async (x: Box) => { await start(all, x); groups.set(x.id, new StoreGroup(x.node!, x.h)); };
  try {
    await up(c); await up(b); await up(a);
    await until(() => a.node!.status().every((p) => p.connected) && b.node!.status().every((p) => p.connected), "os três se conectarem");
    launch(a, "item-prato", 650);
    a.node!.capture();
    await until(() => peerItems(b.h, COMANDA).length === 1 && peerItems(c.h, COMANDA).length === 1, "o prato chegar");
    await until(() => (c.h.raw.prepare("SELECT acked FROM lan_events WHERE item='item-prato'").get() as { acked: number }).acked === 1, "o 03 aceitar o prato");
    a.node!.stop(); groups.get(a.id)!.stop();
    await until(() => !b.node!.status().find((p) => p.id === a.id)!.connected, "o 02 perceber o 01 fora");
    const r = await groups.get(c.id)!.reserve(COMANDA);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual((r as { items: { item: string }[] }).items.map((e) => e.item), ["item-prato"]);
    await until(() => holderOf(b.h, COMANDA)?.holder === c.id, "o 02 aprender que está em cobrança no 03");
    const other = await groups.get(b.id)!.reserve(COMANDA);
    assert.equal(other.ok, false);
  } finally {
    for (const g of groups.values()) g.stop();
    for (const x of all) x.node?.stop();
  }
});

test("colega que caiu sem fechar a conexão (falta de energia) sai de 'conectado' no próximo ping", async () => {
  const { SILENT_MS } = await import("../src/main/lan/node.ts");
  const a = box("a", "A"), b = box("b", "B"), all = [a, b];
  try {
    await start(all, b); await start(all, a);
    await until(() => a.node!.status()[0]!.connected, "conectar");
    a.node!.heartbeat(Date.now() + SILENT_MS + 1_000); // nenhuma notícia de "b" desde então
    await until(() => !a.node!.status()[0]!.connected, "perceber o silêncio");
  } finally {
    for (const x of all) x.node?.stop();
  }
});

test("limpeza da rede: evento antigo já no StarChef, decisão terminada há mais de 30 dias e confirmação órfã saem; o pendente fica", async () => {
  const { prune } = await import("../src/main/lan/store.ts");
  const a = box("a", "A");
  launch(a, "velho", 100);
  launch(a, "pendente", 100);
  captureOwn(a.h, a.me);
  const old = "2026-11-01T00:00:00.000Z";
  a.h.raw.prepare("UPDATE lan_events SET at=?, state=CASE item WHEN 'velho' THEN 'cloud' ELSE 'local' END").run(old);
  const res = (item: string) => JSON.stringify({ holder: "b", attempt: "t", at: old, items: [{ origin: "b", seq: 1, item }] });
  const slot = (c: string, k: number, item: string, outAt: string | null) => {
    a.h.raw.prepare("INSERT INTO lan_paxos (key,command,decided,updated_at) VALUES (?,?,?,?)").run(`res:${c}:${k}`, c, res(item), old);
    a.h.raw.prepare("INSERT INTO lan_paxos (key,command,decided,updated_at) VALUES (?,?,?,?)").run(`out:${c}:${k}`, c, outAt ? '{"paid":"v"}' : null, outAt ?? old);
  };
  const cmd = (a.h.raw.prepare("SELECT command c FROM lan_events WHERE item='pendente'").get() as { c: string }).c;
  slot("c", 1, "x1", old); // terminada: sai inteira
  slot("c", 2, "x2", null); // sem desfecho: fica
  slot("c", 3, "x3", "2026-12-18T00:00:00.000Z"); // o desfecho é recente: a reserva fica junto dele
  slot("c", 4, "x4", old); // a última da comanda: o número da vez nunca volta
  slot(cmd, 1, "pendente", old); // cobrou o lançamento que ainda está aqui: sem ela, ele voltaria a ficar em aberto
  slot(cmd, 2, "x5", old);
  a.h.raw.prepare("INSERT INTO lan_acks VALUES ('x', 1, 'b')").run();
  prune(a.h, Date.parse("2026-12-19T00:00:00Z"));
  assert.deepEqual((a.h.raw.prepare("SELECT item FROM lan_events").all() as { item: string }[]).map((r) => r.item), ["pendente"]);
  assert.deepEqual((a.h.raw.prepare("SELECT key FROM lan_paxos WHERE key LIKE 'res:%' ORDER BY key").all() as { key: string }[]).map((r) => r.key), ["res:c:2", "res:c:3", "res:c:4", `res:${cmd}:1`, `res:${cmd}:2`]);
  assert.equal((a.h.raw.prepare("SELECT count(*) n FROM lan_paxos").get() as { n: number }).n, 10, "reserva e desfecho saem ou ficam juntos");
  assert.equal((a.h.raw.prepare("SELECT count(*) n FROM lan_acks").get() as { n: number }).n, 0);
});

test("lacuna de eventos: o que veio repassado não avança o cursor; o caixa pede de novo e recebe os do meio", async () => {
  const { eventsSince, advance, cursors, acceptRemote: accept } = await import("../src/main/lan/store.ts");
  const a = box("a", "A"), b = box("b", "B"), c = box("c", "C");
  for (const x of [a, b, c]) captureOwn(x.h, x.me);
  const keyOf = (id: string) => (id === "a" ? edPublic(a.me.publicKey) : null);
  launch(a, "i1", 100); launch(a, "i2", 100); launch(a, "i3", 100);
  const evs = captureOwn(a.h, a.me);
  // o B só recebeu o terceiro (empurrado) e o repassa ao C
  accept(b.h, [evs[2]], keyOf);
  const pull = (from: typeof a, to: typeof a) => { const r = eventsSince(from.h, cursors(to.h)); const rej = new Set<string>(); accept(to.h, r.events, keyOf, rej); for (const [o, v] of Object.entries(r.safe)) if (!rej.has(o)) advance(to.h, o, v); return r; };
  pull(b, c);
  assert.equal(cursors(c.h).a ?? 0, 0, "o B não garante ter tudo do A: o cursor do C não anda");
  pull(a, c);
  assert.deepEqual((c.h.raw.prepare("SELECT item FROM lan_events WHERE origin='a' ORDER BY seq").all() as { item: string }[]).map((r) => r.item), ["i1", "i2", "i3"], "recebeu os do meio");
  assert.ok((cursors(c.h).a ?? 0) >= 3);
  // em lotes: o cursor anda só até onde o lote garante
  const d = box("d", "D");
  captureOwn(d.h, d.me);
  const r1 = eventsSince(a.h, cursors(d.h), 2);
  assert.equal(r1.more, true);
  assert.equal(r1.safe.a, r1.events.at(-1)!.rev);
});

test("backup antigo restaurado: os lançamentos novos saem com números acima dos que os colegas já têm (não ficam invisíveis)", async () => {
  const { acceptRemote: accept } = await import("../src/main/lan/store.ts");
  const a = box("a", "A"), b = box("b", "B");
  captureOwn(a.h, a.me); captureOwn(b.h, b.me);
  const keyOf = (id: string) => (id === "a" ? edPublic(a.me.publicKey) : null);
  launch(a, "antes", 100);
  accept(b.h, captureOwn(a.h, a.me), keyOf);
  // o PC do A volta ao backup de antes: contador e eventos zerados
  a.h.raw.prepare("DELETE FROM lan_events").run();
  a.h.raw.prepare("UPDATE settings SET value='0' WHERE key='lan.counter'").run();
  a.h.raw.prepare("DELETE FROM sync_outbox").run();
  await new Promise((r) => setTimeout(r, 5));
  launch(a, "depois", 100);
  assert.equal(accept(b.h, captureOwn(a.h, a.me), keyOf).length, 1, "o colega aceita o lançamento novo");
  assert.deepEqual((b.h.raw.prepare("SELECT item FROM lan_events WHERE origin='a' ORDER BY seq").all() as { item: string }[]).map((r) => r.item), ["antes", "depois"]);
});

test("lista de colegas: só desta loja, e PC sem relatório há mais de 30 dias (trocado, reinstalado) não conta na maioria", async () => {
  const { fetchPeers } = await import("../src/main/lan/peers.ts");
  const key = Buffer.alloc(32, 1).toString("base64"), now = new Date().toISOString(), old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const api = { request: async () => ({ results: [
    { installation_id: "p1", name: "PDV 01", lan_public_key: key, restaurant: "R", reported_at: now, report: { lan: { address: "192.168.0.10", port: 47815 } } },
    { installation_id: "velho", name: "PDV antigo", lan_public_key: key, restaurant: "R", reported_at: old },
    { installation_id: "semloja", name: "Admin", lan_public_key: key, restaurant: null, reported_at: now },
    { installation_id: "outra", name: "Outra loja", lan_public_key: key, restaurant: "X", reported_at: now },
  ], next: null }) } as never;
  assert.deepEqual((await fetchPeers(api, "R", "eu")).map((p) => [p.id, p.address]), [["p1", "192.168.0.10"]]);
});
