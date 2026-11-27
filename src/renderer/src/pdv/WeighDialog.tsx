/** Pesagem automática sobre a tela de venda. A decisão de "pode confirmar" é do processo principal, não da tela. */
import { useCallback, useEffect, useRef, useState } from "react";

import type { Product } from "../../../shared/ipc.ts";
import { brl, formatQty, lineTotal } from "../../../shared/money.ts";
import type { WeighEvent } from "../../../shared/scale.ts";
import { Button, cx, Dialog, Kbd } from "../ui";

const LABEL: Record<WeighEvent["state"], string> = {
  waiting: "Aguardando leitura", unstable: "Peso instável", valid: "Peso válido", invalid: "Peso inválido",
  confirmed: "Peso confirmado", cancelled: "Cancelada", no_response: "Sem resposta",
};

/** Serializa abrir/cancelar sessão: a remontagem do React em desenvolvimento não pode abrir duas. */
let chain: Promise<unknown> = Promise.resolve();

export function WeighDialog({ product, base, onWeight, onManual, onClose }: {
  /** `product` já com o preço das escolhas, para exibir; `base` é o do cadastro, devolvido a quem lança. */
  product: Product | null; base: Product | null; onWeight: (product: Product, grams: number) => void; onManual: (product: Product) => void; onClose: () => void;
}) {
  const [event, setEvent] = useState<WeighEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [device, setDevice] = useState("");
  const session = useRef<string | null>(null);
  const confirming = useRef(false);

  useEffect(() => {
    if (!product) return;
    let alive = true;
    setEvent(null);
    setError(null);
    confirming.current = false;
    void window.starchef.hardware.settings().then((r) => { if (alive) setDevice(r.ok && r.data.scale ? `${r.data.scale.port} · ${r.data.scale.protocol}` : ""); }, () => undefined);
    const off = window.starchef.scale.onWeigh((e) => { if (alive && e.sessionId === session.current) setEvent(e); });
    const opened = (chain = chain.then(async () => {
      if (!alive) return null;
      const r = await window.starchef.scale.start("pdv");
      if (!r.ok) { if (alive) setError(r.error); return null; }
      if (alive) session.current = r.data;
      return r.data;
    }).catch(() => null));
    return () => {
      alive = false;
      off();
      session.current = null;
      chain = opened.then((id) => (typeof id === "string" ? window.starchef.scale.cancel(id) : null)).catch(() => null);
    };
  }, [product]);

  const confirm = useCallback(async () => {
    if (!product || !session.current || confirming.current) return;
    confirming.current = true;
    const r = await window.starchef.scale.confirm(session.current).catch(() => null);
    if (r?.ok) {
      onWeight(base ?? product, r.data);
      return onClose();
    }
    confirming.current = false;
    setError(r ? r.error : "Processo principal sem resposta.");
  }, [product, base, onWeight, onClose]);

  useEffect(() => { if (event?.autoConfirm) void confirm(); }, [event?.autoConfirm, confirm]);

  const request = useCallback(async () => {
    if (!session.current) return;
    setError(null);
    const r = await window.starchef.scale.request(session.current).catch(() => null);
    if (!r?.ok || !r.data) setError("Não foi possível pedir o peso à balança.");
  }, []);
  const manual = useCallback(() => { const p = base ?? product; if (p) onManual(p); }, [base, product, onManual]);

  // Sempre o estado que está na tela: o Enter no instante em que o peso fica válido não se perde.
  const keys = useRef({ canConfirm: false, confirm, request, manual });
  keys.current = { canConfirm: event?.canConfirm ?? false, confirm, request, manual };
  useEffect(() => {
    if (!product) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (e.key === "Enter") { e.preventDefault(); if (keys.current.canConfirm) void keys.current.confirm(); }
      else if (e.key === "F4") { e.preventDefault(); void keys.current.request(); }
      else if (e.key === "F2") { e.preventDefault(); keys.current.manual(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [product]);

  if (!product) return null;
  const net = event?.netGrams ?? null;
  const down = event !== null && event.link.state !== "connected";
  return (
    <Dialog open title={`Pesagem — ${product.description}`} onClose={onClose} width={540}
      footer={<>
        <Button variant="ghost" onClick={manual}>Digitar peso <Kbd>F2</Kbd></Button>
        <Button variant="secondary" onClick={() => void request()} disabled={down}>Nova leitura <Kbd>F4</Kbd></Button>
        <Button variant="success" onClick={() => void confirm()} disabled={!event?.canConfirm}>Confirmar <Kbd>Enter</Kbd></Button>
      </>}>
      <div className="flex justify-between text-[12.5px] text-muted">
        <span>Código {product.code} · KG</span><span className="num">{brl(product.unitCents)}/kg</span>
      </div>
      <div data-weigh={down ? "link" : event?.state ?? "starting"}
        className={cx("mt-3 rounded-xl border px-4 py-4 text-center", event?.canConfirm ? "border-success bg-success-subtle" : "border-line bg-sunken")}>
        <div className="eyebrow">{down ? "Balança desconectada" : event ? LABEL[event.state] : "Inicializando comunicação"}</div>
        <div className="num text-[52px] leading-tight font-extrabold text-strong" data-net>{net === null ? "—" : `${formatQty(net, "KG")} kg`}</div>
        <div className="num text-[22px] font-bold text-brand-text" data-value>{net !== null && net > 0 ? brl(lineTotal(product.unitCents, net)) : brl(0)}</div>
      </div>
      <dl className="mt-3 grid grid-cols-3 gap-2 text-center text-[12.5px]">
        <div><dt className="text-muted">Bruto</dt><dd className="num font-semibold">{event?.grams == null ? "—" : `${formatQty(event.grams, "KG")} kg`}</dd></div>
        <div><dt className="text-muted">Tara</dt><dd className="num font-semibold">{formatQty(event?.tareGrams ?? 0, "KG")} kg</dd></div>
        <div><dt className="text-muted">Estabilidade</dt><dd className="font-semibold">{event?.deviceStable ? "da balança" : event?.canConfirm ? "por repetição" : "—"}</dd></div>
      </dl>
      {device && <p className="mt-2 text-center text-[12px] text-muted" data-scale-device>Balança: {device}</p>}
      <p role="alert" className={cx("mt-3 text-[12.5px] font-semibold", error ? "text-danger-text" : "text-muted")}>{error ?? event?.message ?? ""}</p>
    </Dialog>
  );
}
