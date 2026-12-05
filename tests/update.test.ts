import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { detectKind, LOCK, LOG, plan, STATUS, updateRunning } from "../src/main/update/apply.ts";
import { UpdateGuard } from "../src/main/update/guard.ts";
import { newer, readManifest, UpdateService } from "../src/main/update/service.ts";
import { entries, extract } from "../src/main/update/unzip.ts";
import type { UpdateKind } from "../src/shared/ipc.ts";

const keys = generateKeyPairSync("ed25519");
const PUB = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const EXE = Buffer.from("instalador".repeat(1000));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const art = (name: string, b = EXE, over = {}) => ({ name, url: `https://x/${name}`, sha256: sha(b), size: b.length, ...over });
const plain = (over: Record<string, unknown> = {}, files: Record<string, unknown> = { "win-setup": art("StarChef-Desktop-Setup-0.2.0.exe"), "win-zip": art("p-win.zip"), "linux-zip": art("p-linux.zip") }) =>
  JSON.stringify({ schema: 1, version: "0.2.0", tag: "v0.2.0", files, ...over });
const signed = (payload = plain(), key = keys.privateKey) => JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString("base64") });

function rig(manifest: string, o: { exe?: Buffer; version?: string; kind?: UpdateKind | null; publicKey?: string; slow?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "starchef-up-")), b = { hits: [] as string[], manifest, changes: [] as (number | null)[] };
  const exe = o.exe ?? EXE;
  const s: UpdateService = new UpdateService({ feed: "https://f/latest.json", publicKey: o.publicKey ?? "", version: o.version ?? "0.1.0", dir, kind: o.kind === undefined ? "win-setup" : o.kind,
    onChange: () => b.changes.push(s.state.progress),
    fetch: (async (u: string, init?: RequestInit) => {
      b.hits.push(String(u));
      if (String(u).endsWith(".json")) return new Response(b.manifest);
      // em pedaços, para a porcentagem andar; `slow` espera o "pular"
      const chunks = Array.from({ length: 10 }, (_, i) => exe.subarray(Math.floor((i * exe.length) / 10), Math.floor(((i + 1) * exe.length) / 10)));
      return new Response(new ReadableStream({ async pull(c) {
        if (o.slow) await new Promise((r) => setTimeout(r, 30));
        if (init?.signal?.aborted) return c.error(new DOMException("parado", "AbortError"));
        const next = chunks.shift();
        if (next) c.enqueue(new Uint8Array(next)); else c.close();
      } }));
    }) as typeof fetch });
  return { s, b, dir, end: () => rmSync(dir, { recursive: true, force: true }) };
}

test("versões: compara número, não texto; inválida nunca é mais nova", () => {
  assert.deepEqual([newer("0.10.0", "0.9.9"), newer("1.0.0", "1.0.0"), newer("0.1.0", "0.2.0"), newer("2", "1.0.0"), newer("9.9.9-x", "1.0.0")], [true, false, false, false, false]);
});

test("baixa o arquivo do jeito de instalar deste app, com a porcentagem subindo até 100; não baixa de novo", async () => {
  const r = rig(plain());
  await r.s.check({ blocking: true });
  assert.deepEqual([r.s.state.status, r.s.state.version, r.s.state.progress, r.s.state.blocking], ["ready", "0.2.0", 100, true]);
  const pcts = r.b.changes.filter((p): p is number => typeof p === "number");
  assert.ok(pcts.length >= 5 && pcts.every((p, i) => i === 0 || p >= pcts[i - 1]!), String(pcts));
  const got = await r.s.installer();
  assert.equal(got.kind, "win-setup");
  assert.ok(got.file.endsWith("StarChef-Desktop-Setup-0.2.0.exe") && existsSync(got.file));
  await r.s.check();
  assert.equal(r.b.hits.filter((h) => !h.endsWith(".json")).length, 1);
  r.end();
  const z = rig(plain(), { kind: "linux-zip" });
  await z.s.check();
  assert.ok((await z.s.installer()).file.endsWith("p-linux.zip"));
  z.end();
});

