import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CommunicatorUpdater, EXE, newer, RELEASE_KEY, signedBy, sumFor } from "../src/main/update/communicator.ts";

const keys = generateKeyPairSync("ed25519"), KEY = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
const ASSET = process.platform === "win32" ? "windows-x64.zip" : "linux-x64.tar.gz";

/** Um Release de mentira: o pacote (bytes quaisquer), a lista de somas e a assinatura. */
function release(version: string, o: { signed?: boolean; badSig?: boolean; tamper?: boolean; prerelease?: boolean } = {}) {
  const name = `AcbrFiscal-${version}-${ASSET}`, pkg = Buffer.from(`pacote ${version}`);
  const sums = Buffer.from(`${createHash("sha256").update(pkg).digest("hex")}  ${name}\n`);
  const sig = sign(null, o.badSig ? Buffer.from("outra coisa") : sums, keys.privateKey).toString("base64");
  const files: Record<string, Buffer | string> = { [name]: o.tamper ? Buffer.from("trocado no caminho") : pkg, "SHA256SUMS.txt": sums, ...(o.signed === false ? {} : { "SHA256SUMS.txt.sig": sig }) };
  return { tag_name: `v${version}`, prerelease: o.prerelease ?? false, assets: Object.keys(files).map((n) => ({ name: n, browser_download_url: `https://x/${n}` })), files };
}

function rig(rel: ReturnType<typeof release>, o: { apply?: boolean; bundled?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "starchef-com-up-"));
  const applied: string[] = [], downloads: string[] = [];
  let current = rel;
  const fetchFake = (async (url: string) => {
    if (url.endsWith("/releases/latest")) return new Response(JSON.stringify(current), { status: 200 });
    const name = url.split("/").pop()!, f = current.files[name];
    downloads.push(name);
    return f === undefined ? new Response("", { status: 404 }) : new Response(f, { status: 200 });
  }) as typeof fetch;
  const u = new CommunicatorUpdater({
    dir, bundled: { exe: join(dir, "instalador", EXE), version: o.bundled ?? "1.3.3" }, enabled: () => true, key: KEY, fetch: fetchFake,
    extract: (_file, into) => { mkdirSync(join(into, "AcbrFiscal"), { recursive: true }); writeFileSync(join(into, "AcbrFiscal", EXE), "exe"); },
    apply: async (exe, version) => { applied.push(`${version}:${exe.includes(version)}`); return o.apply !== false; },
  });
  return { u, dir, applied, downloads, swap: (r: ReturnType<typeof release>) => { current = r; }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("versões: só X.Y.Z conta, e nunca para trás", () => {
  assert.equal(newer("1.3.10", "1.3.9"), true);
  assert.equal(newer("1.3.3", "1.3.3"), false);
  assert.equal(newer("1.2.9", "1.3.0"), false);
  assert.equal(newer("local", "1.3.3"), false);
  assert.equal(newer("1.3.4", null), true);
  assert.equal(sumFor("abc  x\n" + "a".repeat(64) + "  *AcbrFiscal-1.zip\n", "AcbrFiscal-1.zip"), "a".repeat(64));
  assert.equal(signedBy(Buffer.from("x"), "AAAA"), false, "lixo não passa pela chave do projeto");
  assert.match(RELEASE_KEY, /^-----BEGIN PUBLIC KEY-----/);
});

test("Release estável, assinado e mais novo: baixa, confere, troca e passa a valer; a antiga do instalador continua de volta", async () => {
  const r = rig(release("1.3.4"));
  await r.u.check();
  assert.equal(r.u.state.state, "updated", r.u.state.message);
  assert.deepEqual(r.applied, ["1.3.4:true"]);
  assert.equal(r.u.effective().version, "1.3.4");
  assert.ok(existsSync(r.u.effective().exe));
  assert.equal(readFileSync(join(r.dir, "1.3.4", "versao.txt"), "utf8").trim(), "1.3.4");
  // a mesma de novo: nada a fazer
  await r.u.check();
  assert.equal(r.u.state.state, "current");
  assert.equal(r.applied.length, 1);
  // outra mais nova: fica a em uso e a anterior; a mais velha sai
  r.swap(release("1.3.5"));
  await r.u.check();
  r.swap(release("1.3.6"));
  await r.u.check();
  assert.equal(r.u.effective().version, "1.3.6");
  assert.equal(existsSync(join(r.dir, "1.3.5")), true, "a anterior fica (caminho de volta)");
  assert.equal(existsSync(join(r.dir, "1.3.4")), false);
  r.done();
});

test("sem assinatura, assinatura que não confere ou pacote trocado no caminho: não instala", async () => {
  for (const [o, msg] of [[{ signed: false }, /não está assinado/], [{ badSig: true }, /assinatura .* não confere/], [{ tamper: true }, /diferente do publicado/]] as const) {
    const r = rig(release("1.3.4", o));
    await r.u.check();
    assert.equal(r.u.state.state, "error");
    assert.match(r.u.state.message, msg);
    assert.deepEqual(r.applied, []);
    assert.equal(r.u.effective().version, "1.3.3");
    r.done();
  }
});

test("versão principal nova ou pré-lançamento: não troca sozinho; comunicador de teste (cópia local) nunca", async () => {
  const a = rig(release("2.0.0"));
  await a.u.check();
  assert.equal(a.u.state.state, "current");
  assert.match(a.u.state.message, /versão principal/);
  assert.deepEqual(a.downloads, [], "nem baixa");
  a.done();
  const b = rig(release("1.3.4", { prerelease: true }));
  await b.u.check();
  assert.deepEqual(b.applied, []);
  b.done();
  const c = rig(release("1.3.4"), { bundled: "local" });
  await c.u.check();
  assert.equal(c.u.state.state, "off");
  c.done();
});

test("o novo não subiu: volta ao anterior e a mesma versão não é tentada de novo", async () => {
  const r = rig(release("1.3.4"), { apply: false });
  await r.u.check();
  assert.equal(r.u.state.state, "error");
  assert.match(r.u.state.message, /não subiu: voltou para a 1\.3\.3/);
  assert.equal(r.u.effective().version, "1.3.3");
  assert.equal(existsSync(join(r.dir, "1.3.4")), false);
  r.downloads.length = 0;
  await r.u.check();
  assert.deepEqual(r.downloads, [], "não baixa de novo a que falhou");
  assert.equal(r.applied.length, 1);
  r.done();
});

test("PDV atualizado com comunicador mais novo que o baixado: vale o do instalador", async () => {
  const r = rig(release("1.3.4"));
  await r.u.check();
  const later = new CommunicatorUpdater({ dir: r.dir, bundled: { exe: "instalador/" + EXE, version: "1.3.8" }, enabled: () => true, apply: async () => true, extract: () => undefined });
  assert.equal(later.effective().version, "1.3.8");
  r.done();
});
