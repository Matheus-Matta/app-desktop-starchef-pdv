/** Primeira coisa a rodar, antes de carregar banco, serial e o resto: é o que percebe uma versão que não abre. */
import { spawn } from "node:child_process";
import module from "node:module";
import { join } from "node:path";

import { app, dialog } from "electron";

import { getConfig } from "../config.ts";
import { LOCK, updateRunning } from "./apply.ts";
import { UpdateGuard } from "./guard.ts";

function blockedByUpdate(): boolean {
  if (!app.isPackaged || process.platform !== "win32" || !updateRunning(join(app.getPath("userData"), "updates", LOCK))) return false;
  void app.whenReady().then(async () => {
    await dialog.showMessageBox({ type: "info", title: "StarChef Desktop", message: "Atualização em andamento", detail: "O StarChef Desktop está sendo atualizado. Ele abre sozinho quando terminar; não é preciso abrir de novo.", buttons: ["OK"], noLink: true });
    app.exit(0);
  });
  return true;
}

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

// Sem aceleração de vídeo por padrão (antes do app ficar pronto: depois não vale). Medido na tela do PDV, a memória
// privada cai de ~340 MB para ~160 MB e o processador em uso de ~7% para ~2%. Quem precisa liga em F8 › Atualização.
try { if (getConfig().gpu !== true) app.disableHardwareAcceleration(); } catch { /* sem a preferência: fica o padrão do Electron */ }

let back = false;
try {
  back = blockedByUpdate() || rollingBack();
} catch (e) {
  console.error("[update]", e instanceof Error ? e.message : "erro"); // nunca impede de abrir
}
// Guarda o código já compilado do processo principal na pasta do app: da segunda abertura em diante o Node não
// recompila o arquivo inteiro (~0,8 MB). Se a pasta não puder ser usada, abre do jeito normal.
try { if (!back) module.enableCompileCache?.(join(app.getPath("userData"), "compile-cache")); } catch { /* segue sem o cache */ }
if (!back) void import("../index.ts").then(() => { try { module.flushCompileCache?.(); } catch { /* fica para a saída */ } });
