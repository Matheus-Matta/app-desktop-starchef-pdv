/** Textos da bandeja e do início automático (sem Electron: testáveis). Ver `tray.ts`. */

/** Abriu pelo login do sistema: começa escondido na bandeja. */
export const HIDDEN_FLAG = "--oculto";

/** O texto do `.desktop` de início automático do Linux (testável sem Electron). */
export function autostartEntry(execPath: string): string {
  const exec = /[\s"'\\]/.test(execPath) ? `"${execPath.replace(/(["\\$`])/g, "\\$1")}"` : execPath;
  return ["[Desktop Entry]", "Type=Application", "Name=StarChef Desktop", "Comment=PDV do StarChef (envia vendas e notas em segundo plano)",
    `Exec=${exec} ${HIDDEN_FLAG}`, "X-GNOME-Autostart-enabled=true", "Terminal=false", ""].join("\n");
}

/** "1 envio pendente", "3 envios pendentes"; null (sem loja aberta) = nada a dizer. */
export function pendingLabel(n: number | null): string {
  if (n === null) return "Nenhuma loja aberta";
  return n === 0 ? "Tudo enviado ao StarChef" : `${n} ${n === 1 ? "envio pendente" : "envios pendentes"}`;
}
