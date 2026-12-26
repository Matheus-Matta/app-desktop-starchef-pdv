/** F8 › Atualização: versão em uso, botão "Buscar atualização" com a porcentagem do download, e instalar. */
import { useEffect, useState } from "react";

import type { UpdateState } from "../../../shared/ipc.ts";
import { useUpdateState } from "../UpdateScreen.tsx";
import { Button, Dialog, Tag } from "../ui";

const KIND: Record<NonNullable<UpdateState["kind"]>, string> = {
  "win-setup": "Windows, instalado", "win-zip": "Windows, portátil (zip)", "linux-zip": "Linux, portátil (zip)", "linux-deb": "Linux, instalado (.deb)",
};

function describe(s: UpdateState): { tone: "info" | "success" | "warning" | "danger"; text: string } {
  switch (s.status) {
    case "off": return { tone: "warning", text: s.kind ? "Atualização desligada." : "A atualização só funciona no app instalado (não no modo de desenvolvimento)." };
    case "checking": return { tone: "info", text: "Buscando atualização…" };
    case "current": return { tone: "success", text: s.message || "Você está na versão mais nova." };
    case "downloading": return { tone: "info", text: `Baixando a versão ${s.version}…` };
    case "ready": return { tone: "success", text: s.message ? `Versão ${s.version} pronta. ${s.message}` : `Versão ${s.version} pronta para instalar.` };
    case "installing": return { tone: "info", text: `Instalando a versão ${s.version}…` };
    case "error": return { tone: "danger", text: s.message || "Falha ao buscar atualização." };
    default: return { tone: "info", text: s.message || "Busca sozinha ao abrir o app e a cada 6 horas." };
  }
}

const TONE = { info: "text-muted", success: "text-success-text", warning: "text-warning-text", danger: "text-danger-text" } as const;

export function UpdateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const s = useUpdateState();
  const [error, setError] = useState<string | null>(null);
  // Fechar a janela deixa o PDV na bandeja (e ele abre com o sistema): preferência deste computador.
  const [background, setBackground] = useState<boolean | null>(null);
  // Aceleração de vídeo: desligada deixa o PDV mais leve; a troca vale ao reabrir o app.
  const [gpu, setGpu] = useState<{ on: boolean; changed: boolean } | null>(null);
  useEffect(() => { if (open) void window.starchef.config.get().then((c) => { setBackground(c.background !== false); setGpu((g) => g ?? { on: c.gpu === true, changed: false }); }, () => undefined); }, [open]);
  const toggleGpu = (on: boolean) => {
    setGpu({ on, changed: true });
    void window.starchef.config.set({ gpu: on }).then((c) => setGpu({ on: c.gpu === true, changed: true }), () => { setGpu({ on: !on, changed: false }); setError("Não deu para gravar a preferência neste computador. Tente de novo em instantes."); });
  };
  // Não gravou (arquivo da configuração preso pelo antivírus, por exemplo): a caixa volta ao que vale e diz por quê.
  const toggleBackground = (on: boolean) => {
    setBackground(on);
    void window.starchef.config.set({ background: on }).then((c) => setBackground(c.background !== false), () => { setBackground(!on); setError("Não deu para gravar a preferência neste computador. Tente de novo em instantes."); });
  };
  const run = (call: () => Promise<{ ok: boolean; error?: string }>) => { setError(null); void call().then((r) => { if (!r.ok) setError(r.error ?? "Falha na atualização."); }); };
  const working = s?.status === "checking" || s?.status === "downloading" || s?.status === "installing";
  const d = s ? describe(s) : null;
  const pct = s?.status === "downloading" ? s.progress ?? 0 : s?.status === "ready" || s?.status === "installing" ? 100 : null;
  return (
    <Dialog open={open} title="Atualização" onClose={onClose} width={560} page={{ hint: "Versão do app e busca de atualização." }}
      footer={<>
        {s?.status === "ready" && <Button variant="secondary" onClick={() => run(window.starchef.update.install)}>Instalar agora</Button>}
        {s?.status === "downloading" && <Button variant="secondary" onClick={() => run(window.starchef.update.skip)}>Parar download</Button>}
        <Button variant="primary" icon="pi pi-sync" loading={working} disabled={!s || s.status === "off" || working} onClick={() => run(window.starchef.update.check)}>Buscar atualização</Button>
      </>}>
      {s && d && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-body">
            Versão em uso: <strong className="num text-strong">{s.installed}</strong>
            {s.kind && <Tag spaced>{KIND[s.kind]}</Tag>}
          </div>
          <p role="status" className={`text-[13.5px] font-semibold ${TONE[d.tone]}`}>{d.text}</p>
          {pct !== null && (
            <div>
              <div className="mb-1.5 flex justify-between text-[12.5px] text-muted"><span>{s.status === "downloading" ? "Baixando" : "Concluído"}</span><span className="num font-bold text-strong">{pct}%</span></div>
              <div className="h-2.5 overflow-hidden rounded-full bg-sunken" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                <div className="h-full rounded-full bg-brand transition-[width] duration-300" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )}
          {error && <p role="alert" className="text-[13px] text-danger-text">{error}</p>}
          {background !== null && (
            <label className="flex items-start gap-2 rounded-lg border border-line p-3 text-[13px]">
              <input type="checkbox" className="mt-0.5" checked={background} onChange={(e) => toggleBackground(e.target.checked)} aria-label="Continuar na bandeja" />
              <span><strong className="text-strong">Continuar na bandeja ao fechar a janela</strong><br />
                <span className="text-muted">O PDV segue enviando vendas, notas e comandas ao StarChef e abre junto com o computador. Para fechar de vez: botão direito no ícone da bandeja › Sair do StarChef.</span></span>
            </label>
          )}
          {gpu !== null && (
            <label className="flex items-start gap-2 rounded-lg border border-line p-3 text-[13px]" data-gpu={gpu.on ? "on" : "off"}>
              <input type="checkbox" className="mt-0.5" checked={gpu.on} onChange={(e) => toggleGpu(e.target.checked)} aria-label="Usar a placa de vídeo" />
              <span><strong className="text-strong">Usar a placa de vídeo (aceleração)</strong><br />
                <span className="text-muted">Desligado, o PDV gasta bem menos memória e processador. Ligue só se a tela ficar lenta neste computador.</span>
                {gpu.changed && <><br /><span className="font-semibold text-warning-text">Vale na próxima vez que o app abrir.</span></>}</span>
            </label>
          )}
          <p className="text-[12.5px] text-muted">
            O app busca sozinho ao abrir: havendo versão nova, a tela de atualização mostra a porcentagem e dá para pular.
            Ao clicar em Buscar atualização, ela baixa e instala no fim; o app fecha e abre de novo na versão nova.
            Com venda em andamento, nota sendo enviada ou TEF, a instalação espera.
          </p>
        </div>
      )}
    </Dialog>
  );
}
