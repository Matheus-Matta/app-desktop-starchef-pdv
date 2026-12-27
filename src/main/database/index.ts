/**
 * Abertura do SQLite operacional: pragmas de durabilidade, migrations e backup antes de migrar.
 * Sem dependência de Electron (testável em Node): o caminho vem de quem chama.
 */
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

import { MIGRATIONS, type Migration } from "./migrations.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof open>["db"];
export type Raw = Database.Database;
export type Handle = { db: ReturnType<typeof drizzle<typeof schema>>; raw: Raw; path: string; /** Versão do banco antes de esta abertura migrá-lo; null se não migrou. */ migratedFrom: number | null;
  /** Esta abertura conferiu a integridade do banco (`checkDue`). */ checked: boolean };

export function open(path: string, migrations: Migration[] = MIGRATIONS, now = Date.now()): Handle {
  const memory = path === ":memory:";
  if (!memory) mkdirSync(dirname(path), { recursive: true });
  const raw = new Database(path);
  // WAL + synchronous=FULL: um commit confirmado sobrevive a queda de energia.
  raw.pragma("journal_mode = WAL");
  raw.pragma("synchronous = FULL");
  raw.pragma("foreign_keys = ON");
  raw.pragma("busy_timeout = 5000");
  let migratedFrom: number | null = null, checked = false;
  const marker = `${path}.aberto`;
  try {
    const before = schemaVersion(raw);
    migrate(raw, path, migrations);
    if (before > 0 && schemaVersion(raw) !== before) migratedFrom = before;
    if (checkDue(raw, memory || migratedFrom !== null || existsSync(marker), now)) {
      const integrity = raw.pragma("quick_check", { simple: true }); // a conferência completa cresce com a loja e atrasaria a abertura
      if (integrity !== "ok") throw new Error(`Banco local corrompido (quick_check: ${String(integrity)}).`);
      raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('db.checked_at',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(String(now), new Date(now).toISOString());
      checked = true;
    }
    if (!memory) writeFileSync(marker, String(process.pid)); // sai no fechamento normal; ficou = a sessão caiu
  } catch (error) {
    raw.close(); // não deixa o arquivo preso (no Windows impede até apagar/restaurar)
    throw error;
  }
  // o Drizzle fica com o banco sem o cache: ele troca o modo das próprias consultas (`.raw()`), e uma consulta guardada
  // voltaria em outro modo para quem a pedisse depois
  return { db: drizzle(raw, { schema }), raw: reusing(raw, memory ? null : marker), path, migratedFrom, checked };
}

/**
 * A conferência de integridade percorre o banco inteiro: 1,3 s numa loja de um ano (757 MB) neste PC, vários segundos num
 * PC de caixa com disco mecânico — a cada login e a cada abertura do app. Ela vale quando há risco: a sessão anterior não
 * fechou (queda de energia, app derrubado: é aí que um banco se estraga), o banco acabou de migrar, ou faz um dia.
 */
/**
 * O que a próxima abertura deste banco fará de demorado, lendo sem abrir para escrita: "migrate" (versão nova do app:
 * cópia de segurança, migrações e conferência; 15 a 20 s num PC de loja com um ano de vendas), "check" (depois de queda
 * ou uma vez por dia) ou null. A abertura é síncrona e a janela só vem depois dela: com isto o início mostra um aviso.
 */
export function openWork(path: string, migrations: Migration[] = MIGRATIONS, now = Date.now()): "migrate" | "check" | null {
  if (!existsSync(path)) return null;
  let raw: Raw;
  try { raw = new Database(path, { readonly: true, fileMustExist: true }); } catch { return null; }
  try {
    const version = schemaVersion(raw);
    if (version > 0 && version < (migrations.at(-1)?.version ?? 0)) return "migrate";
    return checkDue(raw, existsSync(`${path}.aberto`), now) ? "check" : null;
  } catch {
    return null; // sem a tabela de configurações (banco novo): a abertura é rápida
  } finally {
    raw.close();
  }
}

function checkDue(raw: Raw, risky: boolean, now: number): boolean {
  if (risky) return true;
  const at = Number((raw.prepare("SELECT value v FROM settings WHERE key='db.checked_at'").get() as { v: string } | undefined)?.v);
  return !Number.isFinite(at) || now - at >= 86_400_000 || now < at;
}

/**
 * O mesmo banco, com cada comando SQL compilado uma vez só. O código chama `h.raw.prepare(...)` em ~350 lugares, vários
 * a cada poucos segundos (fila, rede, cozinha, bandeja): compilar de novo custa ~13 vezes a consulta (medido: 18 µs contra
 * 1,4 µs). Comandos montados com partes variáveis não crescem sem fim: guarda os 400 mais usados.
 */
function reusing(raw: Raw, marker: string | null): Raw {
  const kept = new Map<string, Database.Statement>(), bound = new Map<PropertyKey, unknown>();
  const prepare = (sql: string) => {
    let st = kept.get(sql);
    if (st) { kept.delete(sql); kept.set(sql, st); return st; } // o mais recente fica no fim
    st = raw.prepare(sql);
    kept.set(sql, st);
    if (kept.size > 400) kept.delete(kept.keys().next().value as string);
    return st;
  };
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === "prepare") return prepare;
      // fechou normalmente: a próxima abertura não precisa conferir o banco inteiro
      if (prop === "close") return () => { const r = target.close(); if (marker) rmSync(marker, { force: true }); return r; };
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      if (!bound.has(prop)) bound.set(prop, (v as (...a: unknown[]) => unknown).bind(target));
      return bound.get(prop);
    },
  });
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
    // Só esta conexão usa o arquivo agora: com o WAL descarregado, o arquivo É o banco, e copiá-lo leva 0,2 s numa loja de um
    // ano (o VACUUM INTO, que reconstrói tudo, levava de 2 a 10 s com o app parado no primeiro login depois da atualização).
    const [cp] = raw.pragma("wal_checkpoint(TRUNCATE)") as { busy: number; log: number; checkpointed: number }[];
    if (cp && cp.busy === 0 && cp.log === 0) copyFileSync(path, backup);
    else raw.prepare("VACUUM INTO ?").run(backup);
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

