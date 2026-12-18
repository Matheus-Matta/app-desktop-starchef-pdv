/**
 * Reenvio automático no horário do dia (18:00 por padrão), ligado à parte na F9 (operações para o StarChef) e na
 * F8 › Nota fiscal (notas com erro). O horário é um só para os dois.
 */
import { useCallback, useEffect, useState } from "react";

import type { RetrySchedule } from "../../../shared/ipc.ts";
import { Input } from "../ui";

const LABEL = { sync: "Reenviar sozinho, todo dia, o que estiver com erro às", fiscal: "Refazer sozinho, todo dia, as notas recusadas e bloqueadas às" } as const;
const fail = { ok: false as const, error: "Processo principal sem resposta." };

export function RetryScheduleBar({ open, kind }: { open: boolean; kind: "sync" | "fiscal" }) {
  const [plan, setPlan] = useState<RetrySchedule | null>(null);
  const [time, setTime] = useState("18:00");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void window.starchef.sync.schedule().then((r) => { if (r.ok) { setPlan(r.data); setTime(r.data.time); } });
  }, []);
  useEffect(() => {
    if (!open) return;
    setError(null);
    load();
    return window.starchef.sync.onChange(load);
  }, [open, load]);
  const save = async (patch: Parameters<typeof window.starchef.sync.setSchedule>[0]) => {
    const r = await window.starchef.sync.setSchedule(patch).catch(() => fail);
    if (!r.ok) return setError(r.error);
    setError(null);
    setPlan(r.data);
    setTime(r.data.time);
  };
  if (!plan) return null;
  const on = plan[kind];
  return (
    <div className="flex flex-wrap items-center gap-2 text-[12.5px]" data-retry-schedule={kind} data-on={on ? "1" : "0"}>
      <label className="flex items-center gap-2 font-semibold text-strong">
        <input type="checkbox" aria-label={LABEL[kind]} checked={on} onChange={(e) => void save({ [kind]: e.target.checked })} />
        {LABEL[kind]}
      </label>
      <Input type="time" aria-label="Horário do reenvio automático" className="w-[110px]" value={time} required
        onChange={(e) => { setTime(e.target.value); if (/^\d{2}:\d{2}$/.test(e.target.value)) void save({ time: e.target.value }); }} />
      {plan.lastRunAt && (plan.sync || plan.fiscal) && (
        <span className="text-muted" title={plan.lastResult ?? ""}>
          Último: {new Date(plan.lastRunAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}{plan.lastResult ? ` · ${plan.lastResult}` : ""}
        </span>
      )}
      {error && <span role="alert" className="font-semibold text-danger-text">{error}</span>}
    </div>
  );
}
