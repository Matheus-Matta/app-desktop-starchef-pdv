/** Números sem nota desta loja e a inutilização deles (só gerente). */
import { useCallback, useEffect, useState } from "react";

import type { FiscalVoid, VoidCandidate } from "../../../shared/ipc.ts";
import { Button, Input, Table, Tag } from "../ui";

type Range = { series: number; first: number; last: number; items: VoidCandidate[] };
/** Faixas seguidas da mesma série e do mesmo ano (a SEFAZ inutiliza por ano), no máximo 1000 por pedido. */
function ranges(list: VoidCandidate[]): Range[] {
  const out: Range[] = [];
  for (const c of list) {
    const r = out.at(-1);
    if (r && r.series === c.series && r.items[0]!.year === c.year && r.last + 1 === c.number && r.items.length < 1000) { r.last = c.number; r.items.push(c); }
    else out.push({ series: c.series, first: c.number, last: c.number, items: [c] });
  }
  return out;
}

export function VoidPanel({ open }: { open: boolean }) {
  const [data, setData] = useState<{ candidates: VoidCandidate[]; voids: FiscalVoid[] } | null>(null);
  const [target, setTarget] = useState<Range | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => void window.starchef.fiscal.voids().then((r) => setData(r.ok ? r.data : null), () => setData(null)), []);
  useEffect(() => { if (open) { setTarget(null); setReason(""); setError(null); load(); } }, [open, load]);
  if (!data || (data.candidates.length === 0 && data.voids.length === 0)) return null;
  const run = async () => {
    if (!target || busy) return;
    setBusy(true);
    setError(null);
    const r = await window.starchef.fiscal.voidNumbers({ series: target.series, first: target.first, last: target.last, reason }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    if (r.ok) { setTarget(null); setReason(""); } else setError(r.error);
    load();
  };
  return (
    <section className="mt-4 text-[12.5px]" data-voids>
      <h3 className="eyebrow mb-1">Números sem nota</h3>
      <div className="overflow-auto rounded-lg border border-line"><Table cols={[["Números"], ["Situação"], ["Ações", "text-right"]]}>
        {ranges(data.candidates).map((r) => (
          <tr key={`${r.series}-${r.first}`}>
            <td className="num font-semibold whitespace-nowrap text-strong">{r.series}/{r.first === r.last ? r.first : `${r.first} a ${r.last}`}</td>
            <td className="text-muted">{r.items.map((i) => (i.kind === "gap" ? "pulado" : `venda ${i.saleNumber}: ${i.message}`))[0]}{r.items.length > 1 ? ` (+${r.items.length - 1})` : ""}</td>
            <td className="text-right"><Button size="sm" variant="ghost" onClick={() => { setTarget(r); setError(null); }}>Inutilizar</Button></td>
          </tr>
        ))}
        {data.voids.map((v) => (
          <tr key={`v${v.at}`}><td className="num whitespace-nowrap">{v.series}/{v.first === v.last ? v.first : `${v.first} a ${v.last}`}</td>
            <td><Tag tone={v.status === "done" ? "success" : v.status === "sending" ? "warning" : "danger"}>{v.status === "done" ? "Inutilizado" : v.status === "sending" ? "Sem resposta: repita" : "Recusado"}</Tag> <span className="text-muted">{v.protocol || v.message}</span></td><td /></tr>
        ))}
      </Table></div>
      {target && (
        <div className="mt-2 flex items-end gap-2">
          <label className="flex-1">Motivo para inutilizar {target.series}/{target.first === target.last ? target.first : `${target.first} a ${target.last}`} (15 a 255)<Input aria-label="Motivo da inutilização" maxLength={255} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <Button variant="secondary" onClick={() => setTarget(null)}>Desistir</Button><Button variant="danger" loading={busy} onClick={() => void run()}>Inutilizar na SEFAZ</Button>
        </div>
      )}
      {target && <p className="mt-1 text-warning-text">Não pode ser desfeito. Nota recusada que ainda precisa sair: use Refazer.</p>}
      {error && <p role="alert" className="mt-1 font-semibold text-danger-text">{error}</p>}
    </section>
  );
}
