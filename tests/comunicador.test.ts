import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";

import { BAD_TOKEN, CLOSED, ExternalCommunicator, NO_TOKEN, normalizeUrl } from "../src/main/fiscal/communicator.ts";

/** Um "Comunicador Fiscal" de mentira, aberto à parte como o de verdade. */
async function fake(token: string, health: Record<string, unknown> = { ok: true, modo: "local", motor: "acbrlib" }) {
  const seen: { path: string; auth: string; body: string }[] = [];
  const s: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", auth: req.headers.authorization ?? "", body });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify(health));
      if (req.headers.authorization !== `Bearer ${token}`) { res.statusCode = 401; return res.end(JSON.stringify({ detail: "token inválido" })); }
      res.end(JSON.stringify(req.url === "/v1/config/ler" ? { emitentes: [] } : { situacao: "autorizada", chave: "1" }));
    });
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  const a = s.address();
  return { url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`, seen, close: () => new Promise((ok) => s.close(ok)) };
}

test("endereço: só deste computador, sem caminho; vazio vira o padrão 8030", () => {
  assert.equal(normalizeUrl(""), "http://127.0.0.1:8030");
  assert.equal(normalizeUrl(" http://localhost:9000/ "), "http://localhost:9000");
  assert.throws(() => normalizeUrl("http://192.168.0.10:8030"), /neste computador/);
  assert.throws(() => normalizeUrl("http://127.0.0.1:8030/v1"), /só o endereço/);
  assert.throws(() => normalizeUrl("ftp://127.0.0.1"), /http/);
});

test("comunicador aberto: manda o token no cabeçalho e o JSON comum; token errado é avisado", async () => {
  const f = await fake("certo");
  try {
    let token = "certo";
    const c = new ExternalCommunicator(() => ({ url: f.url, token }));
    assert.deepEqual(await c.health(), { ok: true, engine: "acbrlib", message: "" });
    const a = await c.call("/v1/nfe/emitir", { ini: "x" });
    assert.deepEqual([a.status, a.trusted, a.notSent, a.data.situacao], [200, true, false, "autorizada"]);
    assert.deepEqual(f.seen.at(-1), { path: "/v1/nfe/emitir", auth: "Bearer certo", body: '{"ini":"x"}' });
    token = "errado";
    assert.deepEqual(await c.health(), { ok: false, engine: "acbrlib", message: BAD_TOKEN });
    const b = await c.call("/v1/nfe/emitir", {});
    assert.deepEqual([b.status, b.trusted, b.notSent, b.data.mensagem], [401, false, false, BAD_TOKEN]);
  } finally { await f.close(); }
});

test("comunicador fechado: o pedido não saiu (pode tentar de novo sem risco) e a tela pede para abrir", async () => {
  const f = await fake("t");
  await f.close();
  const c = new ExternalCommunicator(() => ({ url: f.url, token: "t" }));
  assert.deepEqual(await c.health(), { ok: false, engine: "", message: CLOSED });
  const a = await c.call("/v1/nfe/emitir", {});
  assert.deepEqual([a.trusted, a.notSent, a.data.mensagem], [false, true, CLOSED]);
});

test("sem token: nada é enviado; comunicador fora do modo local não serve", async () => {
  const f = await fake("t");
  try {
    const c = new ExternalCommunicator(() => ({ url: f.url, token: "" }));
    assert.equal((await c.health()).message, NO_TOKEN);
    assert.deepEqual((await c.call("/v1/nfe/emitir", {})).notSent, true);
    assert.equal(f.seen.filter((x) => x.path !== "/health").length, 0);
  } finally { await f.close(); }
  const nuvem = await fake("t", { ok: true, modo: "nuvem", motor: "acbrlib" });
  try {
    assert.match((await new ExternalCommunicator(() => ({ url: nuvem.url, token: "t" })).health()).message, /modo local/);
  } finally { await nuvem.close(); }
});
