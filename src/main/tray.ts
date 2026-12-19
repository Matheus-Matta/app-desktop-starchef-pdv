/**
 * Bandeja (doc 10, seção 7): fechar a janela não fecha o PDV. Ele fica na bandeja do sistema enviando vendas, notas e
 * comandas ao StarChef, e abre junto com o sistema, já escondido. "Sair do StarChef" (menu da bandeja) fecha de verdade.
 * Desligado em F8 › Atualização: fechar a janela fecha o app, como era.
 *
 * Abrir com o sistema: no Windows pelo registro de login do usuário (Electron); no Linux por um `.desktop` em
 * ~/.config/autostart. Só no app instalado: em desenvolvimento nada é registrado.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { app, dialog, Menu, nativeImage, Tray } from "electron";

import { autostartEntry, HIDDEN_FLAG, pendingLabel } from "./trayText.ts";

export { HIDDEN_FLAG };
export const startedHidden = () => process.argv.includes(HIDDEN_FLAG);

/** Liga ou desliga o início junto com o sistema. */
export function setAutostart(on: boolean) {
  if (!app.isPackaged) return;
  if (process.platform === "win32") {
    app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [HIDDEN_FLAG] });
    return;
  }
  if (process.platform !== "linux") return;
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart"), file = join(dir, "starchef-desktop.desktop");
  try {
    if (on) { mkdirSync(dir, { recursive: true }); writeFileSync(file, autostartEntry(process.env.APPIMAGE || process.execPath)); }
    else rmSync(file, { force: true });
  } catch (e) { console.error("[bandeja] início automático", e instanceof Error ? e.message : "erro"); }
}

/** `held`: comandas reservadas aqui (rede da loja) — sair as deixa "em cobrança" para os outros caixas. */
export type TrayDeps = { icon: string; show: () => void; pending: () => number | null; held?: () => number };

export class AppTray {
  private tray: Tray | null = null;
  private timer: NodeJS.Timeout | null = null;
  private told = false;
  private readonly d: TrayDeps;
  constructor(d: TrayDeps) { this.d = d; }

  get active() { return this.tray !== null; }

  enable() {
    if (this.tray) return;
    const image = nativeImage.createFromPath(this.d.icon);
    this.tray = new Tray(image.isEmpty() ? image : image.resize({ width: 16, height: 16 }));
    this.tray.setToolTip("StarChef Desktop");
    this.tray.on("click", () => this.d.show());
    this.tray.on("double-click", () => this.d.show());
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 20_000);
    this.timer.unref();
  }

  disable() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.tray?.destroy();
    this.tray = null;
  }

  refresh() {
    if (!this.tray) return;
    let n: number | null = null;
    try { n = this.d.pending(); } catch { /* loja fechando */ }
    const label = pendingLabel(n);
    this.tray.setToolTip(`StarChef Desktop — ${label}`);
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Abrir o StarChef", click: () => this.d.show() },
      { label, enabled: false },
      { type: "separator" },
      { label: "Sair do StarChef", click: () => void this.quit() },
    ]));
  }

  /** A janela foi fechada e o PDV continua: avisa uma vez por execução onde ele ficou. */
  hidden() {
    if (this.told || !this.tray) return;
    this.told = true;
    if (process.platform === "win32") this.tray.displayBalloon({ title: "StarChef Desktop", content: "Continua na bandeja enviando vendas e notas. Para fechar de vez: botão direito › Sair do StarChef.", iconType: "info" });
  }

  /** Sair de vez. Com envio pendente, confirma: fechado, nada vai ao StarChef até abrir de novo. */
  async quit() {
    let n: number | null = null, held = 0;
    try { n = this.d.pending(); held = this.d.held?.() ?? 0; } catch { /* sem loja */ }
    if (n || held) {
      const lines = [n ? "Com o StarChef fechado, nada é enviado até ele abrir de novo." : "",
        held ? `${held === 1 ? "Uma comanda está reservada" : `${held} comandas estão reservadas`} neste caixa: para os outros caixas ela fica "em cobrança" até ele voltar (ou um gerente liberar). Cobre ou libere antes de sair.` : ""].filter(Boolean);
      const r = await dialog.showMessageBox({ type: "warning", title: "StarChef Desktop", buttons: ["Sair mesmo assim", "Continuar aberto"], defaultId: 1, cancelId: 1,
        message: n ? `${pendingLabel(n)}.` : "Há comanda reservada neste caixa.", detail: lines.join("\n\n") });
      if (r.response !== 0) return;
    }
    app.quit();
  }
}
