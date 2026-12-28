/**
 * Três caixas em três PROCESSOS (banco em disco, TCP e cifra de verdade), lançando e cobrando a mesma comanda enquanto
 * um deles é morto à força no meio (como queda de energia) e volta. No fim: nenhum item em duas vendas, uma decisão só
 * por vez, e todo item lançado cobrado. Uso: node --no-warnings tests/e2e/rede-processos.e2e.mjs [rodadas]
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { identityFrom, newIdentityPem } from "../../src/main/lan/channel.ts";

const ROUNDS = Number(process.argv[2] ?? 25), CMD = "comanda-150", sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const free = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
const dir = mkdtempSync(join(tmpdir(), "starchef-rede-"));
const boxes = [];
for (const id of ["a-pdv01", "b-pdv02", "c-pdv03"]) { const pem = newIdentityPem(); boxes.push({ id, pem, key: identityFrom(id, pem).publicKey, port: await free(), db: join(dir, `${id}.sqlite`) }); }

async function start(b) {
  const peers = boxes.filter((x) => x !== b).map((x) => ({ id: x.id, name: x.id, key: x.key, address: "127.0.0.1", port: x.port }));
  b.p = fork(new URL("./rede-caixa.mjs", import.meta.url), [JSON.stringify({ id: b.id, pem: b.pem, db: b.db, port: b.port, peers })], { execArgv: ["--no-warnings"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  b.wait = new Map(); b.n = 0; b.up = true;
  await new Promise((ok, fail) => {
    b.p.on("message", (m) => { if (m.ready) return ok(); const w = b.wait.get(m.n); b.wait.delete(m.n); if (m.e) w?.fail(new Error(m.e)); else w?.ok(m.r); });
    b.p.on("exit", () => { b.up = false; for (const w of b.wait.values()) w.ok(undefined); fail(new Error(`${b.id} não abriu`)); });
  });
}
const call = (b, op, arg) => (b.up ? new Promise((ok, fail) => { const n = ++b.n; b.wait.set(n, { ok, fail }); b.p.send({ n, op, arg }, (e) => e && ok(undefined)); }) : Promise.resolve(undefined));
const kill = (b) => new Promise((r) => { if (!b.up) return r(); b.p.once("exit", r); b.p.kill("SIGKILL"); });
const until = async (f, what, ms = 60_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await f()) return; throw new Error(`não aconteceu: ${what}`); };
const linked = () => until(async () => (await Promise.all(boxes.map((b) => call(b, "status")))).every((n) => n === 2), "os três conectados");
const pick = (l) => l[Math.floor(Math.random() * l.length)];
const times = [];

/** Cobra como o caixa: reserva, "recebe", grava a venda. `die`: o processo morre nesse ponto. */
async function charge(b, sale, die) {
  const t = Date.now(), r = await call(b, "reserve", { cmd: CMD });
  if (!r?.items) return r;
  times.push(Date.now() - t);
  if (die === "reservado") { await kill(b); return r; }
  if (!r.items.length) { await call(b, "release", { cmd: CMD }); return r; }
  await call(b, "pay", { cmd: CMD, slot: r.slot, sale, items: r.items });
  if (die === "pago") await kill(b); else await call(b, "paid");
  return r;
}

