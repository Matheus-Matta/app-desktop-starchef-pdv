/**
 * Enter na venda — pagamento, no desenho do STARRP: à esquerda a conferência (itens, cliente, totais e pagamentos); à direita a forma,
 * o valor e o teclado. O valor entra com dígitos pela direita (centavos); enquanto ninguém digita, acompanha o que falta.
 * Os pagamentos moram na venda: voltar (Esc) não perde o que foi lançado. Troco em dinheiro; em cartão, PIX e voucher só se a
 * loja deixar (StarChef › Restaurante), e nunca na cobrança integrada (TEF).
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import type { CouponSuggestion, TefInfo, TefPayment } from "../../../shared/ipc.ts";
import { brl, type Cents, formatQty, splitPart } from "../../../shared/money.ts";
import * as S from "../../../shared/sale.ts";
import { Button, cx, Input, Kbd, Page } from "../ui";
import { keyOf, resolve } from "../lib/pdvShortcuts.ts";
import { isTextField } from "../lib/shortcuts.ts";
import { METHOD_LABEL } from "./Dialogs.tsx";

const METHODS: { id: S.PayMethod; key: string; icon: string }[] = [
  { id: "cash", key: "1", icon: "pi pi-money-bill" }, { id: "pix", key: "2", icon: "pi pi-qrcode" }, { id: "credit", key: "3", icon: "pi pi-credit-card" },
  { id: "debit", key: "4", icon: "pi pi-credit-card" }, { id: "voucher", key: "5", icon: "pi pi-ticket" },
];
const ICON = Object.fromEntries(METHODS.map((m) => [m.id, m.icon])) as Record<S.PayMethod, string>;
const KIND = { delivery: "Entrega", takeaway: "Retirada", counter: "Cliente" } as const;
const plain = (cents: Cents) => (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2 });

type Props = {
  sale: S.Sale; operator: string;
  onAdd: (m: S.PayMethod, cents: Cents, reference: string, tefId?: string, nonCashChange?: boolean) => string | null; onRemove: (id: string) => void;
  onFee: (on: boolean) => void; onFinish: () => void; onClose: () => void;
  /** Esc: desfaz a última ação do pagamento; false = nada a desfazer, aí volta. */
  onUndo: () => boolean;
  /** silent: conferência de novo depois que a venda mudou (não entra no desfazer). */
  onCoupon: (c: Omit<S.Coupon, "key"> | null, silent?: boolean) => void; onCustomer: () => void; onDocument: () => void; onDiscount: () => void;
};

