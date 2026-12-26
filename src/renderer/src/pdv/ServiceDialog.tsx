/**
 * F5 — cliente da venda, em diálogo (como no STARRP): busca, setas e Enter escolhem; dá para cadastrar ali mesmo.
 * O cliente vai no balcão, na retirada ou na entrega (com um dos endereços dele).
 */
import { Fragment, useCallback, useEffect, useRef, useState } from "react";

import type { Customer } from "../../../shared/ipc.ts";
import { customerService, type Service } from "../../../shared/sale.ts";
import { Button, cx, Dialog, Empty, Input, Kbd, Table } from "../ui";

const FIELDS: [string, string, string][] = [["name", "Nome", "col-span-4"], ["phone", "Telefone / WhatsApp", "col-span-2"], ["street", "Rua", "col-span-4"], ["number", "Número", "col-span-2"], ["complement", "Complemento", "col-span-3"], ["district", "Bairro", "col-span-3"], ["city", "Cidade", "col-span-4"], ["state", "UF", "col-span-2"], ["reference", "Referência", "col-span-6"]];
const KIND = { delivery: "Entrega", takeaway: "Retirada", counter: "Balcão" } as const;

export function ServiceDialog({ open, service, onPick, onClose }: { open: boolean; service: Service | null; onPick: (s: Service | null) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [found, setFound] = useState<Customer[]>([]);
  const [total, setTotal] = useState(0);
  const [index, setIndex] = useState(0);
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (open) { setText(""); setFound([]); setForm(null); setError(null); setIndex(0); } }, [open]);
  const seq = useRef(0);
  /** A busca a que a lista na tela pertence: o Enter antes de ela chegar não escolhe um cliente da busca anterior. */
  const foundFor = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const load = useCallback(async (page: number) => {
    const n = ++seq.current;
    setBusy(true);
    const r = await window.starchef.customers.list({ text, page }).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (n !== seq.current) return; // resposta de uma busca antiga
    setBusy(false);
    setError(r.ok ? (r.data.offline ? "Sem conexão: estes são os clientes guardados neste terminal. Cadastrar ou editar cliente espera o StarChef." : null) : r.error);
    if (r.ok) { if (page === 1) foundFor.current = text; setFound((old) => (page > 1 ? [...old, ...r.data.items] : r.data.items)); setTotal(r.data.total); if (page === 1) setIndex(0); } else if (page === 1) { setFound([]); setTotal(0); }
  }, [text]);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => void load(1), 300);
    return () => { clearTimeout(t); seq.current++; };
  }, [open, load]);
  useEffect(() => { list.current?.querySelector(`[data-customer-index="${index}"]`)?.scrollIntoView({ block: "nearest" }); }, [index]);
  const pick = (c: Customer, kind: Service["kind"], a?: Customer["addresses"][number]) => { onPick(customerService(kind, c, a)); onClose(); };
  const create = async () => {
    if (saving) return;
    if (!form?.name?.trim()) return setError("Informe o nome do cliente.");
    setSaving(true);
    const r = await window.starchef.customers.create(form).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    setSaving(false);
    if (!r.ok) return setError(r.error);
    setForm(null);
    seq.current++; // a busca em andamento não apaga o recém-criado
    setBusy(false); // e a rolagem não fica esperando por ela
    foundFor.current = text;
    setFound([r.data]);
    setTotal(1);
    setIndex(0);
    setError(null);
  };
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(i + 1, found.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter" && foundFor.current !== text) { e.preventDefault(); if (!e.repeat) void load(1); }
    else if (e.key === "Enter" && found[index]) { e.preventDefault(); pick(found[index], "counter"); }
  };

  return (
    <Dialog open={open} title={form ? "Novo cliente" : "Cliente da venda"} onClose={form ? () => { setForm(null); setError(null); } : onClose} width={940}
      footer={form ? <><Button variant="secondary" onClick={() => { setForm(null); setError(null); }}>Voltar <Kbd>Esc</Kbd></Button><Button icon="pi pi-user-plus" loading={saving} onClick={() => void create()}>Cadastrar</Button></> : undefined}>
      {!form ? (
        <div className="flex flex-col gap-2.5">
          {service && (
            <p className="flex items-center gap-2 rounded-lg bg-secondary-subtle px-3 py-2 text-[13px] text-secondary-text">
              <i className={service.kind === "delivery" ? "pi pi-truck" : "pi pi-user"} />
              <span className="min-w-0 flex-1 truncate">Agora: <strong>{KIND[service.kind]}</strong> — {service.customerName} {service.addressText}</span>
              <Button size="sm" variant="ghost" icon="pi pi-user-minus" onClick={() => { onPick(null); onClose(); }}>Tirar cliente</Button>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[240px] flex-1">
              <i className="pi pi-search absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
              <Input autoFocus data-search aria-label="Cliente" className="h-11 pl-9" placeholder="Nome ou telefone do cliente — ↑ ↓ escolhem, Enter usa no balcão" value={text} autoComplete="off" onChange={(e) => setText(e.target.value)} onKeyDown={keys} />
            </div>
            <span className="num text-[12.5px] text-muted">{total} {total === 1 ? "cliente" : "clientes"}</span>
            <Button icon="pi pi-user-plus" onClick={() => { setForm({ phone: /^\d/.test(text) ? text : "", name: /^\d/.test(text) ? "" : text }); setError(null); }}>Novo cliente</Button>
          </div>
          <div ref={list} className="h-[min(420px,calc(100vh-260px))] overflow-auto rounded-[10px] border border-line"
            onScroll={(e) => { const g = e.currentTarget; if (!busy && found.length < total && found.length % 100 === 0 && g.scrollHeight - g.scrollTop - g.clientHeight < 300) void load(found.length / 100 + 1); }}>
            {found.length === 0 ? <Empty icon={error ? "pi pi-wifi" : "pi pi-users"} title={busy ? "Consultando…" : error ? "Clientes indisponíveis" : "Nenhum cliente"}>{error ?? "Use “Novo cliente” para cadastrar agora."}</Empty> : (
              <Table min={680} cols={[["Nome"], ["Telefone"], ["Endereço"], ["Usar como", "text-right"]]}>
                {found.map((c, n) => (
                  <Fragment key={c.id}>
                    <tr data-customer data-customer-index={n} onMouseEnter={() => setIndex(n)} onDoubleClick={() => pick(c, "counter")} className={cx(n === index && "bg-brand-subtle")}>
                      <td className="font-semibold text-strong">{c.name}</td><td className="num whitespace-nowrap">{c.phone || "—"}</td><td className="text-muted">{c.addresses[0]?.text ?? "—"}</td>
                      <td className="!py-1.5 text-right whitespace-nowrap">
                        <span className="inline-flex gap-1"><Button size="sm" variant="secondary" onClick={() => pick(c, "counter")}>Balcão</Button><Button size="sm" variant="secondary" onClick={() => pick(c, "takeaway")}>Retirada</Button>
                          {c.addresses[0] && <Button size="sm" onClick={() => pick(c, "delivery", c.addresses[0])}>Entregar</Button>}</span>
                      </td>
                    </tr>
                    {c.addresses.slice(1).map((a) => <tr key={a.id}><td colSpan={2} /><td className="text-muted">{a.text}</td><td className="!py-1.5 text-right"><Button size="sm" onClick={() => pick(c, "delivery", a)}>Entregar</Button></td></tr>)}
                  </Fragment>
                ))}
              </Table>
            )}
          </div>
          {error && found.length > 0 && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
        </div>
      ) : (
        <form className="grid grid-cols-6 gap-2.5 text-[13px]" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          {FIELDS.slice(0, 2).map(([k, label, span], i) => <Field key={k} k={k} label={label} span={span} first={i === 0} form={form} setForm={setForm} onEnter={() => void create()} />)}
          <span className="col-span-6 flex items-center gap-1.5 border-t border-dashed border-line pt-2.5 font-bold text-strong"><i className="pi pi-map-marker" /> Endereço de entrega <small className="font-normal text-muted">(opcional; rua, cidade e UF se preencher)</small></span>
          {FIELDS.slice(2).map(([k, label, span]) => <Field key={k} k={k} label={label} span={span} form={form} setForm={setForm} onEnter={() => void create()} />)}
          {error && <p role="alert" className="col-span-6 text-[12.5px] font-semibold text-danger-text">{error}</p>}
        </form>
      )}
    </Dialog>
  );
}

function Field({ k, label, span, first, form, setForm, onEnter }: { k: string; label: string; span: string; first?: boolean; form: Record<string, string>; setForm: (f: Record<string, string>) => void; onEnter: () => void }) {
  return (
    <label className={cx("flex flex-col gap-1", span)}><span className="label">{label}</span>
      <Input autoFocus={first} aria-label={label} value={form[k] ?? ""} autoComplete="off" onChange={(e) => setForm({ ...form, [k]: e.target.value })}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } }} /></label>
  );
}
