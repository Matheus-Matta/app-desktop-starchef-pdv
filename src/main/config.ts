/** Preferências e identidade desta instalação. Dados operacionais ficam no SQLite da loja; segredos, no cofre. */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { app } from "electron";

import { type AppConfig, DEFAULT_CONFIG } from "../shared/ipc.ts";
import { apiUrlProblem } from "./backend/api.ts";

type Stored = AppConfig & { installationId: string };
const file = () => join(app.getPath("userData"), "config.json");
let cache: Stored | null = null;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Valida cada campo: o patch vem do renderer e o arquivo pode ter sido editado. */
function sanitize(raw: Partial<Stored>): AppConfig {
  const url = typeof raw.apiUrl === "string" && apiUrlProblem(raw.apiUrl) === null ? raw.apiUrl : DEFAULT_CONFIG.apiUrl;
  const local = typeof raw.localServer === "string" && apiUrlProblem(raw.localServer) === null ? raw.localServer : undefined;
  return { theme: raw.theme === "dark" ? "dark" : "light", apiUrl: url, ...(local ? { localServer: local } : {}), background: raw.background !== false };
}

/** O endereço que o StarChef informou: só sugestão, e só se for aceitável. */
export function saveLocalServer(url: string) {
  const current = load(), next = url && apiUrlProblem(url) === null ? url.replace(/\/+$/, "") : undefined;
  if (next !== current.localServer) save({ ...current, localServer: next });
}

function load(): Stored {
  if (cache) return cache;
  let raw: Partial<Stored> = {};
  try {
    raw = JSON.parse(readFileSync(file(), "utf8")) as Partial<Stored>;
  } catch { /* primeira execução ou arquivo ilegível: padrões */ }
  const known = typeof raw.installationId === "string" && UUID.test(raw.installationId);
  cache = { ...sanitize(raw), installationId: known ? raw.installationId! : randomUUID() };
  if (!known) save(cache);
  return cache;
}

function save(next: Stored) {
  mkdirSync(dirname(file()), { recursive: true });
  writeFileSync(`${file()}.tmp`, JSON.stringify(next, null, 2));
  renameSync(`${file()}.tmp`, file()); // escrita atômica
  cache = next;
}

export function getConfig(): AppConfig {
  const { theme, apiUrl, localServer, background } = load();
  return { theme, apiUrl, ...(localServer ? { localServer } : {}), background: background !== false };
}
export const installationId = () => load().installationId;

/** O servidor só muda fora de sessão: com sessão aberta, o token iria para outro endereço. */
export function setConfig(patch: Partial<AppConfig>, sessionOpen: boolean): AppConfig {
  const current = load();
  const apiUrl = sessionOpen || patch.apiUrl === undefined ? current.apiUrl : patch.apiUrl;
  save({ ...sanitize({ ...current, ...patch, apiUrl, localServer: current.localServer }), installationId: current.installationId });
  return getConfig();
}
