/**
 * Erro ao desenhar a tela: sem isto o React desmonta tudo e a janela fica branca, como se o app tivesse caído. A venda
 * está em disco (processo principal); a tela mostra o erro, deixa tentar de novo ou recarregar, e o recarregar recupera.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";

type State = { error: Error | null };

export class ErrorScreen extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    // Vai para o terminal do `npm run dev` e para o log do app (ver `console-message` no processo principal).
    console.error("[tela] erro ao desenhar:", error instanceof Error ? error.stack ?? error.message : String(error), info.componentStack?.split("\n").slice(0, 6).join(" ‹ ") ?? "");
  }

  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    return (
      <div role="alert" className="grid h-screen place-items-center bg-app p-6">
        <div className="flex max-w-[560px] flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-lg">
          <h1 className="text-[18px] font-bold text-strong"><i className="pi pi-exclamation-triangle mr-2 text-warning-text" />A tela encontrou um erro</h1>
          <p className="text-[13.5px] text-body">A venda em andamento está guardada neste PC. Tente de novo; se repetir, recarregue a tela.</p>
          <pre className="max-h-[180px] overflow-auto rounded-lg bg-sunken p-3 text-[11.5px] whitespace-pre-wrap text-muted">{e.message}</pre>
          <div className="flex justify-end gap-2">
            <button type="button" className="h-10 rounded-lg border border-line-strong px-4 text-[13px] font-semibold text-body hover:bg-hover" onClick={() => this.setState({ error: null })}>Tentar de novo</button>
            <button type="button" autoFocus className="h-10 rounded-lg bg-brand px-4 text-[13px] font-semibold text-on-brand" onClick={() => location.reload()}>Recarregar a tela</button>
          </div>
        </div>
      </div>
    );
  }
}