test("sem pacote para este computador, manifesto ruim, http e tamanho absurdo: erro sem baixar", async () => {
  for (const m of [plain({}, { "win-zip": art("a.zip") }), plain({ version: "x" }), plain({}, { "win-setup": art("a.exe", EXE, { url: "http://x/a.exe" }) }), plain({}, { "win-setup": art("a.exe", EXE, { size: 1e12 }) }), plain({}, { "win-setup": art("../a.exe") }), "{}", "lixo"]) {
    const r = rig(m);
    await r.s.check();
    assert.equal(r.s.state.status, "error", m);
    assert.equal(r.s.state.blocking, false);
    assert.equal(r.b.hits.length, 1);
    r.end();
  }
  const r = rig(plain({}, {}), { kind: "linux-deb" });
  await r.s.check();
  assert.match(r.s.state.message, /não tem pacote para este computador/);
  r.end();
});

test("com chave pública: só manifesto assinado por ela; sem chave, o envelope assinado também serve", async () => {
  const tampered = JSON.parse(signed()) as { payload: string; signature: string };
  tampered.payload = tampered.payload.replace("0.2.0", "0.3.0");
  for (const m of [plain(), signed(plain(), generateKeyPairSync("ed25519").privateKey), JSON.stringify(tampered)]) {
    const r = rig(m, { publicKey: PUB });
    await r.s.check();
    assert.equal(r.s.state.status, "error", m.slice(0, 40));
    r.end();
  }
  const ok = rig(signed(), { publicKey: PUB });
  await ok.s.check();
  assert.equal(ok.s.state.status, "ready");
  ok.end();
  assert.equal(readManifest(signed(), "").version, "0.2.0");
  // manifesto antigo (só o instalador) continua valendo para o Windows instalado
  const old = readManifest(JSON.stringify({ version: "0.2.0", url: "https://x/y.exe", sha256: sha(EXE), size: EXE.length }), "");
  assert.deepEqual([old.files["win-setup"]!.name, Object.keys(old.files)], ["StarChef-Desktop-Setup-0.2.0.exe", ["win-setup"]]);
});

test("arquivo diferente do anunciado não fica em disco; alterado depois não é instalado", async () => {
  for (const exe of [Buffer.from("instalad0r".repeat(1000)), Buffer.from("instalador maior".repeat(1000)), Buffer.from("x")]) {
    const r = rig(plain(), { exe });
    await r.s.check();
    assert.equal(r.s.state.status, "error");
    assert.deepEqual(readdirSync(r.dir), []);
    r.end();
  }
  const r = rig(plain());
  await r.s.check();
  writeFileSync((await r.s.installer()).file, "trocado!!!");
  await assert.rejects(r.s.installer(), /alterado/);
  r.end();
});

test("pular: para o download no meio, libera a tela e não deixa arquivo pela metade", async () => {
  const r = rig(plain(), { slow: true });
  const run = r.s.check({ blocking: true });
  while (r.s.state.status !== "downloading" || (r.s.state.progress ?? 0) < 10) await new Promise((x) => setTimeout(x, 5));
  assert.equal(r.s.state.blocking, true);
  r.s.skip();
  await run;
  assert.deepEqual([r.s.state.status, r.s.state.blocking], ["idle", false]);
  assert.match(r.s.state.message, /pulada/);
  assert.deepEqual(readdirSync(r.dir).filter((f) => !f.endsWith(".sha256")), []);
  r.end();
});

test("nunca rebaixa; desligada (sem endereço ou no modo de desenvolvimento) não consulta nada", async () => {
  const r = rig(plain(), { version: "0.2.0" });
  await r.s.check();
  assert.equal(r.s.state.status, "current");
  r.end();
  for (const off of [new UpdateService({ feed: "", publicKey: "", version: "0.1.0", dir: "x", kind: "win-setup", fetch: (() => assert.fail()) as unknown as typeof fetch }),
    new UpdateService({ feed: "https://f", publicKey: "", version: "0.1.0", dir: "x", kind: null, fetch: (() => assert.fail()) as unknown as typeof fetch })]) {
    await off.check();
    assert.equal(off.state.status, "off");
  }
});

