/**
 * Abertura do SQLite operacional: pragmas de durabilidade, migrations e backup antes de migrar.
 * Sem dependência de Electron (testável em Node): o caminho vem de quem chama.
 */
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

import { MIGRATIONS, type Migration } from "./migrations.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof open>["db"];
export type Raw = Database.Database;
export type Handle = { db: ReturnType<typeof drizzle<typeof schema>>; raw: Raw; path: string; /** Versão do banco antes de esta abertura migrá-lo; null se não migrou. */ migratedFrom: number | null };

export function open(path: string, migrations: Migration[] = MIGRATIONS): Handle {
  const memory = path === ":memory:";
  if (!memory) mkdirSync(dirname(path), { recursive: true });
  const raw = new Database(path);
  // WAL + synchronous=FULL: um commit confirmado sobrevive a queda de energia.
  raw.pragma("journal_mode = WAL");
  raw.pragma("synchronous = FULL");
  raw.pragma("foreign_keys = ON");
  raw.pragma("busy_timeout = 5000");
  let migratedFrom: number | null = null;
  try {
    const before = schemaVersion(raw);
    migrate(raw, path, migrations);
    if (before > 0 && schemaVersion(raw) !== before) migratedFrom = before;
    const integrity = raw.pragma("quick_check", { simple: true }); // a conferência completa cresce com a loja e atrasaria a abertura
    if (integrity !== "ok") throw new Error(`Banco local corrompido (quick_check: ${String(integrity)}).`);
  } catch (error) {
    raw.close(); // não deixa o arquivo preso (no Windows impede até apagar/restaurar)
    throw error;
  }
  return { db: drizzle(raw, { schema }), raw, path, migratedFrom };
}

export function schemaVersion(raw: Raw): number {
  return Number(raw.pragma("user_version", { simple: true }));
}

function migrate(raw: Raw, path: string, migrations: Migration[]) {
  const current = schemaVersion(raw);
  const latest = migrations.reduce((m, x) => Math.max(m, x.version), 0);
  if (current > latest) {
    throw new Error(`O banco local (v${current}) é mais novo que este aplicativo (v${latest}). Atualize o StarChef.`);
  }
  const pending = migrations.filter((m) => m.version > current).sort((a, b) => a.version - b.version);
  if (pending.length === 0) return;
  // Backup consistente (VACUUM INTO não depende de WAL) antes de alterar um banco que já tem dados.
  if (current > 0 && path !== ":memory:") {
    const backup = join(dirname(path), "backups", `${basename(path)}.v${current}.${Date.now()}.bak`);
    mkdirSync(dirname(backup), { recursive: true });
    raw.prepare("VACUUM INTO ?").run(backup);
    if (!existsSync(backup)) throw new Error("Falha ao criar backup antes da migration.");
  }
  for (const m of pending) {
    // Cada migration roda em UMA transação junto com o novo user_version: ou aplica inteira ou nada.
    raw.transaction(() => {
      raw.exec(m.sql);
      raw.pragma(`user_version = ${m.version}`);
    })();
  }
}

