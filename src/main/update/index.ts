/** Liga a atualização ao app. Desligada enquanto FEED e CHAVE estiverem vazios (ver docs/05-atualizacao.md). */
import { spawn } from "node:child_process";
import { join } from "node:path";

import { app, type BrowserWindow } from "electron";

import type { SessionService } from "../backend/session.ts";
import { type Register, resultAsync } from "../ipc.ts";
import { DomainError } from "../services/common.ts";
import { UpdateGuard } from "./guard.ts";
import { UpdateService } from "./service.ts";

/** Endereço https do manifesto e chave pública Ed25519 (SPKI em base64). */
const FEED = "", PUBLIC_KEY = "";

export function startUpdate(handle: Register, session: SessionService, window: () => BrowserWindow | null) {
  const dir = join(app.getPath("userData"), "updates"), guard = new UpdateGuard(dir);
  const service = new UpdateService({ blocked: () => guard.blocked(), feed: app.isPackaged ? FEED : "", publicKey: PUBLIC_KEY, version: app.getVersion(), dir,
    onChange: () => { const w = window(); if (w && !w.isDestroyed()) w.webContents.send("update:change"); } });
  const busy = (): string | null => {
    if (!session.info()) return null;
    const h = session.handle(), has = (sql: string) => h.raw.prepare(sql).get() !== undefined;
    if (has("SELECT 1 FROM sale_drafts WHERE kind='current'")) return "Termine ou suspenda a venda em andamento.";
    if (has("SELECT 1 FROM fiscal_documents WHERE status='sending' OR cancel_state='uncertain'")) return "Uma nota fiscal está sendo enviada. Aguarde.";
    if (has("SELECT 1 FROM tef_transactions WHERE status IN ('started','approved','undoing')")) return "Há uma cobrança TEF em andamento.";
    if (has("SELECT 1 FROM kitchen_jobs WHERE status='printing'")) return "Um cupom está sendo impresso. Aguarde.";
    return null;
  };
  handle("update:state", () => service.state);
  handle("update:install", () => resultAsync(async () => {
    const why = busy();
    if (why) throw new DomainError(why);
    const file = await service.installer().catch((e: unknown) => { throw new DomainError(e instanceof Error ? e.message : "Falha na atualização."); });
    guard.begin(app.getVersion(), service.state.version ?? "", await service.current());
    spawn(file, ["/S", "--force-run"], { detached: true, stdio: "ignore" }).unref();
    app.quit();
    return null;
  }));
  const check = () => void service.check();
  setTimeout(check, 30_000).unref();
  setInterval(check, 6 * 3_600_000).unref();
  return guard;
}
