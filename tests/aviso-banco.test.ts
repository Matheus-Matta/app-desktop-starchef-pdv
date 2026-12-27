// Aviso do início quando a loja abre devagar (src/main/splash.ts): a abertura do banco é síncrona e a janela só vem
// depois dela; com um ano de vendas a atualização leva 15 a 20 s num PC de loja, sem nada na tela.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MIGRATIONS } from "../src/main/database/migrations.ts";
import { open, openWork } from "../src/main/database/index.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "aviso-banco-"));

test("openWork: diz o que a próxima abertura fará de demorado sem mexer no banco", () => {
  const dir = tmp(), path = join(dir, "starchef.sqlite"), day = 86_400_000;
  try {
    assert.equal(openWork(path), null, "sem banco: loja nova, abertura rápida");
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    open(path, MIGRATIONS, t0).raw.close();
    assert.equal(openWork(path, MIGRATIONS, t0 + 60_000), null, "conferido há pouco e fechado direito");
    assert.equal(openWork(path, MIGRATIONS, t0 + day), "check", "uma vez por dia");
    writeFileSync(`${path}.aberto`, "123");
    assert.equal(openWork(path, MIGRATIONS, t0 + 60_000), "check", "o app caiu com o banco aberto");
    assert.equal(openWork(path, [...MIGRATIONS, { version: 999, name: "x", sql: "SELECT 1;" }], t0 + 60_000), "migrate", "versão nova do app");
    // só leu: nem a versão nem a marca de conferência mudaram
    const h = open(path, MIGRATIONS, t0 + 60_000);
    assert.equal(h.migratedFrom, null);
    h.raw.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("openWork: banco que não abre ou sem tabelas não trava o início", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "lixo.sqlite"), "isto não é um banco");
    assert.equal(openWork(join(dir, "lixo.sqlite")), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("splashText: migrar avisa que é a atualização; conferir, a conferência; nada a fazer, sem aviso", async () => {
  const { splashText } = await import("../src/main/splash.ts");
  assert.match(splashText("x", () => "migrate")!, /Atualizando o banco/);
  assert.match(splashText("x", () => "check")!, /Conferindo/);
  assert.equal(splashText("x", () => null), null);
  assert.equal(splashText(join(tmpdir(), "nao-existe", "starchef.sqlite")), null, "com o openWork de verdade: sem banco, sem aviso");
});