export default function Checkout({ sale, operator, onAdd, onRemove, onFee, onFinish, onClose, onUndo, onCoupon, onCustomer, onDocument, onDiscount }: Props) {
  const t = S.totals(sale);
  const items = sale.items.filter((i) => !i.cancelled);
  const [method, setMethod] = useState<S.PayMethod>("cash");
  const [people, setPeople] = useState(1); // quantas pessoas ainda vão pagar
  const [cents, setCents] = useState<Cents>(t.remaining);
  const [typed, setTyped] = useState(false);
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [tef, setTef] = useState<TefInfo | null>(null);
  const [pinpad, setPinpad] = useState<string | null>(null); // não nulo = falando com o TEF
  // Só as formas que o StarChef deste restaurante tem (cadastro guardado: vale sem rede). Até ler, todas.
  const [payable, setPayable] = useState<S.PayMethod[] | null>(null);
  const [nonCash, setNonCash] = useState(false); // "Permitir troco em cartão, PIX e voucher" da loja
  // Nenhuma reconhecida (cadastro estranho lá): todas, para não parar o caixa; o envio confere.
  const shown = useMemo(() => { const f = payable ? METHODS.filter((m) => payable.includes(m.id)) : METHODS; return f.length ? f : METHODS; }, [payable]);
  useEffect(() => { if (!shown.some((m) => m.id === method)) setMethod(shown[0]!.id); }, [shown, method]);
  const amount = useRef<HTMLInputElement>(null);
  const finishing = useRef(false);

  useEffect(() => {
    void window.starchef.tef.info().then((r) => setTef(r.ok ? r.data : null), () => setTef(null));
    void window.starchef.hardware.reference().then((r) => { if (r.ok && r.data.payable) setPayable(r.data.payable); if (r.ok) setNonCash(r.data.nonCashChange === true); }, () => undefined);
    return window.starchef.tef.onMessage((m) => setPinpad((now) => (now === null ? now : m)));
  }, []);
  const part = splitPart(t.remaining, people);
  useEffect(() => { if (!typed) setCents(part); }, [part, typed]);

  const integrated = tef?.methods.includes(method) ?? false;
  const done = t.remaining === 0 && sale.payments.length > 0;
  const cash = method === "cash";
  const change = cash || (nonCash && !integrated) ? Math.max(cents - t.remaining, 0) : 0;
  const choose = (m: S.PayMethod) => { setMethod(m); setError(null); setTyped(false); setReference(""); amount.current?.focus(); };
  const typeCents = (n: Cents) => { setTyped(true); setError(null); setCents(Math.min(n, 999_999_999)); };

  const added = (err: string | null) => {
    setError(err);
    if (err) { finishing.current = false; return; }
    setReference(""); setTyped(false); setPeople((n) => Math.max(1, n - 1));
    amount.current?.focus();
  };
  const add = (value = cents) => {
    if (pinpad !== null || done) return;
    // Desconto ou cupom que zerou a conta: não há o que receber, e venda sem pagamento não conclui.
    if (t.total <= 0 && sale.payments.length === 0) { finishing.current = false; return setError("O desconto (ou o cupom) zerou o total: não há pagamento a lançar. Reduza o desconto para a venda ter algum valor."); }
    if (value <= 0) { finishing.current = false; return setError("Informe o valor."); }
    if (integrated && value > t.remaining) { finishing.current = false; return setError(`Na cobrança integrada (maquininha) não há troco: no máximo ${brl(t.remaining)}.`); }
    if (integrated) return void charge(value);
    added(onAdd(method, value, reference, undefined, nonCash));
  };
  const charge = async (value: Cents) => {
    setError(null);
    setPinpad("Aguardando o TEF…");
    const r: { ok: true; data: TefPayment } | { ok: false; error: string } = await window.starchef.tef.charge({ sale, method, amountCents: value }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setPinpad(null);
    const refused = r.ok ? onAdd(method, value, r.data.reference, r.data.tefId) : r.error;
    if (r.ok && refused) void window.starchef.tef.undo(r.data.tefId).catch(() => undefined); // cobrado e fora da venda: desfaz
    added(refused);
  };
  const remove = async (id: string, tefId?: string) => {
    if (pinpad !== null) return;
    if (tefId) {
      setPinpad("Desfazendo a cobrança…");
      const r = await window.starchef.tef.undo(tefId).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
      setPinpad(null);
      if (!r.ok) return setError(r.error);
    }
    onRemove(id);
  };
  /** Concluir: com valor no visor e saldo aberto, lança antes. Faltando ainda, avisa. */
  const finish = () => {
    if (pinpad !== null) return;
    if (done) return onFinish();
    finishing.current = true;
    add();
  };
  useEffect(() => {
    if (!finishing.current || pinpad !== null) return;
    finishing.current = false;
    if (done) onFinish();
    else if (t.remaining > 0 && sale.payments.length > 0) setError(`Ainda falta ${brl(t.remaining)}.`);
  }, [sale.payments.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const confirm = () => { if (pinpad !== null) return; if (done) onFinish(); else add(); };
  // ↑ ↓ e Alt+1..5 escolhem a forma sem sair do valor; fora de campo, os números digitam o valor.
  const key = { method, done, cents, typed, pinpad, choose, confirm, typeCents, shown };
  const keys = useRef(key);
  keys.current = key;
  /** Atalhos dos botões da tela (cupom, taxa, valores rápidos): preenchido abaixo, quando os valores existem. */
  const more = useRef<{ quick: Cents[]; add: (v: Cents) => void; locked: boolean; fee: (() => void) | null }>({ quick: [], add: () => {}, locked: true, fee: null });
  useEffect(() => {
    let last = -400; // Enter segurado ou repetido não cobra duas vezes
    const onKey = (e: KeyboardEvent) => {
      const m = e.altKey ? keys.current.shown.find((x) => x.key === e.key) : undefined;
      const k = keys.current, el = document.activeElement, own = el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && el.type === "number"), text = isTextField(el);
      if (e.defaultPrevented || k.pinpad !== null || document.querySelector("[data-dialog]:not([data-page])")) return;
      if (m) { e.preventDefault(); if (!k.done) k.choose(m.id); return; }
      const x = more.current;
      // Ctrl + 1..4: os botões de valor (1 = valor exato).
      if (e.ctrlKey && !e.altKey && !e.shiftKey && /^[1-4]$/.test(e.key)) {
        e.preventDefault();
        const v = x.quick[Number(e.key) - 1];
        if (v && !k.done && !e.repeat) x.add(v);
        return;
      }
      const id = resolve(e, "payment")?.id;
      if (id === "coupon" || id === "service-fee") {
        e.preventDefault();
        if (x.locked) return; // com recebimento lançado, cupom e taxa ficam travados (como os botões)
        if (id === "coupon") document.querySelector<HTMLInputElement>('[aria-label="Código do cupom"]')?.focus();
        else x.fee?.();
        return;
      }
      if ((id === "next-payment-method" || id === "previous-payment-method") && !own) {
        e.preventDefault();
        const i = k.shown.findIndex((x) => x.id === k.method) + (id === "next-payment-method" ? 1 : -1);
        if (!k.done && k.shown[i]) k.choose(k.shown[i].id);
      } else if (id === "confirm" && !text) {
        e.preventDefault();
        const now = performance.now();
        if (!e.repeat && now - last > 400) { last = now; k.confirm(); }
      } else if (!text && !k.done && !e.ctrlKey && !e.altKey) {
        if (/^\d$/.test(e.key)) k.typeCents(k.typed ? k.cents * 10 + Number(e.key) : Number(e.key));
        else if (e.key === "Backspace") k.typeCents(Math.floor(k.cents / 10));
        else if (e.key === "Delete") k.typeCents(0);
        else return;
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /** Valor exato + notas comuns acima do saldo, para o troco sair em um toque. */
  const quick = useMemo(() => {
    const out = new Set<Cents>([t.remaining]);
    for (const note of [500, 1000, 2000, 5000, 10_000, 20_000]) { const v = Math.ceil(t.remaining / note) * note; if (v > t.remaining) out.add(v); }
    return [...out].sort((a, b) => a - b).slice(0, 4);
  }, [t.remaining]);
  more.current = { quick, add, locked: pinpad !== null || sale.payments.length > 0, fee: sale.fee ? () => onFee(!sale.fee!.on) : null };

  const tone = t.change > 0 ? "bg-brand-subtle border-brand-border [&_strong]:text-brand-text" : t.remaining > 0 ? "bg-warning-subtle border-transparent [&_strong]:text-warning-text" : "bg-success-subtle border-transparent [&_strong]:text-success-text";
  const service = sale.service;
  return (
    <Page onClose={() => { if (pinpad === null && !onUndo()) onClose(); }} label="Pagamento" locked={pinpad !== null} className="flex min-h-0 min-w-0 flex-1">
      <section aria-label="Conferência da venda" className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4">
        <header className="flex items-start gap-2.5">
          <button type="button" tabIndex={-1} aria-label="Voltar para a venda (Esc)" title="Voltar para a venda (Esc)" onClick={onClose} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-arrow-left" /></button>
          <div><h2 className="panel-title">Pagamento</h2><p className="text-[13px] text-muted">Confira tudo antes de receber. Esc desfaz o último lançamento; sem nada a desfazer, volta para a venda.</p></div>
        </header>
        <div className="grid shrink-0 grid-cols-[repeat(auto-fill,minmax(min(230px,100%),1fr))] gap-2">
          <Who icon={service?.kind === "delivery" ? "pi pi-truck" : "pi pi-user"} label={service ? KIND[service.kind] : "Cliente"} kbd={keyOf("go-customers")} onClick={onCustomer}>{service ? [service.customerName, service.addressText].filter(Boolean).join(" · ") : "Consumidor (sem cliente)"}</Who>
          <Who icon="pi pi-id-card" label="CPF/CNPJ na nota" kbd={keyOf("document")} onClick={onDocument}>{sale.document ?? "Não informado"}</Who>
          <div className="flex min-h-14 items-center gap-2.5 rounded-[10px] border border-line-subtle bg-card px-3 py-2.5">
            <i className="pi pi-desktop text-[16px] text-brand" />
            <span className="flex min-w-0 flex-col gap-0.5"><small className="eyebrow">Operador</small><strong className="truncate text-[13.5px] text-strong">{operator}</strong></span>
          </div>
        </div>

        <Box title="Itens" aside={`${items.length} ${items.length === 1 ? "linha" : "linhas"}`}>
          <ul>
            {items.map((i) => (
              <li key={i.id} className="flex items-baseline gap-2.5 border-t border-line-subtle py-[7px] text-[13.5px] first:border-t-0">
                <span className="num min-w-[46px] font-bold text-strong">{formatQty(i.qtyMilli, i.unit)}{i.unit === "UN" ? "×" : " kg"}</span>
                <span className="min-w-0 flex-1 text-strong">{i.description}<small className="num block text-[12px] text-muted">{brl(i.unitCents)}{i.discountCents > 0 && ` · desconto ${brl(i.discountCents)}`}{i.surchargeCents > 0 && ` · acréscimo ${brl(i.surchargeCents)}`}</small></span>
                <strong className="num whitespace-nowrap text-strong">{brl(S.netOf(i))}</strong>
              </li>
            ))}
          </ul>
        </Box>

        <div className="flex shrink-0 flex-col gap-2.5 rounded-[10px] border border-line-subtle bg-card px-3.5 py-2.5">
          <dl className="flex flex-col gap-1 text-[13.5px]">
            <Bill label="Subtotal dos itens" value={brl(t.subtotal)} />
            {t.discounts > 0 && <Bill label="Desconto" value={`− ${brl(t.discounts)}`} negative />}
            {t.coupon > 0 && <Bill label={`Cupom ${sale.coupon?.code ?? ""}`} value={`− ${brl(t.coupon)}`} negative />}
            {t.surcharges - t.fee > 0 && <Bill label="Acréscimo" value={`+ ${brl(t.surcharges - t.fee)}`} />}
            {sale.fee && (
              <div className="flex justify-between">
                <dt><label className="flex items-center gap-2 text-muted"><input type="checkbox" aria-label="Taxa de serviço" checked={sale.fee.on} disabled={pinpad !== null || sale.payments.length > 0} onChange={(e) => onFee(e.target.checked)} /> Taxa de serviço {(sale.fee.bp / 100).toLocaleString("pt-BR")}%{!t.fee && " (retirada)"} <Kbd>{keyOf("service-fee")}</Kbd></label></dt>
                <dd className="num font-semibold text-strong">{t.fee ? `+ ${brl(t.fee)}` : brl(0)}</dd>
              </div>
            )}
            <div className="mt-1 flex items-baseline justify-between border-t border-line-subtle pt-2">
              <dt className="text-[15px] font-bold text-strong">Total a pagar</dt><dd className="num text-[1.6rem] leading-none font-extrabold text-brand">{brl(t.total)}</dd>
            </div>
          </dl>
          <div><Button variant="secondary" size="sm" icon="pi pi-percentage" disabled={pinpad !== null || sale.payments.length > 0} onClick={onDiscount}>Desconto no item <Kbd>{keyOf("discount", "payment")}</Kbd></Button></div>
        </div>

        <CouponBox sale={sale} locked={pinpad !== null || sale.payments.length > 0} onCoupon={onCoupon} />

        <Box title="Pagamentos desta venda" aside={sale.payments.length ? "Vão juntos ao concluir" : ""}>
          {sale.payments.length === 0 ? <p className="my-1 text-[13px] text-muted">Nenhum pagamento lançado. Escolha a forma ao lado e adicione.</p> : (
            <ul>
              {sale.payments.map((p) => (
                <li key={p.id} className="flex items-center gap-2.5 border-t border-line-subtle py-1.5 first:border-t-0 animate-fade-up">
                  <i className={cx(ICON[p.method], "text-brand")} />
                  <span className="flex-1 text-[13.5px] font-semibold text-strong">{METHOD_LABEL[p.method]}{p.reference && <small className="font-medium text-muted"> · NSU {p.reference}</small>}</span>
                  <strong className="num text-strong">{brl(p.amountCents)}</strong>
                  <button type="button" aria-label="Remover pagamento" title="Remover pagamento" disabled={pinpad !== null} onClick={() => void remove(p.id, p.tefId)} className="grid size-7 place-items-center rounded-md text-danger-text hover:bg-danger-subtle"><i className="pi pi-times" /></button>
                </li>
              ))}
            </ul>
          )}
        </Box>
      </section>

      <aside aria-label="Recebimento" className="flex min-h-0 w-[360px] shrink-0 flex-col gap-2.5 overflow-y-auto border-l border-line bg-card px-4 pt-3 pb-3.5 short:gap-1.5 short:pt-2 xl:w-[400px]">
        <div className="grid grid-cols-2 gap-1.5 short:grid-cols-3">
          <Tile label="Total" value={brl(t.total)} />
          <Tile label="Recebido" value={brl(t.paid)} />
          <div className={cx("col-span-2 flex flex-col gap-[3px] rounded-[10px] border px-3 py-2 short:col-span-1 short:px-2 short:py-1", tone)}>
            <span className="eyebrow">{t.change > 0 ? "Troco a entregar" : t.remaining > 0 ? "Falta receber" : "Pago"}</span>
            <strong className="num text-[1.7rem] leading-tight font-extrabold short:text-[1.05rem]">{brl(t.change > 0 ? t.change : t.remaining)}</strong>
          </div>
        </div>

        {/* A tecla de cada forma (Alt + número) vai no próprio texto da opção. */}
        <div className="grid grid-cols-[1fr_auto] gap-2">
          <label className="flex flex-col gap-1">
            <span className="label flex items-baseline justify-between gap-2">Forma de pagamento<small className="text-[11px] font-normal text-muted">Alt + número</small></span>
            <select aria-label="Forma de pagamento" value={method} disabled={done || pinpad !== null} className="input" onChange={(e) => choose(e.target.value as S.PayMethod)}>
              {shown.map((m) => <option key={m.id} value={m.id}>{`${METHOD_LABEL[m.id]}   (Alt + ${m.key})`}</option>)}
            </select>
          </label>
          <label className="flex w-[92px] flex-col gap-1">
            <span className="label">Dividir por</span>
            <Input type="number" min={1} max={50} aria-label="Dividir por" className="num" value={people} disabled={done || pinpad !== null} onChange={(e) => { setTyped(false); setPeople(Math.min(50, Math.max(1, Math.floor(Number(e.target.value) || 1)))); }} />
          </label>
        </div>
        {!cash && !integrated && !done && (
          <label className="flex flex-col gap-1">
            <span className="label">NSU / referência</span>
            <Input value={reference} aria-label="Referência" placeholder="Opcional — confira a aprovação na maquininha" maxLength={60} autoComplete="off" onChange={(e) => setReference(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
          </label>
        )}

        <label className="flex flex-col gap-1">
          <span className="label">{cash ? "Valor recebido" : "Valor do pagamento"}</span>
          <div className="flex h-14 items-center gap-2 rounded-[10px] border border-line-strong bg-sunken px-3 focus-within:border-brand focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--ring)_18%,transparent)] short:h-11">
            <span className="font-bold text-muted">R$</span>
            <input ref={amount} autoFocus inputMode="numeric" autoComplete="off" aria-label="Valor" aria-invalid={!!error || undefined} readOnly={done || pinpad !== null} value={plain(done ? 0 : cents)}
              onChange={(e) => typeCents(Number(e.target.value.replace(/\D/g, "").slice(-9) || "0"))}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (!e.repeat) confirm(); } }}
              className="num min-w-0 flex-1 bg-transparent text-right text-[1.8rem] font-black text-strong outline-0 short:text-[1.4rem]" />
          </div>
        </label>
        {change > 0 && !done && <div className="flex items-center justify-between rounded-[10px] bg-success-subtle px-3 py-2 font-extrabold text-success-text short:py-1"><span>Troco</span><strong className="num text-[1.25rem]">{brl(change)}</strong></div>}
        {cash && !done && t.remaining > 0 && (
          <div className="grid grid-cols-4 gap-1.5">
            {quick.map((v, i) => <button key={v} type="button" tabIndex={-1} title={`Ctrl + ${i + 1}`} onClick={() => add(v)} className="num relative h-[34px] rounded-lg border border-line bg-card text-[13px] font-bold text-strong hover:border-brand-border hover:bg-hover">{brl(v)}<span className="absolute top-0.5 right-1 text-[9.5px] font-semibold text-muted">{i + 1}</span></button>)}
          </div>
        )}
        <div className="grid grid-cols-3 gap-1.5">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"].map((key) => (
            <button key={key} type="button" tabIndex={-1} disabled={done || pinpad !== null} aria-label={key === "back" ? "Apagar" : key === "clear" ? "Limpar" : key}
              onClick={() => typeCents(key === "clear" ? 0 : key === "back" ? Math.floor(cents / 10) : typed ? cents * 10 + Number(key) : Number(key))}
              className="h-11 rounded-lg border border-line bg-card text-[18px] font-extrabold text-strong hover:enabled:border-brand-border hover:enabled:bg-hover disabled:opacity-45 short:h-8 short:text-[15px]">
              {key === "back" ? <i className="pi pi-delete-left" /> : key === "clear" ? "C" : key}
            </button>
          ))}
        </div>
        {error && <p role="alert" className="flex items-center gap-1.5 text-[13px] font-semibold text-danger-text"><i className="pi pi-exclamation-circle" /> {error}</p>}
        <div className="mt-auto flex flex-col gap-2.5 short:gap-1.5">
          <Button variant="secondary" icon="pi pi-plus" className="short:h-9" disabled={done || cents <= 0 || pinpad !== null} onClick={() => add()}>{integrated ? "Cobrar" : change > 0 ? "Receber e registrar troco" : "Adicionar pagamento"} {!done && <Kbd>{keyOf("confirm")}</Kbd>}</Button>
          <Button size="lg" icon="pi pi-check-circle" disabled={pinpad !== null || (!done && cents <= 0)} onClick={finish} className="h-[3.2rem] short:h-11">Concluir venda {done && <Kbd className="border-white/40 text-inherit">{keyOf("confirm")}</Kbd>}</Button>
        </div>
      </aside>

      {pinpad !== null && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-3">
          <p role="alert" className="flex items-center gap-4 rounded-2xl border border-line bg-card px-5 py-4 text-[14px] font-semibold text-strong shadow-panel"><i className="pi pi-spin pi-spinner text-brand" />{pinpad}<Button size="sm" variant="secondary" onClick={() => void window.starchef.tef.abort()}>Desistir</Button></p>
        </div>
      )}
    </Page>
  );
}

/**
 * Cupom, como no PDV do StarChef: código com Aplicar/Trocar e Retirar, e os vigentes mais usados em botões (enquanto
 * digita, viram a busca). Conferido no StarChef (só online). A venda mudou depois (item, desconto, CPF): confere de novo.
 */
function CouponBox({ sale, locked, onCoupon }: { sale: S.Sale; locked: boolean; onCoupon: Props["onCoupon"] }) {
  const applied = sale.coupon?.code ?? "";
  const [text, setText] = useState(applied);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [list, setList] = useState<CouponSuggestion[]>([]);
  const latest = useRef(sale);
  latest.current = sale;
  useEffect(() => setText(applied), [applied]);

  // sugestões: espera parar de digitar; resposta velha não troca a lista
  useEffect(() => {
    let alive = true;
    const q = text.trim() === applied ? "" : text.trim();
    const t = setTimeout(() => void window.starchef.coupons.suggest(q).then((r) => { if (alive && r.ok) setList(r.data); }, () => undefined), q ? 250 : 0);
    return () => { alive = false; clearTimeout(t); };
  }, [text, applied]);

  const check = async (code: string, silent = false) => {
    if (!code.trim() || busy) return;
    setBusy(true); setError(null);
    const r = await window.starchef.coupons.check(code, latest.current).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setBusy(false);
    if (r.ok) { onCoupon({ code: r.data.code, cents: r.data.cents, name: r.data.name }, silent); return; }
    setError(silent ? `O cupom saiu: ${r.error}` : r.error);
    if (silent) onCoupon(null, true);
  };
  const key = S.couponKey(sale);
  useEffect(() => { if (sale.coupon && sale.coupon.key !== key) void check(sale.coupon.code, true); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const off = locked || busy;
  return (
    <div className="flex shrink-0 flex-col gap-2 rounded-[10px] border border-line-subtle bg-card px-3.5 py-2.5" aria-label="Cupom de desconto" role="group">
      <div className="flex items-baseline justify-between"><span className="eyebrow">Cupom de desconto <Kbd>{keyOf("coupon")}</Kbd></span>{sale.coupon && <small className="num text-[12px] font-semibold text-success-text">{sale.coupon.code}{sale.coupon.name && ` · ${sale.coupon.name}`} · − {brl(sale.coupon.cents)}</small>}</div>
      <div className="flex items-start gap-1.5">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-line-strong bg-sunken px-2.5 focus-within:border-brand">
          <i className="pi pi-ticket text-[13px] text-muted" />
          <input aria-label="Código do cupom" placeholder="Código do cupom" value={text} disabled={off} maxLength={60} autoComplete="off" aria-invalid={!!error || undefined}
            onChange={(e) => { setText(e.target.value.toUpperCase()); setError(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void check(text); } }}
            className="h-9 min-w-0 flex-1 bg-transparent text-[13.5px] font-semibold text-strong uppercase outline-0" />
        </label>
        {busy ? <span className="grid h-9 w-9 place-items-center"><i className="pi pi-spin pi-spinner text-brand" /></span> : (
          <Button size="sm" className="h-9" disabled={off || !text.trim() || text.trim() === applied} onClick={() => void check(text)}>{applied ? "Trocar" : "Aplicar"}</Button>
        )}
        {applied && <Button size="sm" variant="secondary" className="h-9 text-danger-text" disabled={off} onClick={() => { setError(null); onCoupon(null); }}>Retirar</Button>}
      </div>
      {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
      {list.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {list.map((c) => (
            <button key={c.code} type="button" tabIndex={-1} disabled={off || c.code === applied} title={c.name || undefined} onClick={() => { setText(c.code); void check(c.code); }}
              className={cx("inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-bold disabled:opacity-50", c.code === applied ? "border-success-text text-success-text" : "border-line bg-card text-strong hover:enabled:border-brand-border hover:enabled:bg-hover")}>
              <i className="pi pi-ticket text-[11px]" />{c.code}
            </button>
          ))}
        </div>
      )}
      {locked && sale.payments.length > 0 && <small className="text-[12px] text-muted">Com pagamento lançado o cupom não muda: Esc retira o último pagamento.</small>}
    </div>
  );
}

function Who({ icon, label, kbd, onClick, children }: { icon: string; label: string; kbd: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" tabIndex={-1} onClick={onClick} className="flex min-h-14 items-center gap-2.5 rounded-[10px] border border-line-subtle bg-card px-3 py-2.5 text-left hover:border-brand-border hover:bg-hover">
      <i className={cx(icon, "text-[16px] text-brand")} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5"><small className="eyebrow">{label}</small><strong className="truncate text-[13.5px] text-strong">{children}</strong></span>
      {kbd && <Kbd>{kbd}</Kbd>}
    </button>
  );
}
function Box({ title, aside, children }: { title: string; aside?: string; children: ReactNode }) {
  return (
    <div className="shrink-0 rounded-[10px] border border-line-subtle bg-card px-3.5 py-2.5">
      <div className="mb-1.5 flex items-baseline justify-between"><span className="eyebrow">{title}</span><small className="text-[12px] text-muted">{aside}</small></div>
      {children}
    </div>
  );
}
const Bill = ({ label, value, negative }: { label: string; value: string; negative?: boolean }) => (
  <div className="flex justify-between"><dt className="text-muted">{label}</dt><dd className={cx("num font-semibold", negative ? "text-danger-text" : "text-strong")}>{value}</dd></div>
);
const Tile = ({ label, value }: { label: string; value: string }) => (
  <div className="flex flex-col gap-[3px] rounded-[10px] border border-line-subtle bg-sunken px-3 py-2 short:px-2 short:py-1"><span className="eyebrow">{label}</span><strong className="num text-[1.15rem] leading-tight font-extrabold text-strong short:text-[1.05rem]">{value}</strong></div>
);
