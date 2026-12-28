/**
 * Retenção e cópia de segurança. Venda, caixa, auditoria, nota e XML NUNCA são apagados aqui (guarda fiscal de anos).
 * Só sai o que é técnico e já cumpriu o papel: corpo de evento confirmado pelo StarChef e cupom de cozinha impresso.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

import type { Handle } from "./index.ts";

/** A cópia do dia: a mais nova fica como banco pronto para abrir; as anteriores, compactadas (`.sqlite.gz`). */
const DAY = 86_400_000, DAILY = /^diario-(\d{4}-\d{2}-\d{2})\.sqlite(\.gz)?$/, PLAIN = /^diario-\d{4}-\d{2}-\d{2}\.sqlite$/;
export const KEEP = { outboxDays: 90, kitchenDays: 30, daily: 7, migration: 5 };

export function prune(h: Handle, now = Date.now()): { events: number; tickets: number } {
  const before = (days: number) => new Date(now - days * DAY).toISOString();
  return h.raw.transaction(() => ({
    // A linha fica (o cancelamento pergunta "foi enviada?"); só o corpo é esvaziado. Fechamento consulta o corpo: caixa aberto não entra.
    // Pendência parada segura o que é DELA (a venda, o cartão): as releituras do corpo enviado são sempre da mesma entidade.
    // Antes, uma única venda recusada segurava a limpeza da loja inteira, e a fila crescia sem fim (meio milhão de linhas num ano).
    events: h.raw.prepare(`UPDATE sync_outbox SET payload='{}' WHERE status='sent' AND payload <> '{}' AND created_at < ?
      AND NOT EXISTS (SELECT 1 FROM sync_outbox p WHERE p.entity_id = sync_outbox.entity_id AND p.status <> 'sent')
      AND NOT EXISTS (SELECT 1 FROM cash_sessions c WHERE c.status='open' AND c.opened_at <= sync_outbox.created_at)`).run(before(KEEP.outboxDays)).changes,
    tickets: h.raw.prepare("DELETE FROM kitchen_jobs WHERE status IN ('done','failed') AND created_at < ?").run(before(KEEP.kitchenDays)).changes,
  }))();
}

/** Cópias em andamento (por banco): duas ao mesmo tempo escreveriam o mesmo `diario.part`. */
const running = new Set<string>();

/** Uma cópia íntegra por dia, sem travar o caixa. Devolve o arquivo, ou null se a de hoje já existe (ou já está saindo). */
export async function dailyBackup(h: Handle, now = new Date()): Promise<string | null> {
  if (h.path === ":memory:" || running.has(h.path)) return null;
  running.add(h.path);
  try {
    return await copyOfDay(h, now);
  } finally {
    running.delete(h.path);
  }
}

async function copyOfDay(h: Handle, now: Date): Promise<string | null> {
  const dir = join(dirname(h.path), "backups"), day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const file = join(dir, `diario-${day}.sqlite`);
  if (existsSync(file)) return null;
  mkdirSync(dir, { recursive: true });
  const part = join(dir, "diario.part");
  rmSync(part, { force: true });
  await h.raw.backup(part);
  renameSync(part, file); // nome definitivo só com a cópia completa
  // Só os últimos `KEEP.daily` dias (compactados ou não). A de hoje fica como banco, pronta para recuperar; as anteriores
  // viram .gz (de 4 a 6 vezes menores): sete cópias inteiras de um banco de um ano passavam de 5 GB no disco do caixa.
  const days = readdirSync(dir).filter((x) => DAILY.test(x)).sort();
  const keep = new Set([...new Set(days.map((x) => x.slice(7, 17)))].slice(-KEEP.daily));
  for (const f of days.filter((x) => !keep.has(x.slice(7, 17)))) rmSync(join(dir, f), { force: true });
  for (const f of days.filter((x) => keep.has(x.slice(7, 17)) && PLAIN.test(x) && x !== `diario-${day}.sqlite`)) await compress(join(dir, f));
  const names = readdirSync(dir);
  const old = names.filter((x) => x.endsWith(".bak")).sort((a, b) => statSync(join(dir, a)).mtimeMs - statSync(join(dir, b)).mtimeMs);
  for (const f of old.slice(0, -KEEP.migration)) rmSync(join(dir, f), { force: true });
  return file;
}

/** `x.sqlite` → `x.sqlite.gz`, sem travar o processo (zlib em outra thread). O original só sai com o .gz completo. */
async function compress(file: string) {
  const part = `${file}.gz.part`;
  try {
    await pipeline(createReadStream(file), createGzip({ level: 6 }), createWriteStream(part));
    renameSync(part, `${file}.gz`);
    rmSync(file, { force: true });
  } catch {
    rmSync(part, { force: true }); // sem espaço ou arquivo preso: a cópia fica inteira, tenta de novo amanhã
  }
}
