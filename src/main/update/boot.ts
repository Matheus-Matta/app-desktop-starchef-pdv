/** Primeira coisa a rodar, antes de carregar banco, serial e o resto: é o que percebe uma versão que não abre. */
import { spawn } from "node:child_process";
import { join } from "node:path";

import { app } from "electron";

import { UpdateGuard } from "./guard.ts";

function rollingBack(): boolean {
  if (!app.isPackaged) return false;
  const guard = new UpdateGuard(join(app.getPath("userData"), "updates"));
  // Segunda janela aberta pelo operador não é uma abertura que falhou.
  if (!guard.read() || !app.requestSingleInstanceLock()) return false;
  const previous = guard.boot(app.getVersion());
  if (!previous) return false;
  spawn(previous, ["/S", "--force-run"], { detached: true, stdio: "ignore" }).unref();
  app.exit(0);
  return true;
}

let back = false;
try {
  back = rollingBack();
} catch (e) {
  console.error("[update]", e instanceof Error ? e.message : "erro"); // nunca impede de abrir
}
if (!back) void import("../index.ts");
