import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { ExternalCommunicator } from "../src/main/fiscal/communicator.ts";
import { MANAGED_PORT, ManagedCommunicator, managedExe, readEnv, writeEnv } from "../src/main/fiscal/managed.ts";

const FAKE = resolve("tests/fixtures/fake-comunicador.mjs");
const rig = (readyTimeoutMs = 10_000) => {
  const dataDir = mkdtempSync(join(tmpdir(), "comunicador-"));
  const states: string[] = [];
  // `exe` existe (é o próprio script): `installed` confere o arquivo; quem roda é o node.
  const m = new ManagedCommunicator({ exe: FAKE, command: process.execPath, args: [FAKE], dataDir, readyTimeoutMs, onChange: (s) => states.push(s.state) });
  return { m, dataDir, states };
};
const holdPort = (port: number) => new Promise<() => Promise<void>>((ok, no) => {
  const s = createServer();
  s.once("error", no);
  s.listen(port, "127.0.0.1", () => ok(() => new Promise((r) => s.close(() => r()))));
});

test(".env do comunicador: mesmo formato (valor com '=' do base64 inteiro, BOM e comentário ignorados)", () => {
  const dir = mkdtempSync(join(tmpdir(), "env-"));
  writeFileSync(join(dir, ".env"), "﻿# x\nACBRLIB_TOKEN=abc==\nACBR_PORT = 9000\n");
  assert.deepEqual(readEnv(join(dir, ".env")), { ACBRLIB_TOKEN: "abc==", ACBR_PORT: "9000" });
  writeEnv(join(dir, ".env"), { A: "1\nB=2" });
  assert.deepEqual(readEnv(join(dir, ".env")), { A: "1B=2" }, "quebra de linha não injeta outra variável");
});

test("embutido: gera token e chave do cofre, só neste PC, e o PDV conecta sem digitar nada", async () => {
  const { m, dataDir } = rig();
  await m.start();
  try {
    assert.equal(m.state.state, "running");
    const env = readEnv(join(dataDir, ".env"));
    assert.equal(env.ACBR_MODO, "local");
    assert.equal(env.ACBR_HOST, "127.0.0.1");
    assert.ok(env.ACBRLIB_TOKEN!.length >= 40 && env.ACBR_CHAVE_COFRE!.length >= 40);
    const c = m.connection()!;
    assert.equal(c.url, `http://127.0.0.1:${env.ACBR_PORT}`);
    assert.equal((await new ExternalCommunicator(() => c).health()).ok, true, "o token do .env vale");
    const h = (await (await fetch(`${c.url}/health`)).json()) as { herdou: string[] };
    assert.deepEqual(h.herdou, [], "nenhum ACBR_* do sistema chega a ele");
  } finally {
    await m.stop();
  }
  assert.equal(m.state.state, "off");
  // Reabrir mantém token e chave (o cofre dos emitentes continua abrindo).
  const before = readEnv(join(dataDir, ".env"));
  await m.start();
  await m.stop();
  const after = readEnv(join(dataDir, ".env"));
  assert.deepEqual([after.ACBRLIB_TOKEN, after.ACBR_CHAVE_COFRE], [before.ACBRLIB_TOKEN, before.ACBR_CHAVE_COFRE]);
});

test("embutido: porta 8031 ocupada (outro programa) vai para a próxima livre", async () => {
  const { m, dataDir } = rig();
  writeEnv(join(dataDir, ".env"), { ACBR_PORT: String(MANAGED_PORT) });
  const release = await holdPort(MANAGED_PORT).catch(() => null);
  try {
    await m.start();
    assert.equal(m.state.state, "running");
    assert.notEqual(Number(readEnv(join(dataDir, ".env")).ACBR_PORT), MANAGED_PORT);
  } finally {
    await m.stop();
    await release?.();
  }
});

test("embutido: caiu, reabre sozinho; caiu 5 vezes em 1 minuto, para e diz o motivo", async () => {
  const { m, dataDir } = rig();
  writeFileSync(join(dataDir, "cair.txt"), "1");
  await m.start();
  for (let i = 0; i < 60 && m.state.state !== "running"; i++) await new Promise((r) => setTimeout(r, 200));
  assert.equal(m.state.state, "running", "reabriu depois de cair uma vez");
  await m.stop();

  const r2 = rig();
  writeFileSync(join(r2.dataDir, "cair.txt"), "99");
  await r2.m.start();
  for (let i = 0; i < 100 && r2.m.state.state !== "error"; i++) await new Promise((r) => setTimeout(r, 200));
  assert.equal(r2.m.state.state, "error");
  assert.match(r2.m.state.message, /caiu 5 vezes/);
  await r2.m.stop();
});

