import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LOG } from "../src/main/update/apply.ts";
import { friendly, NsisUpdate, setupPath, type Token, type Updater } from "../src/main/update/nsis.ts";

class Cancel implements Token { cancelled = false; cancel() { this.cancelled = true; } }

/** O NsisUpdater de mentira: anuncia `version`, "baixa" um instalador e guarda o pedido de instalação. */
function rig(o: { version?: string; available?: boolean; checkFails?: Error; hang?: boolean; slow?: boolean; installed?: string; blocked?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "starchef-nsis-")), cache = mkdtempSync(join(tmpdir(), "starchef-nsis-cache-"));
  const on: Record<string, ((x: never) => void)[]> = {}, b = { installs: [] as [boolean?, boolean?][], downloads: 0, progress: [] as (number | null)[] };
  const updater: Updater = {
    autoDownload: true, autoInstallOnAppQuit: true, disableDifferentialDownload: false, allowDowngrade: true, logger: null,
    on: ((event: string, listener: (x: never) => void) => { (on[event] ??= []).push(listener); }) as Updater["on"],
    checkForUpdates: async () => {
      if (o.hang) return new Promise(() => undefined);
      if (o.checkFails) throw o.checkFails;
      return { updateInfo: { version: o.version ?? "0.2.0" }, isUpdateAvailable: o.available ?? true };
    },
    downloadUpdate: async (token) => {
      b.downloads++;
      for (const percent of [10, 55.5, 99.7]) {
        if (o.slow) await new Promise((r) => setTimeout(r, 30));
        if ((token as unknown as Token).cancelled) throw new Error("cancelled");
        for (const l of on["download-progress"] ?? []) l({ percent } as never);
      }
      const file = join(cache, "installer.exe");
      writeFileSync(file, `instalador ${o.version ?? "0.2.0"}`);
      return [file];
    },
    quitAndInstall: (silent, run) => { b.installs.push([silent, run]); },
  };
  const s: NsisUpdate = new NsisUpdate({ updater, token: () => new Cancel(), version: o.installed ?? "0.1.17", dir, blocked: () => o.blocked ?? "", timeout: 50, onChange: () => b.progress.push(s.state.progress) });
  return { s, b, dir, updater, on, end: () => { rmSync(dir, { recursive: true, force: true }); rmSync(cache, { recursive: true, force: true }); } };
}

test("liga o electron-updater do nosso jeito: sem baixar sozinho, nunca instala ao fechar, nunca rebaixa, e com ouvinte de erro", () => {
  const { updater, on, end } = rig();
  assert.deepEqual([updater.autoDownload, updater.autoInstallOnAppQuit, updater.disableDifferentialDownload, updater.allowDowngrade], [false, false, true, false]);
  assert.ok(updater.logger && on.error?.length, "um erro do atualizador sem ouvinte derrubaria o processo principal");
  end();
});

test("versão nova: baixa com a porcentagem até 100, guarda o instalador como caminho de volta e instala em silêncio reabrindo o app", async () => {
  const { s, b, dir, end } = rig();
  // instalador da versão em uso (caminho de volta desta troca) e uma sobra de outra versão
  const mine = setupPath(dir, "0.1.17");
  writeFileSync(mine, "instalador 0.1.17");
  writeFileSync(`${mine}.sha256`, createHash("sha256").update("instalador 0.1.17").digest("hex"));
  writeFileSync(setupPath(dir, "0.1.10"), "velho");
  await s.check({ blocking: true });
  assert.deepEqual([s.state.status, s.state.version, s.state.progress, s.state.blocking], ["ready", "0.2.0", 100, true]);
  assert.deepEqual(b.progress.filter((p) => p !== null && p > 0 && p < 100), [10, 55, 99], "a tela mostra a porcentagem; 100 só quando pronto");
  assert.deepEqual(await s.current(), { file: mine, sha256: createHash("sha256").update("instalador 0.1.17").digest("hex") });
  assert.equal(await s.prepare(), "0.2.0");
  assert.equal(readFileSync(setupPath(dir, "0.2.0"), "utf8"), "instalador 0.2.0");
  assert.equal(readFileSync(`${setupPath(dir, "0.2.0")}.sha256`, "utf8"), createHash("sha256").update("instalador 0.2.0").digest("hex"));
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".exe")).sort(), ["StarChef-Desktop-Setup-0.1.17.exe", "StarChef-Desktop-Setup-0.2.0.exe"], "sobra de outra versão apagada");
  s.installing();
  assert.deepEqual([s.state.status, s.state.blocking], ["installing", true]);
  s.install();
  assert.deepEqual(b.installs, [[true, true]], "silencioso e --force-run: o próprio instalador abre o app de novo");
  assert.match(readFileSync(join(dir, LOG), "utf8"), /troca para 0\.2\.0 \(win-setup\)/);
  end();
});

test("mesma versão, versão menor, sem novidade e versão desfeita: nada baixa", async () => {
  for (const [o, message] of [[{ version: "0.1.17" }, ""], [{ version: "0.1.9" }, ""], [{ available: false }, ""], [{ blocked: "0.2.0" }, "A versão 0.2.0 não abriu aqui e foi desfeita."]] as const) {
    const { s, b, end } = rig(o);
    await s.check({ blocking: true });
    assert.deepEqual([s.state.status, s.state.message, b.downloads, s.state.blocking], ["current", message, 0, false]);
    end();
  }
});

test("pular: para o download no meio e libera a tela; nada fica pronto para instalar", async () => {
  const { s, end } = rig({ slow: true });
  const running = s.check({ blocking: true });
  await new Promise((r) => setTimeout(r, 40));
  s.skip();
  await running;
  assert.deepEqual([s.state.status, s.state.blocking], ["idle", false]);
  assert.match(s.state.message, /Atualização pulada/);
  await assert.rejects(s.prepare(), /Nenhuma atualização pronta/);
  end();
});

test("falha ao buscar: mensagem para o operador, o técnico no registro; servidor mudo não prende a tela", async () => {
  for (const [o, message] of [[{ checkFails: new Error("HttpError: 404 Not Found\n\"method: GET url: https://x/latest.yml\"") }, "Nenhuma versão publicada ainda."],
    [{ checkFails: new Error("net::ERR_INTERNET_DISCONNECTED") }, "Sem conexão com o servidor de atualização."], [{ hang: true }, "Sem conexão com o servidor de atualização."]] as const) {
    const { s, dir, end } = rig(o);
    await s.check({ blocking: true });
    assert.deepEqual([s.state.status, s.state.message, s.state.blocking], ["error", message, false]);
    assert.match(readFileSync(join(dir, LOG), "utf8"), /falha ao buscar ou baixar/);
    end();
  }
  assert.equal(friendly(new Error("sha512 checksum mismatch")), "A atualização baixada não confere. Ela será baixada de novo.");
});

test("instalação que não pôde começar devolve o sistema, com o motivo", async () => {
  const { s, dir, end } = rig();
  await s.check({ blocking: true });
  s.failed("Termine ou suspenda a venda em andamento.");
  assert.deepEqual([s.state.status, s.state.blocking, s.state.message], ["ready", false, "Termine ou suspenda a venda em andamento."]);
  assert.equal(existsSync(setupPath(dir, "0.2.0")), false, "só guarda o instalador quando a troca começa");
  end();
});
