/**
 * F5 — clientes da loja (página): lista como antes, busca, cadastro e a página de detalhes com edição.
 * Escolher cliente para a VENDA é outra coisa: o diálogo do resumo e do pagamento (ServiceDialog).
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import type { Customer, CustomerDetail } from "../../../shared/ipc.ts";
import { Button, cx, Empty, Input, Page, selecting, Table, Tag } from "../ui";

const fail = { ok: false as const, error: "Processo principal sem resposta." };
const FIELDS: [string, string, string][] = [["street", "Rua", "col-span-4"], ["number", "Número", "col-span-2"], ["complement", "Complemento", "col-span-3"], ["district", "Bairro", "col-span-3"], ["city", "Cidade", "col-span-4"], ["state", "UF", "col-span-2"], ["zip", "CEP", "col-span-2"], ["reference", "Referência", "col-span-4"]];

export function CustomersPage({ onUse, onClose }: { onUse: (c: CustomerDetail) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [found, setFound] = useState<Customer[]>([]);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | "new" | null>(null);
  const seq = useRef(0);
  const load = useCallback(async (page: number) => {
    const n = ++seq.current;
    setBusy(true);
    const r = await window.starchef.customers.list({ text, page }).catch(() => fail);
    if (n !== seq.current) return;
    setBusy(false);
    setError(r.ok ? (r.data.offline ? "Sem conexão: estes são os clientes guardados neste terminal. Cadastrar ou editar cliente espera o StarChef." : null) : r.error);
    if (r.ok) { setFound((old) => (page > 1 ? [...old, ...r.data.items] : r.data.items)); setTotal(r.data.total); } else if (page === 1) { setFound([]); setTotal(0); }
  }, [text]);
  useEffect(() => {
    if (open) return;
    const t = setTimeout(() => void load(1), 300);
    return () => { clearTimeout(t); seq.current++; };
  }, [load, open]);

  // `key`: salvo o cliente novo, abre a página dele (sem isso o formulário seguia aberto, como se não tivesse salvado)
  if (open) return <CustomerView key={open} id={open === "new" ? null : open} onUse={onUse} onBack={() => setOpen(null)} onCreated={(id) => setOpen(id)} />;
  return (
    <Page label="Clientes" onClose={onClose} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-3">
      <Head title="Clientes" hint="Cadastro da loja no StarChef. Clique para ver os detalhes e editar." onBack={onClose} />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-line bg-card">
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line-subtle p-2.5">
          <div className="relative max-w-[360px] min-w-[220px] flex-1">
            <i className="pi pi-search absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
            <Input autoFocus data-search aria-label="Buscar cliente" className="pl-9" placeholder="Nome, telefone, e-mail ou CPF" value={text} autoComplete="off" onChange={(e) => setText(e.target.value)} />
          </div>
          <span className="num ml-auto text-[12.5px] text-muted">{total} {total === 1 ? "cliente" : "clientes"}</span>
          <Button size="sm" icon="pi pi-user-plus" onClick={() => setOpen("new")}>Novo cliente</Button>
        </div>
        {found.length === 0 ? <Empty icon={error ? "pi pi-wifi" : "pi pi-users"} title={busy ? "Consultando…" : error ? "Clientes indisponíveis" : "Nenhum cliente"}>{error}</Empty> : (
          <div className="min-h-0 flex-1 overflow-auto" onScroll={(e) => { const g = e.currentTarget; if (!busy && found.length < total && found.length % 100 === 0 && g.scrollHeight - g.scrollTop - g.clientHeight < 300) void load(found.length / 100 + 1); }}>
            <Table min={620} cols={[["Nome"], ["Telefone"], ["Endereço"], ["", "w-10"]]}>
              {found.map((c) => (
                <tr key={c.id} data-customer tabIndex={0} onClick={() => { if (!selecting()) setOpen(c.id); }} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) { e.preventDefault(); setOpen(c.id); } }}
                  className="cursor-pointer hover:bg-hover focus:bg-hover focus:outline-0">
                  <td className="font-semibold text-strong">{c.name}</td><td className="num whitespace-nowrap">{c.phone || "—"}</td><td className="text-muted">{c.addresses[0]?.text ?? "—"}{c.addresses.length > 1 && <small> (+{c.addresses.length - 1})</small>}</td>
                  <td className="text-right text-muted"><i className="pi pi-chevron-right" /></td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </div>
    </Page>
  );
}

/** Detalhes do cliente; "Editar" troca para o formulário. Sem id: cadastro novo. */
function CustomerView({ id, onUse, onBack, onCreated }: { id: string | null; onUse: (c: CustomerDetail) => void; onBack: () => void; onCreated: (id: string) => void }) {
  const [c, setC] = useState<CustomerDetail | null>(null);
  const [form, setForm] = useState<Record<string, string> | null>(id ? null : {});
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!id) return;
    void window.starchef.customers.get(id).catch(() => fail).then((r) => { if (r.ok) setC(r.data); else setError(r.error); });
  }, [id]);
  const edit = () => {
    if (!c) return;
    const a = c.addresses.find((x) => x.isDefault) ?? c.addresses[0];
    setForm({ name: c.name, phone: c.phone, email: c.email, document: c.document, notes: c.notes, ...(a ? { street: a.street, number: a.number, complement: a.complement, district: a.district, city: a.city, state: a.state, zip: a.zip, reference: a.reference } : {}) });
    setNote(null); setError(null);
  };
  const save = async () => {
    if (!form || busy) return;
    setBusy(true); setError(null);
    const r = id ? await window.starchef.customers.update(id, form).catch(() => fail) : await window.starchef.customers.create(form).catch(() => fail);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    if (!id) return onCreated(r.data.id);
    setC(r.data as CustomerDetail); setForm(null); setNote("Cliente salvo no StarChef.");
  };
  const title = !id ? "Novo cliente" : c?.name ?? "Cliente";
  return (
    <Page label="Cliente" onClose={form && id ? () => setForm(null) : onBack} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <Head title={title} hint={form ? "Altere e salve: vai direto para o cadastro do StarChef." : "Dados do cadastro da loja."} onBack={form && id ? () => setForm(null) : onBack}>
        {!form && c && <><Button variant="secondary" icon="pi pi-shopping-cart" onClick={() => onUse(c)}>Usar na venda</Button><Button icon="pi pi-pencil" onClick={edit}>Editar</Button></>}
        {form && <><Button variant="secondary" onClick={id ? () => setForm(null) : onBack}>Cancelar</Button><Button icon="pi pi-check" loading={busy} onClick={() => void save()}>Salvar</Button></>}
      </Head>
      {error && <p role="alert" className="text-[12.5px] font-semibold text-danger-text">{error}</p>}
      {note && <p role="status" className="text-[12.5px] font-semibold text-success-text">{note}</p>}
      {form ? (
        <form className="grid max-w-[880px] grid-cols-6 gap-2.5 rounded-[10px] border border-line bg-card p-4 text-[13px]" onSubmit={(e) => { e.preventDefault(); void save(); }} data-customer-form>
          <Field k="name" label="Nome" span="col-span-4" form={form} setForm={setForm} first />
          <Field k="phone" label="Telefone / WhatsApp" span="col-span-2" form={form} setForm={setForm} />
          {id && <Field k="email" label="E-mail" span="col-span-4" form={form} setForm={setForm} />}
          {id && <Field k="document" label="CPF" span="col-span-2" form={form} setForm={setForm} />}
          {id && <Field k="notes" label="Observações internas" span="col-span-6" form={form} setForm={setForm} />}
          <span className="col-span-6 mt-1 flex items-center gap-1.5 border-t border-dashed border-line pt-2.5 font-bold text-strong"><i className="pi pi-map-marker" /> Endereço principal <small className="font-normal text-muted">(rua, cidade e UF se preencher)</small></span>
          {FIELDS.map(([k, label, span]) => <Field key={k} k={k} label={label} span={span} form={form} setForm={setForm} />)}
          <button type="submit" hidden />
        </form>
      ) : c ? (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2" data-copy data-customer-detail>
          <Card title="Contato">
            <Line label="Telefone" value={c.phone || "—"} /><Line label="E-mail" value={c.email || "—"} /><Line label="CPF" value={c.document || "—"} />
            {c.groups.length > 0 && <div className="flex flex-wrap gap-1 pt-1">{c.groups.map((g) => <Tag key={g} tone="secondary">{g}</Tag>)}</div>}
          </Card>
          <Card title="Observações internas"><p className="whitespace-pre-wrap text-body">{c.notes || "Nenhuma."}</p></Card>
          <Card title={`Endereços (${c.addresses.length})`}>
            {c.addresses.length === 0 ? <p className="text-muted">Nenhum endereço.</p> : c.addresses.map((a) => (
              <p key={a.id} className="flex items-start gap-2 border-t border-line-subtle py-1.5 first:border-t-0"><i className="pi pi-map-marker mt-0.5 text-secondary" /><span className="flex-1"><strong className="text-strong">{a.label}</strong>{a.isDefault && <Tag spaced tone="secondary">principal</Tag>}<br /><span className="text-muted">{a.text}{a.zip && ` · CEP ${a.zip}`}</span></span></p>
            ))}
          </Card>
        </div>
      ) : !error && <p className="text-muted">Carregando…</p>}
    </Page>
  );
}

