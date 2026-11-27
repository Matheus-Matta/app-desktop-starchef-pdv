/**
 * Balança e impressora deste terminal: ou um equipamento do CADASTRO do StarChef (`source` = id dele), ou PERSONALIZADO
 * (`source` ausente: o que foi configurado aqui). Do StarChef vêm porta, protocolo, conexão e gaveta; o resto (modo,
 * estabilidade, papel, impressão automática) é sempre deste PDV. Sem internet vale a última cópia do cadastro guardada.
 */
import type { Reference } from "./ipc.ts";
import type { PrinterSettings } from "./printer.ts";
import { SCALE_BAUD_RATES, SCALE_PROTOCOLS, type ScaleSettings } from "./scale.ts";

type RefScale = Reference["scales"][number];
type RefPrinter = Reference["printers"][number];

export function fromStarChefScale(c: RefScale): Pick<ScaleSettings, "port" | "protocol" | "baudRate"> {
  return {
    port: c.port,
    protocol: c.protocol === "toledo_prt2" ? "toledo" : SCALE_PROTOCOLS.some((x) => x.id === c.protocol) ? c.protocol : "generic",
    baudRate: (SCALE_BAUD_RATES as readonly number[]).includes(c.baudRate) ? c.baudRate : 9600,
  };
}

export function fromStarChefPrinter(c: RefPrinter): Pick<PrinterSettings, "connection" | "target" | "port" | "baudRate" | "drawerPin" | "drawerOnMs" | "drawerOffMs"> {
  const connection = c.connection === "network" || c.connection === "serial" ? c.connection : "windows";
  return { connection, target: connection === "network" ? c.host : c.endpoint, port: c.port, baudRate: c.baudRate, drawerPin: c.drawerPin, drawerOnMs: c.drawerOnMs, drawerOffMs: c.drawerOffMs };
}

const validPort = (p: string) => /^(COM\d{1,3}|\/dev\/[\w.-]+)$/.test(p);

/** A balança em uso. Do StarChef sumido ou sem porta válida: fica a última cópia (o que foi gravado aqui ao escolher). */
export function effectiveScale(s: ScaleSettings | null, ref: Reference): ScaleSettings | null {
  if (!s?.source) return s;
  const c = ref.scales.find((x) => x.id === s.source);
  if (!c) return s;
  const from = fromStarChefScale(c);
  return validPort(from.port) ? { ...s, ...from } : s;
}

export function effectivePrinter(p: PrinterSettings | null, ref: Reference): PrinterSettings | null {
  if (!p?.source) return p;
  const c = ref.printers.find((x) => x.id === p.source);
  if (!c) return p;
  const from = fromStarChefPrinter(c);
  if (!from.target || (from.connection === "serial" && !validPort(from.target))) return p;
  return { ...p, ...from };
}

/** Para a tela: o equipamento escolhido ainda existe no cadastro? */
export function sourceMissing(source: string | undefined, list: { id: string }[]): boolean {
  return !!source && !list.some((x) => x.id === source);
}
