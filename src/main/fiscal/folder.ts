/**
 * Cópia automática dos XMLs numa pasta escolhida neste PC: `<pasta>\MMAAAA\<dia>\` (ex.: `XMLs\112026\26\`), pela data
 * de emissão no horário do PC. O banco continua sendo a fonte; a pasta é espelho. O que já foi gravado fica marcado
 * (`xml_saved`); a nota em contingência é trocada pela autorizada (mesmo nome) e o cancelamento entra ao lado.
 * Pasta fora do ar (pendrive, rede): nada se perde, tenta de novo no próximo ciclo.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Handle } from "../database/index.ts";
import { nowIso } from "../services/common.ts";

const KEY = "fiscal.xmlFolder";

export function getFolder(h: Handle): string | null {
  const r = h.raw.prepare("SELECT value FROM settings WHERE key=?").get(KEY) as { value: string } | undefined;
  return r ? (JSON.parse(r.value) as string) : null;
}

/** Trocar de pasta grava tudo de novo na nova. */
export function setFolder(h: Handle, path: string | null) {
  h.raw.transaction(() => {
    if (path === null) h.raw.prepare("DELETE FROM settings WHERE key=?").run(KEY);
    else h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(KEY, JSON.stringify(path), nowIso());
    h.raw.prepare("UPDATE fiscal_documents SET xml_saved=NULL WHERE xml_saved IS NOT NULL").run();
    h.raw.prepare("UPDATE fiscal_voids SET xml_saved=NULL WHERE xml_saved IS NOT NULL").run();
  })();
}

/** `MMAAAA\dia` da data, no horário deste PC. */
export function dayDir(iso: string): string {
  const d = new Date(iso);
  return join(`${String(d.getMonth() + 1).padStart(2, "0")}${d.getFullYear()}`, String(d.getDate()));
}

function put(dir: string, name: string, xml: string) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(`${file}.tmp`, xml, "utf8");
  renameSync(`${file}.tmp`, file);
}

type Doc = { id: string; access_key: string; status: string; xml: string | null; cancel_xml: string | null; issued_at: string | null; created_at: string; xml_saved: string | null };
/**
 * O que já está na pasta, com a chave do arquivo gravado: a contingência descartada (a normal foi autorizada depois, com
 * outra chave) sai da pasta — senão o contador recebia o XML de uma nota que não existe.
 */
const STATE = "status || ':' || (cancel_xml IS NOT NULL) || ':' || (xml IS NOT NULL) || ':' || access_key";
// A mesma condição do índice parcial ix_fiscal_xml_todo (migração 24): só com ela igual o índice vale.
const WANTED = `access_key IS NOT NULL AND status IN ('authorized','contingency','cancelled') AND coalesce(xml_saved,'') <> ${STATE}`;

export type FolderState = { path: string | null; pending: number; error: string | null };
let lastError: string | null = null;

/** Grava o que falta. Devolve quantos arquivos saíram; erro fica guardado para a tela. */
export function syncFolder(h: Handle): number {
  const root = getFolder(h);
  if (!root) return 0;
  let files = 0;
  try {
    const docs = h.raw.prepare(`SELECT id, access_key, status, xml, cancel_xml, issued_at, created_at, xml_saved FROM fiscal_documents INDEXED BY ix_fiscal_xml_todo WHERE ${WANTED} LIMIT 500`).all() as Doc[];
    for (const d of docs) {
      if (!/^[0-9A-Z]{44}$/.test(d.access_key)) continue; // vira nome de arquivo
      const dir = join(root, dayDir(d.issued_at ?? d.created_at));
      const before = d.xml_saved?.split(":")[3];
      if (before && before !== d.access_key && /^[0-9A-Z]{44}$/.test(before)) rmSync(join(dir, `${before}-nfe.xml`), { force: true });
      if (d.xml) { put(dir, `${d.access_key}-nfe.xml`, d.xml); files++; }
      if (d.cancel_xml) { put(dir, `${d.access_key}-canc.xml`, d.cancel_xml); files++; }
      h.raw.prepare(`UPDATE fiscal_documents SET xml_saved=${STATE} WHERE id=?`).run(d.id);
    }
    const voids = h.raw.prepare("SELECT id, environment e, series s, first f, last l, xml, created_at FROM fiscal_voids WHERE status='done' AND xml IS NOT NULL AND xml_saved IS NULL LIMIT 200").all() as { id: string; e: string; s: number; f: number; l: number; xml: string; created_at: string }[];
    for (const v of voids) {
      put(join(root, dayDir(v.created_at)), `inutilizacao-${v.e}-${v.s}-${v.f}-${v.l}.xml`, v.xml);
      files++;
      h.raw.prepare("UPDATE fiscal_voids SET xml_saved=1 WHERE id=?").run(v.id);
    }
    lastError = null;
  } catch (e) {
    const code = (e as { code?: string }).code;
    lastError = code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EBUSY"
      ? `Não deu para gravar na pasta dos XMLs (${root}). Confira se ela existe e está acessível; tento de novo sozinho.`
      : `Erro ao gravar os XMLs na pasta: ${e instanceof Error ? e.message : "desconhecido"}`;
  }
  return files;
}

export function folderState(h: Handle): FolderState {
  const path = getFolder(h);
  if (!path) return { path: null, pending: 0, error: null };
  const n = (h.raw.prepare(`SELECT count(*) n FROM fiscal_documents INDEXED BY ix_fiscal_xml_todo WHERE ${WANTED} AND xml IS NOT NULL`).get() as { n: number }).n
    + (h.raw.prepare("SELECT count(*) n FROM fiscal_voids WHERE status='done' AND xml IS NOT NULL AND xml_saved IS NULL").get() as { n: number }).n;
  return { path, pending: n, error: lastError };
}