/** Zip mínimo (deflate e sem compressão), como o do electron-builder: modos Unix no diretório central. */
function zip(files: { name: string; data?: Buffer; mode?: number; store?: boolean }[]) {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name), data = f.data ?? Buffer.alloc(0), body = f.store ? data : deflateRawSync(data), method = f.store ? 0 : 8;
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(method, 8); l.writeUInt32LE(body.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(method, 10); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(((f.mode ?? (f.name.endsWith("/") ? 0o040755 : 0o100644)) << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    locals.push(l, name, body); central.push(c, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, e]);
}

test("zip portátil: extrai pastas, arquivos e o modo de executável; caminho perigoso ou atalho recusa o zip inteiro", () => {
  const dest = mkdtempSync(join(tmpdir(), "starchef-zip-"));
  const big = Buffer.from("electron".repeat(5000));
  const n = extract(zip([{ name: "resources/" }, { name: "resources/app.asar", data: big }, { name: "starchef-desktop", data: Buffer.from("bin"), mode: 0o100755, store: true }]), join(dest, "novo"));
  assert.equal(n, 2);
  assert.deepEqual(readFileSync(join(dest, "novo", "resources", "app.asar")), big);
  if (process.platform !== "win32") assert.equal(statSync(join(dest, "novo", "starchef-desktop")).mode & 0o777, 0o755);
  for (const bad of [[{ name: "../fora.txt", data: Buffer.from("x") }], [{ name: "/abs.txt" }], [{ name: "C:/x.txt" }], [{ name: "link", mode: 0o120777, data: Buffer.from("/etc/passwd") }]]) assert.throws(() => entries(zip(bad)));
  assert.throws(() => entries(Buffer.from("não é zip")), /não é um zip/);
  assert.equal(existsSync(join(dest, "fora.txt")), false);
  rmSync(dest, { recursive: true, force: true });
});

test("jeito de instalar: desinstalador ao lado do .exe = instalado; /opt = .deb; o resto é portátil", () => {
  const has = (set: string[]) => (p: string) => set.includes(p);
  assert.equal(detectKind("win32", "C:\\Apps\\StarChef\\StarChef Desktop.exe", has(["C:\\Apps\\StarChef\\Uninstall StarChef Desktop.exe"])), "win-setup");
  assert.equal(detectKind("win32", "D:\\pdv\\StarChef Desktop.exe", has([])), "win-zip");
  assert.equal(detectKind("linux", "/opt/StarChef Desktop/starchef-desktop", has([])), "linux-deb");
  assert.equal(detectKind("linux", "/home/caixa/pdv/starchef-desktop", has([])), "linux-zip");
  assert.equal(detectKind("darwin", "/Applications/x", has([])), null);
});

test("troca de versão: instalador em silêncio na MESMA pasta; portátil do Windows copia por cima da MESMA pasta e devolve a anterior se falhar", () => {
  const win = plan("win-setup", { pid: 1, execPath: "C:\\a\\StarChef Desktop.exe", file: "C:\\u\\setup.exe", scriptDir: "C:\\u", version: "0.2.0" });
  assert.equal(win.command, "powershell.exe");
  assert.ok(win.script!.text.startsWith("\uFEFF"), "com BOM: acento no caminho");
  assert.match(win.script!.text, /Wait-Process -Id 1[\s\S]*\$setup = 'C:\\u\\setup\.exe'[\s\S]*'\/S', '--updated', '\/currentuser', "\/D=\$app"\)[\s\S]*-PassThru\r\n[\s\S]*WaitForExit\(600000\)/);
  assert.doesNotMatch(win.script!.text, /RunAs|-Wait\b|--force-run/, "sem -Wait (o PowerShell 5.1 esperaria o app) e sem --force-run (quem abre é o roteiro, depois da trava)");
  // visível e travado: trava antes de tudo, janela com a etapa; a trava sai antes de abrir o app
  assert.match(win.script!.text, /Set-Content -LiteralPath \$trava -Value \$PID[\s\S]*atualizando\.ps1[\s\S]*Wait-Process[\s\S]*Instalando a versão[\s\S]*Remove-Item -LiteralPath \$trava[\s\S]*Start-Process -FilePath \$exe[\s\S]*Remove-Item -LiteralPath \$etapa/);
  assert.deepEqual(win.extra!.map((f) => f.file), ["C:\\u\\atualizando.ps1"]);
  assert.ok(win.extra![0]!.text.startsWith("\uFEFF") && win.extra![0]!.text.includes("versão 0.2.0") && win.extra![0]!.text.includes("TopMost = $true"), "janela com a versão, na frente");
  const adm = plan("win-setup", { pid: 1, execPath: "C:\\Program Files\\StarChef Desktop\\StarChef Desktop.exe", file: "C:\\u\\setup.exe", scriptDir: "C:\\u", version: "0.2.0", admin: true });
  assert.match(adm.script!.text, /'\/allusers'[\s\S]*-PassThru -Verb RunAs/, "instalado para todos: elevado");
  const z = plan("win-zip", { pid: 42, execPath: "D:\\pdv d'Ana\\StarChef Desktop.exe", file: "x.zip", newDir: "C:\\u\\nova-versao", scriptDir: "C:\\u", version: "0.2.0" });
  assert.equal(z.command, "powershell.exe");
  assert.match(z.script!.text, /Wait-Process -Id 42/);
  assert.ok(z.script!.text.includes("'D:\\pdv d''Ana'"), "aspas escapadas");
  assert.ok(z.script!.text.includes("Set-Location -LiteralPath 'C:\\u'"), "fora da pasta do app");
  assert.match(z.script!.text, /robocopy \$app \$bak \/MIR[\s\S]*robocopy \$new \$app \/MIR[\s\S]*robocopy \$bak \$app \/MIR/);
  assert.doesNotMatch(z.script!.text, /Move-Item|\.old'|\.new'/, "nada de renomear a pasta do app nem criar outra ao lado");
  const l = plan("linux-zip", { pid: 7, execPath: "/home/a/pdv/starchef-desktop", file: "x.zip", newDir: "/home/a/pdv.new", scriptDir: "/tmp/u", version: "0.2.0" });
  assert.deepEqual([l.command, l.args], ["/bin/sh", ["/tmp/u/trocar-versao.sh"]]);
  assert.match(l.script!.text, /kill -0 7[\s\S]*mv "\$app" "\$old"[\s\S]*mv "\$old" "\$app"/);
  const d = plan("linux-deb", { pid: 7, execPath: "/opt/StarChef Desktop/starchef-desktop", file: "/u/a'b.deb", scriptDir: "/u", version: "0.2.0" });
  assert.match(d.script!.text, /pkexec dpkg -i '\/u\/a'\\''b\.deb'/);
});

test("roteiro de troca do Windows funciona de verdade: atualiza a MESMA pasta (mesmo sendo a pasta atual de outro processo) e reabre", { skip: process.platform !== "win32" }, () => {
  // acento no caminho: sem o BOM o PowerShell não achava a pasta e o app ficava na versão antiga
  const base = join(mkdtempSync(join(tmpdir(), "starchef-troca-")), "Área de Trabalho"), app = join(base, "pdv d'Ana"), updates = join(base, "updates"), novo = join(updates, "nova-versao"), mark = join(base, "abriu.txt");
  mkdirSync(join(app, "locales"), { recursive: true }); mkdirSync(novo, { recursive: true });
  writeFileSync(join(app, "versao.txt"), "velha");
  writeFileSync(join(app, "locales", "saiu.pak"), "x");
  writeFileSync(join(novo, "versao.txt"), "nova");
  // "executável" de mentira: um .cmd que marca que foi aberto
  // caminho relativo: o cmd lê o .cmd no código de página antigo e não entenderia o "Á" escrito dentro dele
  writeFileSync(join(novo, "abrir.cmd"), `@echo aberto> "%~dp0..\\abriu.txt"\r\n`);
  const p = plan("win-zip", { pid: 999_999, execPath: join(app, "abrir.cmd"), file: "x.zip", newDir: novo, scriptDir: updates, version: "0.2.0" });
  writeFileSync(p.script!.file, p.script!.text.replace("Start-Sleep -Seconds 8", "Start-Sleep -Seconds 0").replace("if (& $deApp) { return $true }", `if (Test-Path -LiteralPath '${mark.replace(/'/g, "''")}') { return $true }`));
  // pasta atual na pasta do app: o caso que deixava a versão nova ao lado ("pasta.new")
  execFileSync(p.command, p.args.filter((a) => a !== "-WindowStyle" && a !== "Hidden"), { stdio: "ignore", timeout: 120_000, cwd: app });
  for (let i = 0; i < 50 && !existsSync(mark); i++) execFileSync("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 100"]);
  assert.equal(readFileSync(join(app, "versao.txt"), "utf8"), "nova");
  assert.equal(existsSync(join(app, "locales", "saiu.pak")), false, "o que saiu da versão é apagado");
  assert.deepEqual(readdirSync(base).sort(), ["abriu.txt", "pdv d'Ana", "updates"], "nenhuma pasta nova ao lado do app");
  assert.equal(existsSync(novo) || existsSync(join(updates, "versao-anterior")), false, "limpa o que usou");
  assert.ok(existsSync(mark), "reabriu");
  assert.equal(existsSync(join(updates, LOCK)), false, "sem trava depois da troca");
  assert.match(readFileSync(join(updates, LOG), "utf8"), /troca para 0\.2\.0 \(win-zip\) em .*Área de Trabalho/, "registra a troca, com o acento certo");
  rmSync(join(base, ".."), { recursive: true, force: true });
});

