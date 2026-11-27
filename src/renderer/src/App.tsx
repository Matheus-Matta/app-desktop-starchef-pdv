import { useCallback, useEffect, useState } from "react";

import type { SessionInfo, Theme } from "../../shared/ipc.ts";
import LoginPage from "./pages/LoginPage.tsx";
import PdvPage from "./pdv/PdvPage";
import { UpdateScreen } from "./UpdateScreen.tsx";
import { useCopyGuard } from "./ui";

export default function App() {
  const [theme, setTheme] = useState<Theme>("light");
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined);
  useCopyGuard();

  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => {
    const off = window.starchef.session.onChange(setSession);
    void window.starchef.config.get().then((c) => setTheme(c.theme)).catch(() => undefined);
    void window.starchef.session.current().then((r) => setSession(r.ok ? r.data : null)).catch(() => setSession(null));
    return off;
  }, []);

  const toggle = useCallback(() => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    void window.starchef.config.set({ theme: next }).catch(() => undefined);
  }, [theme]);

  // Trocar de operador ou de loja remonta o PDV: nada do anterior fica na tela.
  const page = session === undefined ? null : session === null ? <LoginPage theme={theme} onToggleTheme={toggle} />
    : <PdvPage key={`${session.restaurantId}:${session.userId}`} session={session} theme={theme} onToggleTheme={toggle} />;
  // A tela de atualização fica por cima de qualquer uma (até da entrada).
  return <>{page}<UpdateScreen /></>;
}
