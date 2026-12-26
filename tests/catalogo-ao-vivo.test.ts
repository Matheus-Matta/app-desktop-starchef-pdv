import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { CatalogLive, pdvSocketUrl, type SocketFactory } from "../src/main/backend/realtime.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Fake = { url: string; headers: Record<string, string>; sent: string[]; onopen: (() => void) | null; onmessage: ((e: { data: unknown }) => void) | null; onclose: ((e: { code: number }) => void) | null; onerror: (() => void) | null; send(d: string): void; close(): void };
function fakes() {
  const made: Fake[] = [];
  const socket: SocketFactory = (url, headers) => {
    const s: Fake = { url, headers, sent: [], onopen: null, onmessage: null, onclose: null, onerror: null, send(d) { this.sent.push(d); }, close() {} };
    made.push(s);
    return s;
  };
  return { made, socket };
}
const say = (s: Fake, event: string, resource: string) => s.onmessage!({ data: JSON.stringify({ event, payload: { resource } }) });

test("endereço do canal: na origem da API, wss para https", () => {
  assert.equal(pdvSocketUrl("https://api.starchef.com.br/api/v1", "r-1"), "wss://api.starchef.com.br/ws/pdv/r-1/");
  assert.equal(pdvSocketUrl("http://192.168.0.10:8000/api/v1/?x=1", "r"), "ws://192.168.0.10:8000/ws/pdv/r/");
});

test("preço ou produto salvo no StarChef: relê o catálogo uma vez por rajada; pedido e caixa não contam", async () => {
  const { made, socket } = fakes();
  let reads = 0;
  const live = new CatalogLive({ url: () => "wss://h/ws/pdv/r/", token: async () => "T", refresh: async () => { reads++; }, socket, quietMs: 20, pingMs: 10_000 });
  live.start();
  await wait(5);
  const s = made[0]!;
  assert.equal(s.headers.Authorization, "Bearer T", "token no cabeçalho, não na URL");
  s.onopen!();
  say(s, "model.updated", "orders.order");
  say(s, "model.updated", "restaurants.cashregister");
  await wait(40);
  assert.equal(reads, 0);
  for (const r of ["menu.product", "menu.product", "promotions.promotion", "menu.productaddon"]) say(s, "model.updated", r);
  await wait(40);
  assert.equal(reads, 1, "rajada vira uma releitura");
  say(s, "model.deleted", "menu.productvariation");
  await wait(40);
  assert.equal(reads, 2);
  live.stop();
});

test("caiu e voltou: relê o que pode ter perdido; token recusado (4401) é renovado antes de reconectar", async () => {
  const { made, socket } = fakes();
  let reads = 0;
  const asked: boolean[] = [];
  const live = new CatalogLive({ url: () => "wss://h/", token: async (renew) => { asked.push(renew); return renew ? "NOVO" : "VELHO"; }, refresh: async () => { reads++; }, socket, quietMs: 5 });
  live.start();
  await wait(5);
  made[0]!.onopen!();
  await wait(20);
  assert.equal(reads, 0, "a primeira conexão não relê: o login acabou de ler");
  made[0]!.onclose!({ code: 4401 });
  await wait(1100);
  assert.deepEqual(asked, [false, true]);
  assert.equal(made[1]!.headers.Authorization, "Bearer NOVO");
  made[1]!.onopen!();
  await wait(30);
  assert.equal(reads, 1, "reconectou: relê");
  live.stop();
});

test("sem sessão online (sem token): não abre o canal", async () => {
  const { made, socket } = fakes();
  const live = new CatalogLive({ url: () => "wss://h/", token: async () => null, refresh: async () => undefined, socket });
  live.start();
  await wait(10);
  live.stop();
  assert.equal(made.length, 0);
});