test("roteiro do instalador funciona de verdade: espera o app, roda na MESMA pasta, registra o código e reabre", { skip: process.platform !== "win32" }, () => {
  const base = join(mkdtempSync(join(tmpdir(), "starchef-setup-")), "Área de Trabalho"), app = join(base, "StarChef Desktop"), updates = join(base, "updates"), mark = join(base, "abriu.txt"), got = join(base, "argumentos.txt");
  mkdirSync(app, { recursive: true }); mkdirSync(updates);
  writeFileSync(join(app, "abrir.cmd"), `@echo aberto> "%~dp0..\\abriu.txt"\r\n`);
  // instalador de mentira: guarda os argumentos que recebeu
  writeFileSync(join(updates, "setup.cmd"), `@echo %*> "%~dp0..\\argumentos.txt"\r\n@exit /b 0\r\n`);
  const p = plan("win-setup", { pid: 999_999, execPath: join(app, "abrir.cmd"), file: join(updates, "setup.cmd"), scriptDir: updates, version: "0.2.0" });
  // o "app" de mentira é um .cmd (não fica como processo da pasta): abriu = o arquivo marcador existe
  writeFileSync(p.script!.file, p.script!.text.replace("if (& $deApp) { return $true }", `if (Test-Path -LiteralPath '${mark.replace(/'/g, "''")}') { return $true }`));
  for (const f of p.extra ?? []) writeFileSync(f.file, f.text);
  execFileSync(p.command, p.args.filter((a) => a !== "-WindowStyle" && a !== "Hidden"), { stdio: "ignore", timeout: 120_000 });
  for (let i = 0; i < 50 && !existsSync(mark); i++) execFileSync("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 100"]);
  assert.match(readFileSync(got, "latin1").trim(), /^\/S --updated \/currentuser \/D=/, "silencioso, como atualização, na pasta do app");
  assert.equal(existsSync(join(updates, LOCK)) || existsSync(join(updates, STATUS)), false, "trava e etapa saem: o app abre e a janela fecha");
  assert.ok(existsSync(mark), "reabriu");
  const log = readFileSync(join(updates, LOG), "utf8");
  assert.match(log, /instalador terminou com código 0/);
  assert.match(log, /app reaberto/);
  assert.match(log, /ERRO: depois da troca o app ainda está na versão/, "o .exe de mentira não tem versão: o registro diz que não trocou");
  rmSync(join(base, ".."), { recursive: true, force: true });
});

