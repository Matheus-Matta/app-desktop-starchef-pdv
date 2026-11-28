/** Entrada do operador, no desenho do STARRP. O servidor só pode ser trocado aqui, fora de sessão. */
import { type FormEvent, useEffect, useState } from "react";

import type { LoginResult, Theme } from "../../../shared/ipc.ts";
import { Button, Input } from "../ui";
import logo from "../assets/logo.png";

const FEATURES = [
  { icon: "pi pi-shopping-cart", title: "Balcão, mesas e comandas", text: "Leitor de código, balança, vários pagamentos e troco." },
  { icon: "pi pi-wifi", title: "Vende sem internet", text: "Tudo fica guardado aqui e vai ao StarChef quando a conexão voltar." },
  { icon: "pi pi-receipt", title: "NFC-e no caixa", text: "Nota emitida neste computador, com contingência e reimpressão." },
];

export default function LoginPage({ theme, onToggleTheme }: { theme: Theme; onToggleTheme: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [server, setServer] = useState("");
  const [showServer, setShowServer] = useState(false);
  const [local, setLocal] = useState("");
  const [stores, setStores] = useState<{ id: string; name: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { void window.starchef.config.get().then((c) => { setServer(c.apiUrl); setLocal(c.localServer ?? ""); }); }, []);

  const run = async (fn: () => Promise<{ ok: true; data: LoginResult } | { ok: false; error: string }>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      if (!r.ok) { setPassword(""); return setError(r.error); }
      if (r.data.status === "choose") setStores(r.data.restaurants);
      // status "ok": o App troca de tela pelo evento de sessão
    } catch {
      setError("Processo principal sem resposta.");
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!username || !password) return;
    void run(async () => {
      const saved = await window.starchef.config.set({ apiUrl: server.trim() });
      if (saved.apiUrl !== server.trim()) {
        setServer(saved.apiUrl);
        return { ok: false, error: "Endereço recusado: use https, ou http só na rede local." };
      }
      return window.starchef.session.login(username, password);
    });
  };

  return (
    <div className="grid h-full grid-cols-1 bg-ground lg:grid-cols-[minmax(380px,1fr)_minmax(420px,1.1fr)]">
      <div className="app-drag fixed inset-x-0 top-0 z-10 h-11" />
      <aside className="relative hidden flex-col gap-10 overflow-hidden p-12 pt-16 text-white lg:flex short:gap-5 short:p-8 short:pt-12"
        style={{ background: "radial-gradient(120% 90% at 0% 0%, #fb923c 0%, #ea580c 40%, #7c2d12 100%)" }}>
        <div className="relative z-10 flex items-center gap-2.5">
          <img src={logo} alt="" className="size-10 rounded-xl shadow-sm" draggable={false} />
          <strong className="text-[22px] font-extrabold tracking-tight">StarChef</strong>
          <span className="rounded-md bg-white/15 px-2 py-0.5 text-[11px] font-bold tracking-wide uppercase">Desktop</span>
        </div>
        <div className="relative z-10 mt-auto">
          <h1 className="max-w-[440px] text-[34px] leading-[1.15] font-extrabold tracking-tight short:text-[26px]">Frente de caixa do restaurante, rápida e no seu computador.</h1>
          <p className="mt-3 text-[15px] text-white/85">Venda, caixa, comandas e nota fiscal ligados à retaguarda do StarChef.</p>
        </div>
        <ul className="relative z-10 flex flex-col gap-3.5 short:gap-2">
          {FEATURES.map((f) => (
            <li key={f.title} className="flex items-start gap-3 rounded-xl border border-white/15 bg-white/10 p-3 short:p-2">
              <span className="grid size-[34px] shrink-0 place-items-center rounded-lg bg-white/20"><i className={f.icon} /></span>
              <div><strong className="block text-[14px]">{f.title}</strong><small className="text-[12.5px] text-white/80">{f.text}</small></div>
            </li>
          ))}
        </ul>
        <small className="relative z-10 text-white/60">© {new Date().getFullYear()} StarChef</small>
        <span className="pointer-events-none absolute -right-36 -bottom-40 size-[420px] rounded-full bg-white/10" />
        <span className="pointer-events-none absolute top-24 -right-20 size-[220px] rounded-full bg-white/5" />
      </aside>

      <main className="relative grid place-items-center overflow-y-auto p-8 short:p-4">
        <div className="absolute top-12 right-5 z-20 flex gap-2">
          <button type="button" title="Servidor" aria-label="Servidor" onClick={() => setShowServer(!showServer)} className="grid size-9 place-items-center rounded-lg border border-line bg-card text-muted hover:text-strong"><i className="pi pi-cog" /></button>
          <button type="button" title={theme === "dark" ? "Tema claro" : "Tema escuro"} aria-label="Tema" onClick={onToggleTheme} className="grid size-9 place-items-center rounded-lg border border-line bg-card text-muted hover:text-strong"><i className={theme === "dark" ? "pi pi-sun" : "pi pi-moon"} /></button>
        </div>
        {stores ? (
          <div className="flex w-[min(400px,100%)] flex-col gap-3 animate-fade-up" data-login="choose">
            <h2 className="text-[28px] leading-none font-extrabold tracking-tight text-strong">Escolha a loja</h2>
            <p className="-mt-1 text-[13.5px] text-muted">Este terminal vai vender pela loja escolhida.</p>
            {stores.map((s, i) => (
              <button key={s.id} type="button" autoFocus={i === 0} disabled={busy} onClick={() => void run(() => window.starchef.session.choose(s.id))}
                className="flex h-12 items-center gap-3 rounded-[10px] border border-line bg-card px-4 text-left font-semibold text-strong transition hover:border-secondary hover:bg-secondary-subtle disabled:opacity-50">
                <i className="pi pi-shop text-secondary" />{s.name}<i className="pi pi-arrow-right ml-auto text-muted" />
              </button>
            ))}
            <Button variant="ghost" onClick={() => { setStores(null); setPassword(""); }}>Voltar</Button>
            {error && <Alert text={error} />}
          </div>
        ) : (
          <form className="flex w-[min(400px,100%)] flex-col gap-4 animate-fade-up short:gap-3" onSubmit={submit} data-login="form">
            <div className="mb-1 flex items-center gap-2 lg:hidden"><img src={logo} alt="" className="size-7 rounded-lg" draggable={false} /><strong className="text-[18px] text-strong">StarChef Desktop</strong></div>
            <h2 className="text-[28px] leading-none font-extrabold tracking-tight text-strong">Entrar no PDV</h2>
            <p className="-mt-2 text-[13.5px] text-muted">Use o usuário e a senha do StarChef fornecidos pelo administrador da loja.</p>
            {showServer && (
              <div className="flex flex-col gap-2 rounded-xl border border-line bg-card p-3">
                <label className="flex flex-col gap-1"><span className="label">Endereço do servidor</span>
                  <Input aria-label="Servidor" value={server} spellCheck={false} onChange={(e) => setServer(e.target.value)} /></label>
                <small className="text-[12px] text-muted">Onde o StarChef está rodando (com /api/v1). Vale ao entrar.</small>
              </div>
            )}
            {local && local !== server.trim().replace(/\/+$/, "") && (
              <button type="button" className="text-left text-[12.5px] text-brand-text underline" onClick={() => { setServer(local); setShowServer(true); }}>Esta loja tem servidor local. Usar {local}</button>
            )}
            {error && <Alert text={error} />}
            <label className="flex flex-col gap-1"><span className="label">Usuário ou e-mail</span>
              <span className="relative">
                <i className="pi pi-user absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
                <Input autoFocus aria-label="Usuário" autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} className="h-12 pl-9" />
              </span>
            </label>
            <label className="flex flex-col gap-1"><span className="label">Senha</span>
              <span className="relative">
                <i className="pi pi-lock absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
                <Input type={show ? "text" : "password"} aria-label="Senha" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} className="h-12 pr-10 pl-9" />
                <button type="button" tabIndex={-1} aria-label={show ? "Esconder senha" : "Mostrar senha"} onClick={() => setShow(!show)} className="absolute top-1/2 right-3 -translate-y-1/2 text-muted hover:text-strong"><i className={show ? "pi pi-eye-slash" : "pi pi-eye"} /></button>
              </span>
            </label>
            <Button type="submit" size="lg" loading={busy} disabled={!username || !password}>Entrar <i className="pi pi-arrow-right" /></Button>
            <small className="truncate text-center text-[12px] text-subtle" title={server}>Servidor: {server}</small>
          </form>
        )}
      </main>
    </div>
  );
}

const Alert = ({ text }: { text: string }) => (
  <p role="alert" className="flex items-center gap-2 rounded-lg bg-danger-subtle px-3 py-2.5 text-[13px] font-semibold text-danger-text"><i className="pi pi-exclamation-circle" />{text}</p>
);
