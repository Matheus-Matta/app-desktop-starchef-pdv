import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { getTableConfig } from "drizzle-orm/sqlite-core";

import { open, schemaVersion } from "../src/main/database/index.ts";
import { MIGRATIONS } from "../src/main/database/migrations.ts";
import * as schema from "../src/main/database/schema.ts";

test("migrations aplicam e definem user_version", () => {
  const { raw } = open(":memory:");
  assert.equal(schemaVersion(raw), MIGRATIONS.at(-1)!.version);
  assert.equal(raw.pragma("foreign_keys", { simple: true }), 1);
});

test("schema.ts do Drizzle bate com as colunas reais do SQLite", () => {
  const { raw } = open(":memory:");
  for (const table of Object.values(schema)) {
    const cfg = getTableConfig(table);
    const real = (raw.prepare(`PRAGMA table_info(${cfg.name})`).all() as { name: string }[]).map((c) => c.name).sort();
    assert.deepEqual(cfg.columns.map((c) => c.name).sort(), real, `colunas de ${cfg.name}`);
  }
});

test("constraints recusam valores inválidos (CHECK, FK, único)", () => {
  const { raw } = open(":memory:");
  assert.throws(() => raw.prepare("INSERT INTO cash_sessions VALUES ('c','open',-1,'t',NULL,NULL,NULL,NULL,NULL,'T',NULL,NULL,NULL,NULL,NULL,NULL,NULL)").run());
  raw.prepare("INSERT INTO cash_sessions VALUES ('c1','open',0,'t',NULL,NULL,NULL,NULL,NULL,'T',NULL,NULL,NULL,NULL,NULL,NULL,NULL)").run();
  assert.throws(() => raw.prepare("INSERT INTO cash_sessions VALUES ('c2','open',0,'t',NULL,NULL,NULL,NULL,NULL,'T',NULL,NULL,NULL,NULL,NULL,NULL,NULL)").run(), /UNIQUE/);
  assert.throws(() => raw.prepare("INSERT INTO cash_movements VALUES ('m','nao-existe','supply',1,'', 't', NULL, NULL, NULL)").run(), /FOREIGN KEY/);
});

test("banco em disco: WAL, reabre com os dados e faz backup ao migrar", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-db-"));
  try {
    const path = join(dir, "t.sqlite");
    const a = open(path);
    assert.equal(a.raw.pragma("journal_mode", { simple: true }), "wal");
    a.raw.prepare("INSERT INTO settings VALUES ('k','v','t')").run();
    a.raw.close();
    const v2 = [...MIGRATIONS, { version: 99, name: "x", sql: "CREATE TABLE extra (id TEXT PRIMARY KEY) STRICT;" }];
    const b = open(path, v2);
    assert.equal(schemaVersion(b.raw), 99);
    assert.equal((b.raw.prepare("SELECT value FROM settings WHERE key='k'").get() as { value: string }).value, "v");
    assert.equal(readdirSync(join(dir, "backups")).length, 1);
    b.raw.close();
    // app antigo não abre banco mais novo
    assert.throws(() => open(path), /mais novo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration que falha reverte tudo e mantém a versão anterior", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-db-"));
  try {
    const path = join(dir, "t.sqlite");
    open(path).raw.close();
    const bad = [...MIGRATIONS, { version: 50, name: "ruim", sql: "CREATE TABLE a (id TEXT) STRICT; CREATE TABLE a (id TEXT) STRICT;" }];
    assert.throws(() => open(path, bad));
    const again = open(path);
    assert.equal(schemaVersion(again.raw), MIGRATIONS.at(-1)!.version);
    assert.equal(again.raw.prepare("SELECT name FROM sqlite_master WHERE name='a'").get(), undefined);
    again.raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