try {
  await Promise.all(boxes.map(start));
  await linked();
  console.log("OK  três processos conectados por TCP");
  let item = 0, deaths = 0;
  const launched = [];
  for (let k = 1; k <= ROUNDS; k++) {
    const jobs = boxes.filter((b) => b.up).map(async (b, i) => {
      await sleep(Math.random() * 60);
      if (Math.random() < 0.6) { const id = `i${++item}`; if ((await call(b, "launch", { cmd: CMD, item: id })) !== undefined) launched.push(id); }
      if (Math.random() < 0.6) await charge(b, `v${k}-${i}`);
    });
    if (Math.random() < 0.5) { const b = pick(boxes.filter((x) => x.up)); jobs.push(sleep(Math.random() * 250).then(() => { deaths++; return kill(b); })); }
    await Promise.all(jobs);
    for (const b of boxes) if (!b.up) await start(b);
    if (k % 5 === 0) await linked();
  }
  await linked();
  // Um caixa morto logo depois de reservar volta ainda dono da comanda (de propósito: a venda em andamento volta com ele) e
  // os colegas recusam "em cobrança" até ele cobrar ou liberar. É o que o operador faz ao voltar; sem isto, as etapas
  // abaixo esperavam a comanda livre quando a morte aleatória caía entre a reserva e o pagamento na última rodada.
  // Quem morreu no meio da reserva só fica sabendo que é o dono quando os colegas lhe repassam as decisões (logo depois de
  // reconectar): liberar uma vez só, antes disso, não fazia nada e a comanda seguia presa. Repete até ninguém segurar.
  const free = (s) => { const ks = new Set(s.decided.map((d) => d.k)); return [...ks].every((k) => !k.startsWith("res:") || ks.has(`out:${k.slice(4)}`)); };
  await until(async () => {
    for (const b of boxes) await call(b, "release", { cmd: CMD });
    if ((await Promise.all(boxes.map((b) => call(b, "state")))).every(free)) return true;
    await sleep(300);
    return false;
  }, "comanda livre nos três caixas");
  // mortes nos dois pontos piores: reservou e morreu; recebeu, gravou a venda e morreu antes de avisar o grupo
  for (const die of ["reservado", "pago"]) {
    const id = `i${++item}`; launched.push(id);
    const put = await call(boxes[1], "launch", { cmd: CMD, item: id });
    let hit = false, last;
    // a falha diz o que o caixa ouviu por último (recusa e motivo, ou reserva vazia) e o estado dos três
    await until(async () => { const r = last = await charge(boxes[0], `v-${die}`, hit ? undefined : die); if (r?.items && !boxes[0].up) hit = true; else if (r?.refused) await sleep(300); return hit; }, `cobrar e morrer (${die})`)
      .catch(async (e) => { throw new Error(`${e.message}; lançamento: ${JSON.stringify(put)}; última resposta: ${JSON.stringify(last)}; estados: ${JSON.stringify(await Promise.all(boxes.map((x) => call(x, "state"))))}`); });
    const blocked = await call(boxes[2], "reserve", { cmd: CMD });
    assert.equal(blocked.refused, "em cobrança", `${die}: o colega não pode cobrar enquanto não se sabe o resultado`);
    await start(boxes[0]);
    await linked();
    console.log(`OK  morto depois de "${die}": os colegas esperam; ele volta e termina`);
  }
  // tudo o que foi lançado acaba cobrado, uma vez
  const all = async () => (await Promise.all(boxes.map((b) => call(b, "sales")))).flat();
  await until(async () => { await charge(pick(boxes), `v-fim-${Date.now()}`); const paid = new Set((await all()).flatMap((s) => s.items)); return launched.every((i) => paid.has(i)); }, "todo item lançado cobrado", 120_000);
  const count = new Map();
  for (const s of await all()) for (const i of s.items) count.set(i, [...(count.get(i) ?? []), s.sale]);
  for (const [i, s] of count) assert.equal(s.length, 1, `${i} em ${s.join(", ")}`);
  await until(async () => (await Promise.all(boxes.map((b) => call(b, "state")))).every((s) => s.paying === 0), "todo 'paga' levado ao grupo");
  const states = await Promise.all(boxes.map((b) => call(b, "state"))), decided = new Map();
  for (const s of states) { assert.equal(s.conflicts, 0); for (const { k, d } of s.decided) { assert.equal(decided.get(k) ?? d, d, `duas decisões em ${k}`); decided.set(k, d); } }
  times.sort((a, b) => a - b);
  console.log(`OK  ${launched.length} itens lançados, todos cobrados uma vez só, em ${(await all()).length} vendas; ${deaths + 2} mortes à força; reserva: mediana ${times[times.length >> 1]} ms, pior ${times.at(-1)} ms`);
} finally {
  await Promise.all(boxes.map((b) => (b.p ? kill(b) : null)));
  rmSync(dir, { recursive: true, force: true });
}
