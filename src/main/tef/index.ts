/** Liga o TEF ao app: IPC, recuperação ao entrar na loja e repetição do que ficou pela metade. */
import type { BrowserWindow } from "electron";

import type { SessionService } from "../backend/session.ts";
import type { Handle } from "../database/index.ts";
import { type Register, resultAsync } from "../ipc.ts";
import { installed } from "./provider.ts";
import { TefService } from "./service.ts";

export function startTef(handle: Register, session: SessionService, window: () => BrowserWindow | null) {
  const service = new TefService({ provider: installed, onMessage: (text) => {
    const w = window();
    if (w && !w.isDestroyed()) w.webContents.send("tef:message", String(text).slice(0, 200));
  } });
  let seen: Handle | null = null;
  const kick = () => {
    if (!session.info() || !installed()) return;
    const h = session.handle();
    const work = seen === h ? service.settle(h) : service.recover(h); // primeira vez nesta loja
    seen = h;
    void work.catch((e: unknown) => console.error("[tef]", e instanceof Error ? e.message : "erro"));
  };
  handle("tef:info", () => resultAsync(async () => service.info(session.handle())));
  handle("tef:charge", (input: { sale: unknown; method: unknown; amountCents: unknown }) => resultAsync(async () => {
    const h = session.handle();
    if (seen !== h) { seen = h; await service.recover(h); } // nunca desfaz uma cobrança feita nesta sessão
    return service.charge(h, { sale: input?.sale, method: input?.method, amountCents: input?.amountCents }, session.operatorId);
  }));
  handle("tef:abort", () => resultAsync(async () => { service.abort(); return null; }));
  handle("tef:undo", (id: string) => resultAsync(async () => { await service.undo(session.handle(), String(id), session.operatorId); return null; }));
  setInterval(kick, 15_000).unref();
  return { kick };
}
