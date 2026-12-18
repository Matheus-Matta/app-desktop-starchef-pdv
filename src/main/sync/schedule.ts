/**
 * Reenvio automático, uma vez por dia num horário (18:00 por padrão): o "Reenviar tudo" da F9 (operações para o
 * StarChef) e o "Refazer todas" das notas com erro (F8 › Nota fiscal), cada um ligado à parte. Fica no banco da loja.
 * PDV fechado no horário: reenvia quando abrir, no mesmo dia (uma vez só); no dia seguinte, só no horário de novo.
 */
import type { Handle } from "../database/index.ts";
import { DomainError, nowIso } from "../services/common.ts";
import type { RetrySchedule } from "../../shared/ipc.ts";

const KEY = "retry.schedule";
export const DEFAULT_SCHEDULE: RetrySchedule = { sync: false, fiscal: false, time: "18:00", lastRunAt: null, lastResult: null };
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Dia local deste PC (AAAA-MM-DD), para "já rodou hoje". */
const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function getSchedule(h: Handle): RetrySchedule {
  const r = h.raw.prepare("SELECT value FROM settings WHERE key=?").get(KEY) as { value: string } | undefined;
  if (!r) return { ...DEFAULT_SCHEDULE };
  try {
    const v = JSON.parse(r.value) as Partial<RetrySchedule>;
    return {
      sync: v.sync === true, fiscal: v.fiscal === true, time: typeof v.time === "string" && TIME.test(v.time) ? v.time : DEFAULT_SCHEDULE.time,
      lastRunAt: typeof v.lastRunAt === "string" ? v.lastRunAt : null, lastResult: typeof v.lastResult === "string" ? v.lastResult : null,
    };
  } catch {
    return { ...DEFAULT_SCHEDULE };
  }
}

function write(h: Handle, s: RetrySchedule) {
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(KEY, JSON.stringify(s), nowIso());
}

/** Liga, desliga ou troca o horário. Só o que veio muda; horário fora de HH:MM é recusado. */
export function setSchedule(h: Handle, patch: { sync?: unknown; fiscal?: unknown; time?: unknown }): RetrySchedule {
  const s = getSchedule(h);
  if (patch.time !== undefined) {
    if (typeof patch.time !== "string" || !TIME.test(patch.time)) throw new DomainError("Horário inválido: use HH:MM, de 00:00 a 23:59.");
    s.time = patch.time;
  }
  if (typeof patch.sync === "boolean") s.sync = patch.sync;
  if (typeof patch.fiscal === "boolean") s.fiscal = patch.fiscal;
  write(h, s);
  return s;
}

/** Está na hora: algo ligado, já passou do horário hoje e ainda não rodou hoje. */
export function due(s: RetrySchedule, now: Date): boolean {
  if (!s.sync && !s.fiscal) return false;
  const [hh = 0, mm = 0] = s.time.split(":").map(Number);
  if (now.getHours() * 60 + now.getMinutes() < hh * 60 + mm) return false;
  return !s.lastRunAt || day(new Date(s.lastRunAt)) !== day(now);
}

/** Marca antes de reenviar: um erro no meio não faz repetir a cada minuto. */
export function markRun(h: Handle, now: Date, result: string | null) {
  write(h, { ...getSchedule(h), lastRunAt: now.toISOString(), lastResult: result });
}
