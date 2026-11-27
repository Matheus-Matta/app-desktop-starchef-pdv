/** Tipos de balança compartilhados entre main, preload e renderer. */
export type ScaleMode = "active" | "passive";
export type ScaleSettings = {
  port: string; baudRate: number; protocol: string; mode: ScaleMode; autoConfirm: boolean; toleranceGrams: number; settleMs: number;
  /** id da balança no cadastro do StarChef; ausente = personalizada (configurada neste PDV). Ver shared/devices.ts. */
  source?: string;
};
export type ScaleLink = { state: "disconnected" | "connecting" | "connected" | "busy" | "error"; message: string };
export type WeighEvent = {
  sessionId: string; state: "waiting" | "unstable" | "valid" | "invalid" | "confirmed" | "cancelled" | "no_response";
  grams: number | null; tareGrams: number; netGrams: number | null; deviceStable: boolean; canConfirm: boolean; autoConfirm: boolean;
  message: string; link: ScaleLink;
};
export const SCALE_BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200] as const;
export const SCALE_PROTOCOLS = [
  { id: "generic", label: "Genérico" }, { id: "toledo", label: "Toledo" }, { id: "filizola", label: "Filizola" }, { id: "urano", label: "Urano" },
] as const;

/** Valida as configurações vindas do renderer/disco. Lança se algo estiver fora do aceito. */
export function parseScaleSettings(input: unknown): ScaleSettings | null {
  if (input === null || input === undefined) return null;
  const v = input as Record<string, unknown>;
  const int = (x: unknown, min: number, max: number, what: string) => {
    if (!Number.isSafeInteger(x) || (x as number) < min || (x as number) > max) throw new TypeError(`Balança: ${what} inválido.`);
    return x as number;
  };
  if (typeof v.port !== "string" || !/^(COM\d{1,3}|\/dev\/[\w.-]+)$/.test(v.port)) throw new TypeError("Balança: porta inválida.");
  if (!(SCALE_BAUD_RATES as readonly unknown[]).includes(v.baudRate)) throw new TypeError("Balança: baud rate inválido.");
  if (typeof v.protocol !== "string" || !["generic", "toledo", "toledo_prt2", "filizola", "urano"].includes(v.protocol)) throw new TypeError("Balança: protocolo inválido.");
  if (v.mode !== "active" && v.mode !== "passive") throw new TypeError("Balança: modo inválido.");
  return { port: v.port, baudRate: v.baudRate as number, protocol: v.protocol, mode: v.mode, autoConfirm: v.autoConfirm === true,
    toleranceGrams: int(v.toleranceGrams ?? 2, 0, 100, "tolerância"), settleMs: int(v.settleMs ?? 2000, 200, 10000, "tempo de estabilização"),
    ...(typeof v.source === "string" && v.source && v.source.length <= 64 ? { source: v.source } : {}) };
}