function Head({ title, hint, onBack, children }: { title: string; hint: string; onBack: () => void; children?: ReactNode }) {
  return (
    <header className="flex shrink-0 flex-wrap items-center gap-2.5">
      <button type="button" aria-label="Voltar (Esc)" title="Voltar (Esc)" onClick={onBack} className="grid size-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-strong"><i className="pi pi-arrow-left" /></button>
      <div className="min-w-0 flex-1"><h2 className="panel-title truncate">{title}</h2><p className="truncate text-[13px] text-muted">{hint}</p></div>
      {children}
    </header>
  );
}
const Card = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="flex flex-col gap-1 rounded-[10px] border border-line bg-card px-3.5 py-2.5 text-[13.5px]"><span className="eyebrow mb-0.5">{title}</span>{children}</div>
);
const Line = ({ label, value }: { label: string; value: string }) => <div className="flex justify-between gap-3"><span className="text-muted">{label}</span><span className="num text-right text-strong">{value}</span></div>;
function Field({ k, label, span, first, form, setForm }: { k: string; label: string; span: string; first?: boolean; form: Record<string, string>; setForm: (f: Record<string, string>) => void }) {
  return (
    <label className={cx("flex flex-col gap-1", span)}><span className="label">{label}</span>
      <Input autoFocus={first} aria-label={label} value={form[k] ?? ""} autoComplete="off" onChange={(e) => setForm({ ...form, [k]: e.target.value })} /></label>
  );
}
