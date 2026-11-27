import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { newer, readManifest, UpdateService } from "../src/main/update/service.ts";

const keys = generateKeyPairSync("ed25519");
const PUB = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const EXE = Buffer.from("instalador");
const pack = (over = {}, key = keys.privateKey) => {
  const payload = JSON.stringify({ version: "0.2.0", url: "https://x/y.exe", sha256: createHash("sha256").update(EXE).digest("hex"), size: EXE.length, ...over });
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString("base64") });
};
function rig(manifest: string, exe: Buffer = EXE, version = "0.1.0") {
  const dir = mkdtempSync(join(tmpdir(), "starchef-up-")), b = { hits: [] as string[], manifest };
  const s = new UpdateService({ feed: "https://f/latest.json", publicKey: PUB, version, dir, fetch: (async (u: string) => { b.hits.push(String(u)); return new Response(String(u).endsWith(".json") ? b.manifest : new Uint8Array(exe)); }) as typeof fetch });
  return { s, b, dir, end: () => rmSync(dir, { recursive: true, force: true }) };
}

test("versões: compara número, não texto; inválida nunca é mais nova", () => {
  assert.deepEqual([newer("0.10.0", "0.9.9"), newer("1.0.0", "1.0.0"), newer("0.1.0", "0.2.0"), newer("2", "1.0.0"), newer("9.9.9-x", "1.0.0")], [true, false, false, false, false]);
});

test("baixa, confere e deixa pronta; não baixa de novo", async () => {
  const r = rig(pack());
  await r.s.check();
  assert.deepEqual([r.s.state.status, r.s.state.version], ["ready", "0.2.0"]);
  assert.ok(existsSync(await r.s.installer()));
  await r.s.check();
  assert.equal(r.b.hits.filter((h) => h.endsWith(".exe")).length, 1);
  r.end();
});

test("assinatura de outra chave, payload alterado, http e tamanho absurdo são recusados sem baixar", async () => {
  const other = generateKeyPairSync("ed25519").privateKey;
  const tampered = JSON.parse(pack()) as { payload: string; signature: string };
  tampered.payload = tampered.payload.replace("0.2.0", "0.3.0");
  for (const m of [pack({}, other), JSON.stringify(tampered), pack({ url: "http://x/y.exe" }), pack({ size: 1e12 }), "{}", "lixo"]) {
    const r = rig(m);
    await r.s.check();
    assert.equal(r.s.state.status, "error", m);
    assert.equal(r.b.hits.length, 1);
    r.end();
  }
  assert.throws(() => readManifest(pack(), generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64")));
});

test("arquivo diferente do assinado não fica em disco; alterado depois não é instalado", async () => {
  for (const exe of [Buffer.from("instalad0r"), Buffer.from("instalador maior"), Buffer.from("x")]) {
    const r = rig(pack(), exe);
    await r.s.check();
    assert.equal(r.s.state.status, "error");
    assert.deepEqual(readdirSync(r.dir), []);
    r.end();
  }
  const r = rig(pack());
  await r.s.check();
  writeFileSync(await r.s.installer(), "trocado!!!");
  await assert.rejects(r.s.installer(), /alterado/);
  r.end();
});

test("nunca rebaixa, e desligada não consulta nada", async () => {
  const r = rig(pack(), EXE, "0.2.0");
  await r.s.check();
  assert.equal(r.s.state.status, "current");
  r.end();
  const off = new UpdateService({ feed: "", publicKey: "", version: "0.1.0", dir: "x", fetch: (() => assert.fail()) as unknown as typeof fetch });
  await off.check();
  assert.equal(off.state.status, "off");
});