test("embutido ausente na instalação: diz o motivo, não tenta abrir", async () => {
  const m = new ManagedCommunicator({ exe: join(tmpdir(), "nao-existe", "AcbrFiscal.exe"), dataDir: mkdtempSync(join(tmpdir(), "c-")) });
  assert.equal(m.installed, false);
  await m.start();
  assert.equal(m.state.state, "error");
  assert.match(m.state.message, /Reinstale/);
});

test("onde fica o executável: ao lado do app instalado; no desenvolvimento, em resources/comunicador/<sistema>", () => {
  const exe = process.platform === "win32" ? "AcbrFiscal.exe" : "AcbrFiscal";
  assert.equal(managedExe({ packaged: true, resourcesPath: "/r", appPath: "/a" }), join("/r", "comunicador", exe));
  assert.equal(managedExe({ packaged: false, resourcesPath: "/r", appPath: "/a" }), join("/a", "resources", "comunicador", process.platform === "win32" ? "win" : "linux", exe));
  assert.equal(managedExe({ packaged: false, resourcesPath: "/r", appPath: "/a", override: "/x/AcbrFiscal" }), "/x/AcbrFiscal");
});

test("embutido: duas aberturas ao mesmo tempo (Reparar durante a reabertura) abrem UM comunicador; fechar no meio da abertura não deixa nenhum", async () => {
  const { m, dataDir } = rig();
  const spawned: number[] = [];
  const watch = setInterval(() => { const p = (m as unknown as { child: { pid?: number } | null }).child?.pid; if (p && !spawned.includes(p)) spawned.push(p); }, 5);
  try {
    await Promise.all([m.start(), m.start(), m.start()]);
    assert.equal(m.state.state, "running");
    assert.equal(spawned.length, 1, `processos: ${spawned.join(",")}`);
  } finally {
    clearInterval(watch);
    await m.stop();
  }
  const opening = m.start();
  await m.stop();
  await opening;
  assert.equal(m.state.state, "off");
  assert.equal((m as unknown as { child: unknown }).child, null, "nada ficou aberto");
  assert.equal(readEnv(join(dataDir, ".env")).ACBR_HOST, "127.0.0.1");
});

test("troca de executável (atualização sozinha): fecha, abre o novo com o MESMO token e cofre, e diz a versão nova", async () => {
  const { m, dataDir } = rig();
  const v2 = mkdtempSync(join(tmpdir(), "comunicador-v2-"));
  writeFileSync(join(v2, "versao.txt"), "1.3.4\n");
  writeFileSync(join(v2, "AcbrFiscal.exe"), "");
  await m.start();
  try {
    const before = readEnv(join(dataDir, ".env"));
    await m.stop();
    m.useExe(join(v2, "AcbrFiscal.exe"));
    await m.start();
    assert.equal(m.state.state, "running");
    assert.equal(m.version, "1.3.4");
    assert.equal(m.exe, join(v2, "AcbrFiscal.exe"));
    const after = readEnv(join(dataDir, ".env"));
    assert.deepEqual([after.ACBRLIB_TOKEN, after.ACBR_CHAVE_COFRE], [before.ACBRLIB_TOKEN, before.ACBR_CHAVE_COFRE], "o cofre dos emitentes continua legível");
    assert.equal((await new ExternalCommunicator(() => m.connection()).health()).ok, true);
  } finally {
    await m.stop();
  }
});

test("embutido: abriu e travou sem responder (visto no teste do comunicador real): fecha e abre de novo uma vez; travou de novo, diz o motivo", async () => {
  const once = rig(1500);
  writeFileSync(join(once.dataDir, "mudo.txt"), "1");
  try {
    await once.m.start();
    assert.equal(once.m.state.state, "running", once.m.log.join("\n"));
    assert.match(once.m.log.join("\n"), /sem resposta em 2 s: fechando e abrindo de novo/);
    assert.ok(once.states.includes("starting"));
    assert.ok(!once.m.log.join("\n").includes("comunicador encerrou"), "o travado fechado de propósito não conta como queda");
    assert.ok((await new ExternalCommunicator(() => once.m.connection()).health()).ok);
  } finally { await once.m.stop(); }

  const twice = rig(1500);
  writeFileSync(join(twice.dataDir, "mudo.txt"), "2");
  try {
    await twice.m.start();
    assert.equal(twice.m.state.state, "error");
    assert.match(twice.m.state.message, /não respondeu em 2 s/);
  } finally { await twice.m.stop(); }
  assert.equal(twice.m.state.state, "off", "fechar o PDV fecha o que ficou travado");
});
