/** Impressora de cupom deste terminal. Todas recebem ESC/POS cru (como na v3): driver gráfico não serve para cupom. */
export type PrinterSettings = {
  connection: "windows" | "network" | "serial";
  /** Nome da fila do Windows, IP/host ou porta serial. */
  target: string; port: number; baudRate: number;
  /** Colunas reais: 42 no papel de 80 mm (muitas térmicas não cabem 48) e 32 no de 58 mm. */
  columns: 42 | 32;
  cut: boolean; drawer: boolean; drawerPin: 2 | 5; drawerOnMs: number; drawerOffMs: number;
  /** Cupom da venda quando não há NFC-e; DANFE quando há. */
  autoReceipt: boolean; autoDanfe: boolean;
  /** id da impressora no cadastro do StarChef; ausente = personalizada (configurada neste PDV). Ver shared/devices.ts. */
  source?: string;
};
export const PRINTER_DEFAULTS: PrinterSettings = {
  connection: "windows", target: "", port: 9100, baudRate: 9600, columns: 42, cut: true, drawer: false, drawerPin: 2, drawerOnMs: 50, drawerOffMs: 500, autoReceipt: true, autoDanfe: true,
};

export function parsePrinterSettings(input: unknown): PrinterSettings | null {
  if (input === null || input === undefined) return null;
  const v = input as Record<string, unknown>;
  const bad = (why: string): never => { throw new TypeError(`Impressora: ${why}.`); };
  const int = (x: unknown, min: number, max: number, what: string): number => (Number.isSafeInteger(x) && (x as number) >= min && (x as number) <= max ? (x as number) : bad(`${what} inválido`));
  const target = typeof v.target === "string" ? v.target.trim() : "";
  if (v.connection !== "windows" && v.connection !== "network" && v.connection !== "serial") bad("conexão inválida");
  if (!target || target.length > 200 || /[\u0000-\u001f]/.test(target)) bad("escolha o equipamento");
  if (v.connection === "serial" && !/^(COM\d{1,3}|\/dev\/[\w.-]+)$/.test(target)) bad("porta serial inválida");
  if (v.connection === "network" && !/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,250})$/.test(target)) bad("endereço de rede inválido");
  return { connection: v.connection as PrinterSettings["connection"], target, port: int(v.port ?? 9100, 1, 65535, "porta"), baudRate: int(v.baudRate ?? 9600, 1200, 115200, "baud rate"),
    columns: v.columns === 32 ? 32 : 42, cut: v.cut !== false, drawer: v.drawer === true, drawerPin: v.drawerPin === 5 ? 5 : 2,
    drawerOnMs: int(v.drawerOnMs ?? 50, 2, 510, "pulso da gaveta"), drawerOffMs: int(v.drawerOffMs ?? 500, 2, 510, "intervalo da gaveta"), autoReceipt: v.autoReceipt !== false, autoDanfe: v.autoDanfe !== false,
    ...(typeof v.source === "string" && v.source && v.source.length <= 64 ? { source: v.source } : {}) };
}