test("guarda da troca: fechar a versão que entregou a troca não apaga o pendente; o motivo vem do registro", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-guarda-")), g = new UpdateGuard(dir);
  g.begin("0.1.6", "0.1.7", null);
  g.settle("0.1.6");
  assert.equal(g.read()?.to, "0.1.7", "a 0.1.6 fechou para trocar: continua pendente");
  assert.equal(g.boot("0.1.6"), null);
  assert.equal(g.swapFailed(), "0.1.7", "reabriu a antiga: a troca falhou e não é repetida sozinha");
  writeFileSync(join(dir, LOG), "2026-11-30 10:00:00 troca para 0.1.7\r\n2026-11-30 10:00:09 ERRO: arquivos do app em uso; a versão anterior voltou\r\n");
  assert.equal(g.lastError(), "arquivos do app em uso; a versão anterior voltou");
  g.begin("0.1.6", "0.1.7", null);
  assert.equal(g.boot("0.1.7"), null);
  g.settle("0.1.7");
  assert.equal(g.read(), null, "a nova abriu e fechou: confirmada");
  rmSync(dir, { recursive: true, force: true });
});

test("trava da troca: com o roteiro vivo e recente, o app não abre; esquecida, de processo morto ou ilegível, abre", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-trava-")), file = join(dir, LOCK), now = Date.now();
  assert.equal(updateRunning(file, now, () => true), false, "sem trava");
  writeFileSync(file, "\uFEFF4242\r\n");
  assert.equal(updateRunning(file, now, (pid) => pid === 4242), true, "roteiro vivo");
  assert.equal(updateRunning(file, now, () => false), false, "roteiro morreu (desligaram no meio)");
  assert.equal(updateRunning(file, now + 21 * 60_000, () => true), false, "trava de mais de 20 minutos não segura o caixa");
  writeFileSync(file, String(process.pid));
  assert.equal(updateRunning(file, now, () => true), false, "o próprio app nunca se trava");
  writeFileSync(file, "lixo");
  assert.equal(updateRunning(file, now, () => true), false);
  rmSync(dir, { recursive: true, force: true });
});