test("o WebSocket de verdade (o do Electron) leva o token no cabeçalho do handshake", async () => {
  const server = createServer();
  const got = new Promise<string | undefined>((ok) => server.on("upgrade", (req, sock) => { ok(req.headers.authorization); sock.destroy(); }));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const live = new CatalogLive({ url: () => `ws://127.0.0.1:${port}/ws/pdv/r/`, token: async () => "SEGREDO", refresh: async () => undefined });
  live.start();
  assert.equal(await got, "Bearer SEGREDO");
  live.stop();
  server.close();
});

test("perfil fiscal ou loja mudou: relê tudo (kit da nota); pedido ou comanda mudou: avisa as telas uma vez por rajada", async () => {
  const { made, socket } = fakes();
  const read: string[] = [];
  let orders = 0;
  const live = new CatalogLive({ url: () => "wss://h/ws/pdv/r/", token: async () => "T", refresh: async () => { read.push("produtos"); }, refreshAll: async () => { read.push("tudo"); },
    orders: () => { orders++; }, socket, quietMs: 20, pingMs: 10_000 });
  live.start();
  await wait(5);
  const s = made[0]!;
  s.onopen!();
  say(s, "model.updated", "invoices.fiscalprofile");
  say(s, "model.updated", "menu.product");
  await wait(40);
  assert.deepEqual(read, ["tudo"], "a releitura completa já traz os produtos");
  say(s, "model.updated", "menu.product");
  await wait(40);
  assert.deepEqual(read, ["tudo", "produtos"]);
  for (const r of ["orders.order", "orders.orderitem", "orders.order", "restaurants.command"]) say(s, "model.updated", r);
  await wait(400);
  assert.equal(orders, 1);
  assert.deepEqual(read, ["tudo", "produtos"], "pedido não relê o catálogo");
  live.stop();
});

test("recusado no aperto de mão (o StarChef responde 403 e o cliente só vê 1006): renova o token antes de tentar de novo; avisa abriu/caiu", async () => {
  const { made, socket } = fakes();
  const asked: boolean[] = [], states: boolean[] = [];
  let orders = 0;
  const live = new CatalogLive({ url: () => "wss://h/", token: async (renew) => { asked.push(renew); return renew ? "NOVO" : "VELHO"; }, refresh: async () => undefined, orders: () => { orders++; }, state: (up) => states.push(up), socket, quietMs: 5 });
  live.start();
  await wait(5);
  made[0]!.onclose!({ code: 1006 }); // nunca abriu: token vencido (ou recusado)
  await wait(1100);
  assert.deepEqual(asked, [false, true], "caiu sem abrir: o próximo vai com token novo");
  made[1]!.onopen!();
  made[1]!.onclose!({ code: 1006 }); // abriu e caiu (rede): não precisa de token novo
  await wait(2100); // aberto e derrubado logo: a espera segue crescendo (2 s)
  assert.deepEqual(asked, [false, true, false]);
  made[2]!.onopen!();
  await wait(400);
  assert.equal(orders, 1, "voltou: baixa comandas e mesas (o que mudou enquanto esteve fora)");
  assert.deepEqual(states, [true, false, true]);
  live.stop();
});

test("canal que nunca abre (proxy sem WebSocket): renova o token no máximo uma vez a cada 2 min, não a cada tentativa", async () => {
  const { made, socket } = fakes();
  const asked: boolean[] = [];
  let clock = 0;
  const live = new CatalogLive({ url: () => "wss://h/", token: async (renew) => { asked.push(renew); return "T"; }, refresh: async () => undefined, socket, quietMs: 5, now: () => clock });
  live.start();
  await wait(5);
  made[0]!.onclose!({ code: 1006 });
  await wait(1100);
  made[1]!.onclose!({ code: 1006 }); // de novo, 1 s depois: não renova outra vez
  await wait(2100);
  assert.deepEqual(asked, [false, true, false]);
  clock = 121_000;
  made[2]!.onclose!({ code: 1006 });
  await wait(4100);
  assert.deepEqual(asked, [false, true, false, true], "passados 2 min, renova de novo");
  live.stop();
});
