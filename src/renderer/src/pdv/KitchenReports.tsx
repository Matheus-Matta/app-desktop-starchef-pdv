/** F8 › Cozinha e F8 › Relatório. Impressão de cozinha e relatório deste terminal. */
import { useCallback, useEffect, useState } from "react";

import type { KitchenJob, KitchenSettings, Report } from "../../../shared/ipc.ts";
import { brl, formatQty } from "../../../shared/money.ts";
import type { PayMethod } from "../../../shared/sale.ts";
import { Button, Dialog, Input, Table, Tag } from "../ui";
import { METHOD_LABEL } from "./Dialogs.tsx";

const JOB: Record<KitchenJob["status"], [string, string]> = { pending: ["Na fila", "warning"], printing: ["Imprimindo", "brand"], printed: ["Impresso", "success"], done: ["Impresso", "success"], failed: ["Não saiu", "danger"] };

export function KitchenDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [info, setInfo] = useState<{ settings: KitchenSettings; jobs: KitchenJob[]; printers: { name: string; reachable: boolean }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => void window.starchef.kitchen.info().then((r) => { if (r.ok) setInfo(r.data); else setError(r.error); }), []);
  useEffect(() => {
    if (!open) return;
    setError(null);
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [open, load]);
  const save = async (s: KitchenSettings) => { const r = await window.starchef.kitchen.save(s); if (!r.ok) setError(r.error); load(); };
  return (
    <Dialog open={open} title="Impressão de cozinha" onClose={onClose} width={1000} page={{ hint: "Cupons mandados às impressoras de cozinha." }}>
      {info && (
        <div className="flex flex-col gap-2 text-[13px]">
          <label className="flex items-center gap-2"><input type="checkbox" aria-label="Vendas para a cozinha" checked={info.settings.sales} onChange={(e) => void save({ ...info.settings, sales: e.target.checked })} /> Mandar as vendas deste terminal para a cozinha (imprime mesmo sem internet)</label>
          <label className="flex items-center gap-2"><input type="checkbox" aria-label="Fila do StarChef" checked={info.settings.agent} onChange={(e) => void save({ ...info.settings, agent: e.target.checked })} /> Imprimir aqui também os pedidos de comandas e garçons</label>
          <div className="flex flex-wrap gap-1">
            {info.printers.length === 0 && <span className="text-muted">Nenhuma impressora com setor no cadastro do StarChef.</span>}
            {info.printers.map((p) => <Tag key={p.name} tone={p.reachable ? "success" : "warning"}>{p.name}{p.reachable ? "" : " — fora do alcance deste terminal"}</Tag>)}
          </div>
          <div className="overflow-auto rounded-lg border border-line"><Table cols={[["Cupom"], ["Impressora"], ["Situação"], ["Detalhe"], ["Ações", "text-right"]]}>
            {info.jobs.length === 0 && <tr><td colSpan={5} className="text-center text-muted">Nenhum cupom de cozinha.</td></tr>}
            {info.jobs.map((j) => (
              <tr key={j.id} data-kitchen-job={j.status}>
                <td className="font-semibold text-strong">{j.title}</td><td className="text-muted">{j.printer}</td><td><Tag tone={JOB[j.status][1]}>{JOB[j.status][0]}</Tag></td><td className="text-muted">{j.message}</td>
                <td className="text-right">{(j.status === "done" || j.status === "failed") && <Button size="sm" variant="ghost" onClick={() => void window.starchef.kitchen.reprint(j.id).then((r) => { if (!r.ok) setError(r.error); load(); })}>Reimprimir</Button>}</td>
              </tr>
            ))}
          </Table></div>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}
    </Dialog>
  );
}

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

export function ReportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (open) { setFrom(today()); setTo(today()); } }, [open]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void window.starchef.reports.get({ from, to }).then((r) => { if (!alive) return; setData(r.ok ? r.data : null); setError(r.ok ? null : r.error); });
    return () => { alive = false; };
  }, [open, from, to]);
  return (
    <Dialog open={open} title="Relatório deste terminal" onClose={onClose} width={900} page={{ hint: "Só as vendas feitas neste computador." }}>
      <div className="mb-3 flex gap-2 text-[13px]"><label>De<Input type="date" aria-label="De" value={from} onChange={(e) => setFrom(e.target.value)} /></label><label>Até<Input type="date" aria-label="Até" value={to} onChange={(e) => setTo(e.target.value)} /></label></div>
      {data && (
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 text-[13px]" data-report>
          <dl className="grid grid-cols-[1fr_auto] gap-y-1">
            <dt>Vendas</dt><dd className="num text-right">{data.sales}</dd><dt className="font-bold">Total vendido</dt><dd className="num text-right font-bold">{brl(data.totalCents)}</dd>
            <dt>Ticket médio</dt><dd className="num text-right">{brl(data.averageCents)}</dd><dt>Descontos</dt><dd className="num text-right">{brl(data.discountCents)}</dd><dt>Acréscimos</dt><dd className="num text-right">{brl(data.surchargeCents)}</dd>
            <dt>Canceladas ({data.cancelled})</dt><dd className="num text-right">{brl(data.cancelledCents)}</dd>
          </dl>
          <dl className="grid grid-cols-[1fr_auto] content-start gap-y-1">
            {data.methods.map((m) => [<dt key={m.method}>{METHOD_LABEL[m.method as PayMethod] ?? m.method} ({m.count})</dt>, <dd key={`${m.method}v`} className="num text-right">{brl(m.totalCents)}</dd>])}
          </dl>
          {data.products.length > 0 && <div className="col-span-2 overflow-hidden rounded-lg border border-line"><Table cols={[["Produto"], ["Qtd", "text-right"], ["Total", "text-right"]]}>
            {data.products.map((p) => <tr key={p.code + p.description + p.unit}><td className="font-semibold text-strong">{p.description}</td><td className="num text-right text-muted">{formatQty(p.qtyMilli, p.unit)} {p.unit}</td><td className="num text-right whitespace-nowrap">{brl(p.totalCents)}</td></tr>)}
          </Table></div>}
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[12.5px] font-semibold text-danger-text">{error}</p>}
    </Dialog>
  );
}
