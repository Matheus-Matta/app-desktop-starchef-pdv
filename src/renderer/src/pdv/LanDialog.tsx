/**
 * F8 › Rede da loja: os outros caixas desta loja que este PC conhece e se estão conectados agora pela rede local. Só
 * informa (a mesma leitura da F9, `lan.status`), atualizando a cada 3 s. Sem internet, a comanda só é cobrada com a
 * maioria dos caixas se enxergando (`lan/closing.ts`): a tela diz se dá.
 */
import { useEffect, useState } from "react";

import type { LanStatus } from "../../../shared/ipc.ts";
import { Dialog, Tag } from "../ui";

const time = (iso: string) => {
  const d = new Date(iso), today = d.toDateString() === new Date().toDateString();
  return today ? d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
};
const STALE_DAYS = 7;

export function LanDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [lan, setLan] = useState<LanStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const read = () => void window.starchef.lan.status().then((r) => { setLan(r.ok ? r.data : null); setError(r.ok ? null : r.error); }, () => setError("Processo principal sem resposta."));
    read();
    const t = setInterval(read, 3_000);
    return () => clearInterval(t);
  }, [open]);

  const peers = lan?.peers ?? [];
  const connected = peers.filter((p) => p.connected).length;
  // a maioria conta este caixa: com 2 caixas, os 2; com 3, 2 de 3
  const members = peers.length + 1, need = Math.floor(members / 2) + 1, enough = connected + 1 >= need;
  return (
    <Dialog open={open} title="Rede da loja" onClose={onClose} width={620} page={{ hint: "Os outros caixas desta loja na rede local e se estão conectados a este." }}>
      <div className="flex flex-col gap-4" data-lan-page>
        {error && <p role="alert" className="text-[13px] text-danger-text">{error}</p>}
        {lan && (
          <>
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2.5 text-[13.5px]">
              <strong className="text-strong">Este caixa</strong>
              {lan.on ? <Tag tone="success">rede ligada</Tag> : <Tag tone="warning">rede desligada</Tag>}
              {lan.on && lan.address && <span className="num text-muted">{lan.address}{lan.port ? `:${lan.port}` : ""}</span>}
              {lan.reason && <span className="w-full text-[12.5px] text-muted">{lan.reason}</span>}
            </div>

            {peers.length === 0 ? (
              <p className="text-[13px] text-muted" data-lan-empty>
                Nenhum outro caixa desta loja cadastrado ainda. Cada caixa aparece aqui depois que alguém entra nele com internet
                (ele manda a chave da rede ao StarChef) e esta lista é atualizada (a cada 15 minutos, ou em Sincronizar terminal).
              </p>
            ) : (
              <>
                <p role="status" className={`text-[13.5px] font-semibold ${connected === peers.length ? "text-success-text" : connected ? "text-warning-text" : "text-danger-text"}`} data-lan-summary>
                  {connected === peers.length ? `Todos os ${peers.length} outros caixas estão conectados.` : `${connected} de ${peers.length} outros caixas conectados.`}
                  <span className="block text-[12.5px] font-normal text-muted">
                    Sem internet, a comanda {enough ? "pode" : "não pode"} ser cobrada agora: é preciso {need} de {members} caixas se enxergando (contando este).
                  </span>
                </p>
                <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
                  {peers.map((p) => {
                    const idleDays = p.reportedAt ? Math.floor((Date.now() - Date.parse(p.reportedAt)) / 86_400_000) : 0;
                    return (
                      <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-[13px]" data-lan-peer={p.connected ? "on" : "off"}>
                        <i className={`pi ${p.connected ? "pi-check-circle text-success-text" : "pi-times-circle text-muted"}`} aria-hidden />
                        <strong className="text-strong">{p.name}</strong>
                        <Tag tone={p.connected ? "success" : "neutral"}>{p.connected ? "conectado" : "sem conexão"}</Tag>
                        <span className="num ms-auto text-[12.5px] text-muted">{p.address ?? "endereço desconhecido"}</span>
                        <span className="w-full text-[12px] text-muted">
                          {p.connected ? "Trocando lançamentos de comanda com este caixa." : p.lastSeen ? `Último contato: ${time(p.lastSeen)}.` : "Nunca se falaram pela rede."}
                          {!p.connected && idleDays > STALE_DAYS && ` Não fala com o StarChef há ${idleDays} dias: se o PC saiu de uso, revogue-o em Terminais do PDV no StarChef.`}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}

            <p className="text-[12.5px] text-muted">
              Se um caixa não conecta: os dois precisam estar na mesma rede (rede do Windows como Privada), com o firewall liberando
              o StarChef Desktop (porta 47815) e ativos na loja no StarChef. Venda de balcão não depende da rede.
            </p>
          </>
        )}
      </div>
    </Dialog>
  );
}
