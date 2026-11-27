/** F12 — ajuda: leitura de código, teste de código e os atalhos da tela atual, lidos do mesmo catálogo que o roteador usa. */
import { Fragment, type FormEvent, useEffect, useState } from "react";

import { appliesTo, keysLabel, type Screen, SCREEN, SHORTCUTS } from "../lib/pdvShortcuts.ts";
import { Button, cx, Dialog, Input, Kbd } from "../ui";
import { brl } from "../../../shared/money.ts";

const fold = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export function HelpDialog({ open, screen, hasOrder, lastCode, onClose }: { open: boolean; screen: Screen; hasOrder: boolean; lastCode: string | null; onClose: () => void }) {
  const [term, setTerm] = useState("");
  const [code, setCode] = useState("");
  const [result, setResult] = useState("");
  useEffect(() => { if (open) { setTerm(""); setCode(""); setResult(""); } }, [open]);
  const test = async (e: FormEvent) => {
    e.preventDefault();
    const text = code.trim();
    if (!text || text.length > 64 || /\s/.test(text)) return setResult("Isto não seria lido como código: um código não tem espaços e cabe em 64 caracteres.");
    const r = await window.starchef.catalog.find(text).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setResult(!r.ok ? r.error : r.data ? `Lançaria: ${r.data.description} — ${brl(r.data.unitCents)}${r.data.unit === "KG" ? "/kg" : ""}` : "Nenhum produto com este código.");
  };
  const rows = SHORTCUTS.filter((s) => appliesTo(s, screen) && (!term.trim() || fold(`${s.label} ${s.description} ${keysLabel(s.trigger)}`).includes(fold(term.trim()))));
  const groups = [...new Set(rows.map((s) => s.group))];
  return (
    <Dialog open={open} title={`Ajuda · ${SCREEN[screen].label}`} onClose={onClose} width={860} scan="allow">
      <div className="mb-3 rounded-[10px] border border-line bg-sunken px-3.5 py-2.5 text-[12.5px]">
        <p className="mb-1 font-bold text-strong"><i className="pi pi-qrcode mr-1.5" />Leitura de código</p>
        <p><b>Nesta tela:</b> {SCREEN[screen].codes}</p>
        <p className="text-muted">O leitor USB funciona como teclado e termina com Enter ou Tab; esse Enter nunca confirma pagamento. Última leitura: <span className="font-mono">{lastCode ?? "nenhuma nesta sessão"}</span></p>
      </div>
      <form className="mb-1 flex gap-2" onSubmit={(e) => void test(e)}>
        <Input aria-label="Testar um código" placeholder="Testar um código: diz o que faria, sem fazer" value={code} autoComplete="off" onChange={(e) => setCode(e.target.value)} />
        <Button type="submit" variant="secondary" icon="pi pi-play">Interpretar</Button>
      </form>
      {result && <p role="status" data-test-code className="mb-2 text-[12.5px] font-semibold text-brand-text">{result}</p>}
      <Input aria-label="Buscar atalho" className="mt-1 mb-2" placeholder="Buscar por nome ou tecla" value={term} autoComplete="off" onChange={(e) => setTerm(e.target.value)} />
      {groups.length === 0 && <p className="p-4 text-center text-[13px] text-muted">Nenhum atalho com esse nome nesta tela.</p>}
      <div className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-[13px]" data-shortcuts>
        {groups.map((g) => (
          <Fragment key={g}>
            <h3 className="eyebrow col-span-2 mt-2">{g}</h3>
            {rows.filter((s) => s.group === g).map((s) => {
              const off = !!s.requiresOrder && !hasOrder;
              return (
                <Fragment key={s.id + keysLabel(s.trigger)}>
                  <span className={cx(off && "opacity-50")}><Kbd className="!ml-0 whitespace-nowrap">{keysLabel(s.trigger)}</Kbd></span>
                  <span className={cx(off && "opacity-50")}><b className="text-strong">{s.label}</b> <span className="text-muted">— {s.description}{off && " (precisa de item na venda)"}</span></span>
                </Fragment>
              );
            })}
          </Fragment>
        ))}
      </div>
    </Dialog>
  );
}
