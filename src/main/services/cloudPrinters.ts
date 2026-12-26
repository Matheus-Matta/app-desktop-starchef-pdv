/**
 * Impressoras do StarChef editadas pelo PDV (gerente ou administrador): a impressora USB só existe neste PC, e quem está
 * na frente dele é quem sabe o nome dela na lista do Windows. Salvar precisa do StarChef (é o cadastro da loja, usado por
 * todos os terminais); imprimir continua sem internet, com a cópia que cada terminal guarda.
 */
import type { CloudPrinter, CloudPrinterInput, Sector } from "../../shared/ipc.ts";
import { type Ctx, online } from "./commands.ts";
import { DomainError } from "./common.ts";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const int = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : d; };
const rows = (d: unknown) => ((d as { results?: unknown })?.results ?? d) as Obj[];

const toPrinter = (p: Obj): CloudPrinter => {
  const c = str(p.connection_type);
  return {
    id: str(p.id), name: str(p.name), connection: c === "network" || c === "serial" ? c : "windows", driver: str(p.driver_type) === "browser" ? "browser" : "escpos",
    endpoint: str(p.endpoint), host: str(p.host), port: int(p.port, 9100), sectorId: str(p.sector) || null, sectorName: str(p.sector_name),
    autoPrint: p.auto_print === true, active: p.is_active !== false, drawerPin: int(p.cash_drawer_pin, 2) === 5 ? 5 : 2,
    drawerOnMs: int(p.cash_drawer_on_ms, 100), drawerOffMs: int(p.cash_drawer_off_ms, 400), baudRate: int((p.settings as Obj | null)?.baudrate, 9600),
  };
};

/** Todas as impressoras da loja vinculada, também as desligadas (para religar). */
export async function listCloudPrinters(c: Ctx): Promise<CloudPrinter[]> {
  const d = await online(c.api.request("GET", `/printers/?${new URLSearchParams({ restaurant: c.restaurantId, page_size: "100" })}`));
  return (Array.isArray(rows(d)) ? rows(d) : []).filter((p) => p.restaurant === c.restaurantId).map(toPrinter).sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

/** Setores da loja (os mesmos dos produtos): a impressora do setor recebe o cupom dos itens dele. */
export async function listSectors(c: Ctx): Promise<Sector[]> {
  const d = await online(c.api.request("GET", `/tables/sectors/?${new URLSearchParams({ restaurant: c.restaurantId, is_active: "true", page_size: "100" })}`));
  return (Array.isArray(rows(d)) ? rows(d) : []).filter((s) => !s.restaurant || s.restaurant === c.restaurantId).map((s) => ({ id: str(s.id), name: str(s.name) }));
}

const IP = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** Confere aqui o que o StarChef recusaria, para o erro sair em português e no campo certo, antes da rede. */
export function printerBody(raw: CloudPrinterInput, restaurantId: string, settings: Obj = {}): Obj {
  const name = str(raw.name).trim().slice(0, 120);
  if (!name) throw new DomainError("Informe o nome da impressora.");
  const connection = raw.connection === "network" || raw.connection === "serial" ? raw.connection : "windows";
  const endpoint = str(raw.endpoint).trim().slice(0, 255), host = str(raw.host).trim(), port = int(raw.port, 9100);
  if (connection === "windows" && !endpoint) throw new DomainError("Escolha a impressora na lista do Windows.");
  if (connection === "serial" && !/^(COM\d{1,3}|\/dev\/[\w.-]+)$/.test(endpoint)) throw new DomainError("Escolha a porta serial (ex.: COM3).");
  if (connection === "network" && !IP.test(host)) throw new DomainError("Informe o IP da impressora (ex.: 192.168.0.50).");
  if (connection === "network" && (port < 1 || port > 65535)) throw new DomainError("Porta TCP entre 1 e 65535.");
  const on = int(raw.drawerOnMs, 100), off = int(raw.drawerOffMs, 400);
  if (on < 1 || on > 510 || off < 1 || off > 510) throw new DomainError("Pulso da gaveta entre 1 e 510 ms.");
  const baud = int(raw.baudRate, 9600);
  return {
    restaurant: restaurantId, name, connection_type: connection, driver_type: raw.driver === "browser" ? "browser" : "escpos",
    endpoint: connection === "network" ? "" : endpoint, host: connection === "network" ? host : null, port: connection === "network" ? port : 9100,
    sector: typeof raw.sectorId === "string" && raw.sectorId ? raw.sectorId : null, auto_print: raw.autoPrint === true, is_active: raw.active !== false,
    cash_drawer_pin: raw.drawerPin === 5 ? 5 : 2, cash_drawer_on_ms: on, cash_drawer_off_ms: off,
    settings: connection === "serial" ? { ...settings, baudrate: baud } : settings,
  };
}

/** Cria (sem id) ou altera. Devolve como ficou no StarChef. */
export async function saveCloudPrinter(c: Ctx, raw: CloudPrinterInput): Promise<CloudPrinter> {
  const id = typeof raw.id === "string" && /^[0-9a-f-]{32,36}$/i.test(raw.id) ? raw.id : null;
  // As configurações avançadas que o PDV não mostra continuam como estavam.
  const before = id ? ((await online(c.api.request("GET", `/printers/${id}/`))) as Obj) : null;
  if (before && before.restaurant !== c.restaurantId) throw new DomainError("Impressora de outra loja.");
  const body = printerBody(raw, c.restaurantId, (before?.settings as Obj | null) ?? {});
  const saved = (await online(c.api.request(id ? "PATCH" : "POST", id ? `/printers/${id}/` : "/printers/", body))) as Obj;
  return toPrinter({ ...body, ...saved });
}
