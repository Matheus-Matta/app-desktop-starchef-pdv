/**
 * Retenção e cópia de segurança. Venda, caixa, auditoria, nota e XML NUNCA são apagados aqui (guarda fiscal de anos).
 * Só sai o que é técnico e já cumpriu o papel: corpo de evento confirmado pelo StarChef e cupom de cozinha impresso.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Handle } from "./index.ts";

const DAY = 86_400_000, DAILY = /^diario-(\d{4}-\d{2}-\d{2})\.sqlite$/;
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
  const { renameSync } = await import("node:fs");
  renameSync(part, file); // nome definitivo só com a cópia completa
  const names = readdirSync(dir);
  for (const f of names.filter((x) => DAILY.test(x)).sort().slice(0, -KEEP.daily)) rmSync(join(dir, f), { force: true });
  const old = names.filter((x) => x.endsWith(".bak")).sort((a, b) => statSync(join(dir, a)).mtimeMs - statSync(join(dir, b)).mtimeMs);
  for (const f of old.slice(0, -KEEP.migration)) rmSync(join(dir, f), { force: true });
  return file;
}
