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
/** O arquivo estava travado ao abrir: a identidade desta execução é provisória e nada vai para o disco. */
let provisional = false;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Valida cada campo: o patch vem do renderer e o arquivo pode ter sido editado. */
function sanitize(raw: Partial<Stored>): AppConfig {
  const url = typeof raw.apiUrl === "string" && apiUrlProblem(raw.apiUrl) === null ? raw.apiUrl : DEFAULT_CONFIG.apiUrl;
  const local = typeof raw.localServer === "string" && apiUrlProblem(raw.localServer) === null ? raw.localServer : undefined;
  return { theme: raw.theme === "dark" ? "dark" : "light", apiUrl: url, ...(local ? { localServer: local } : {}), background: raw.background !== false, ...(raw.gpu === true ? { gpu: true } : {}) };
}

/** O endereço que o StarChef informou: só sugestão, e só se for aceitável. */
export function saveLocalServer(url: string) {
  const current = load(), next = url && apiUrlProblem(url) === null ? url.replace(/\/+$/, "") : undefined;
  if (next !== current.localServer) save({ ...current, localServer: next });
}

/** Cópia do arquivo: a identidade do terminal não pode sumir porque o principal não abriu uma vez. */
const backup = () => join(app.getPath("userData"), "config.backup.json");
type Read = { kind: "ok"; value: Partial<Stored> } | { kind: "missing" | "corrupt" | "locked" };
function readStored(path: string): Read {
  for (let i = 0; i < 3; i++) {
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
      return value && typeof value === "object" ? { kind: "ok", value: value as Partial<Stored> } : { kind: "corrupt" };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      if (e instanceof SyntaxError) return { kind: "corrupt" };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150); // antivírus ou backup segurando o arquivo: tenta de novo
    }
  }
  return { kind: "locked" };
}

function load(): Stored {
  if (cache) return cache;
  const main = readStored(file()), r = main.kind === "ok" ? main : readStored(backup());
  const raw: Partial<Stored> = r.kind === "ok" ? r.value : {};
  const known = typeof raw.installationId === "string" && UUID.test(raw.installationId);
  cache = { ...sanitize(raw), installationId: known ? raw.installationId! : randomUUID() };
  // Identidade nova só com o arquivo ausente ou estragado. Travado: esta execução usa uma provisória e não grava por cima.
  const locked = main.kind === "locked" || r.kind === "locked";
  provisional = !known && locked;
  if ((known && main.kind !== "ok") || (!known && !locked)) {
    try { save(cache); } catch { /* sem gravar agora, a próxima mudança grava */ }
  }
  return cache;
}

function save(next: Stored) {
  if (provisional) { cache = next; return; }
  mkdirSync(dirname(file()), { recursive: true });
  const text = JSON.stringify(next, null, 2);
  writeFileSync(`${file()}.tmp`, text);
  renameSync(`${file()}.tmp`, file()); // escrita atômica
  cache = next;
  try { writeFileSync(`${backup()}.tmp`, text); renameSync(`${backup()}.tmp`, backup()); } catch { /* a cópia é reserva */ }
}

export function getConfig(): AppConfig {
  const { theme, apiUrl, localServer, background, gpu } = load();
  return { theme, apiUrl, ...(localServer ? { localServer } : {}), background: background !== false, ...(gpu === true ? { gpu: true } : {}) };
}
export const installationId = () => load().installationId;
/** Identidade desta execução é provisória (config.json travado ao abrir): não deve ir para o banco da loja. */
export const provisionalIdentity = () => { load(); return provisional; };

/** O servidor só muda fora de sessão: com sessão aberta, o token iria para outro endereço. */
export function setConfig(patch: Partial<AppConfig>, sessionOpen: boolean): AppConfig {
  const current = load();
  // Endereço que não serve: fica o que estava (o padrão é a nuvem, e a loja com servidor próprio trocaria de servidor sem ver).
  const apiUrl = sessionOpen || patch.apiUrl === undefined || apiUrlProblem(patch.apiUrl) !== null ? current.apiUrl : patch.apiUrl;
  const next: Stored = { ...sanitize({ ...current, ...patch, apiUrl, localServer: current.localServer }), installationId: current.installationId };
  // Nada mudou (o login confirma o servidor toda vez): não grava, e um arquivo travado pelo antivírus não impede a entrada.
  if (JSON.stringify(next) !== JSON.stringify(current)) save(next);
  return getConfig();
}
