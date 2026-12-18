/**
 * Tela de atualização: cobre o sistema inteiro (login ou PDV) com a cor de fundo do tema enquanto a versão nova baixa
 * na abertura do app ou instala. O operador só pode pular (antes de instalar).
 */
import { useEffect, useRef, useState } from "react";

import type { UpdateState } from "../../shared/ipc.ts";
import { Button } from "./ui";

export function useUpdateState(): UpdateState | null {
  const [s, setS] = useState<UpdateState | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => void window.starchef.update.state().then((u) => { if (alive) setS(u); }, () => undefined);
    load();
    const off = window.starchef.update.onChange(load);
    return () => { alive = false; off(); };
  }, []);
  return s;
}

export function UpdateScreen() {
  const s = useUpdateState();
  const box = useRef<HTMLDivElement>(null);
  const [skipping, setSkipping] = useState(false);
  const on = !!s?.blocking;
  const installing = s?.status === "installing" || s?.status === "ready";

  useEffect(() => {
    if (!on) { setSkipping(false); return; }
    // Nada do sistema por baixo recebe tecla; só o botão desta tela.
    const onKey = (e: KeyboardEvent) => {
      if (box.current?.contains(e.target as Node) && ["Tab", "Enter", " "].includes(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    const t = setTimeout(() => box.current?.querySelector<HTMLButtonElement>("button")?.focus());
    return () => { clearTimeout(t); window.removeEventListener("keydown", onKey, true); };
  }, [on]);

  if (!s || !on) return null;
  const pct = s.progress ?? 0;
  const title = installing ? `Instalando a versão ${s.version ?? ""}` : `Atualizando para a versão ${s.version ?? ""}`;
  return (
    <div ref={box} data-dialog data-lock role="dialog" aria-modal="true" aria-label="Atualização do StarChef Desktop"
      className="fixed inset-0 z-[100] grid place-items-center bg-ground p-6 animate-fade-up">
      <div className="flex w-full max-w-[460px] flex-col items-center gap-5 text-center">
        <span className="grid size-16 place-items-center rounded-2xl border border-brand-border bg-brand-subtle text-[28px] text-brand-text">
          <i className={installing ? "pi pi-spin pi-cog" : "pi pi-cloud-download"} />
        </span>
        <div>
          <h1 className="text-[20px] font-bold text-strong">{title}</h1>
          <p className="mt-1 text-[13.5px] text-muted">
            {installing ? "O StarChef Desktop vai fechar e abrir de novo sozinho em cerca de 1 minuto. Enquanto isso, não abra o PDV nem desligue o computador." : "Baixando a atualização do StarChef Desktop. Não desligue o computador."}
          </p>
        </div>
        <div className="w-full">
          <div className="num mb-2 text-[34px] font-bold text-strong" aria-live="polite">{installing ? 100 : pct}%</div>
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-sunken" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={installing ? 100 : pct}>
            <div className="h-full rounded-full bg-brand transition-[width] duration-300" style={{ width: `${installing ? 100 : pct}%` }} />
          </div>
        </div>
        {!installing && (
          <Button variant="secondary" loading={skipping} onClick={() => { setSkipping(true); void window.starchef.update.skip(); }}>Pular atualização</Button>
        )}
        <small className="text-[12px] text-subtle">Versão em uso: {s.installed}</small>
      </div>
    </div>
  );
}
