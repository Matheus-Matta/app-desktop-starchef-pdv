/**
 * Volta sozinho à versão anterior quando a nova não consegue abrir. Três aberturas sem confirmação reinstalam a anterior,
 * cujo instalador (já conferido) ficou guardado. Se a nova já mudou o banco, NÃO volta: a antiga recusaria o banco e o
 * caixa ficaria sem nenhuma das duas. Sem Electron: testável.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { LOG } from "./apply.ts";

export type Pending = { from: string; to: string; previous: { file: string; sha256: string } | null; attempts: number; migrated: boolean };
export type Decision = "none" | "count" | "rollback" | "stuck";
export const MAX_ATTEMPTS = 3;

export function decide(p: Pending | null, version: string): Decision {
  if (!p || p.to !== version) return "none"; // não instalou, ou já voltou
  if (p.attempts < MAX_ATTEMPTS) return "count";
  return p.previous && !p.migrated ? "rollback" : "stuck";
}

export class UpdateGuard {
  private readonly dir: string;
  constructor(dir: string) { this.dir = dir; }
  private get file() { return join(this.dir, "pendente.json"); }
  private get blockedFile() { return join(this.dir, "recusada.txt"); }
  private get failedFile() { return join(this.dir, "troca-falhou.txt"); }
  /**
   * A troca para esta versão não terminou (abriu a anterior): ao abrir, ela NÃO é instalada de novo sozinha — era o
   * "abre e fecha" sem fim. Fica no botão, com o aviso. Some quando outra troca começa ou a versão nova abre.
   */
  swapFailed(): string { try { return readFileSync(this.failedFile, "utf8").trim(); } catch { return ""; } }
  private write(path: string, text: string) {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
  }
  read(): Pending | null {
    try {
      const p = JSON.parse(readFileSync(this.file, "utf8")) as Pending;
      return typeof p.to === "string" && Number.isSafeInteger(p.attempts) ? p : null;
    } catch { return null; }
  }
  begin(from: string, to: string, previous: Pending["previous"]) {
    rmSync(this.failedFile, { force: true });
    this.write(this.file, JSON.stringify({ from, to, previous, attempts: 0, migrated: false } satisfies Pending));
  }
  markMigrated() {
    const p = this.read();
    if (p) this.write(this.file, JSON.stringify({ ...p, migrated: true }));
  }
  /** A versão abriu e ficou de pé. */
  confirm() { rmSync(this.file, { force: true }); }
  /**
   * O app fechou normalmente (ou passou de pé dos primeiros segundos). Só confirma a versão que abriu: se ESTA versão
   * acabou de entregar a troca para outra, o pendente fica — sem ele a troca que falhasse não era percebida e o app
   * tentava de novo a cada abertura, sem dizer por quê.
   */
  settle(version: string) {
    const p = this.read();
    if (p && p.from === version && p.to !== version) return;
    this.confirm();
  }
  /** Última linha "ERRO" do registro da troca (o motivo de não ter atualizado), sem a data. */
  lastError(): string {
    try {
      const line = readFileSync(join(this.dir, LOG), "utf8").split("\n").filter((l) => l.includes("ERRO:")).at(-1) ?? "";
      return line.slice(line.indexOf("ERRO:") + 5).trim();
    } catch { return ""; }
  }
  /** Versão que já voltou atrás: não é instalada de novo sozinha. */
  blocked(): string { try { return readFileSync(this.blockedFile, "utf8").trim(); } catch { return ""; } }

  /** Na abertura. Devolve o instalador da versão anterior quando é hora de voltar. */
  boot(version: string): string | null {
    const p = this.read(), d = decide(p, version);
    if (d === "none") {
      // Havia troca pendente e abriu outra versão: a troca não terminou.
      if (p && p.from === version) this.write(this.failedFile, p.to);
      if (p) this.confirm();
      return null;
    }
    rmSync(this.failedFile, { force: true }); // abriu a versão nova
    if (d === "count") {
      this.write(this.file, JSON.stringify({ ...p!, attempts: p!.attempts + 1 }));
      return null;
    }
    if (d === "stuck") return null;
    const { file, sha256 } = p!.previous!;
    if (!existsSync(file) || createHash("sha256").update(readFileSync(file)).digest("hex") !== sha256) return null;
    this.write(this.blockedFile, p!.to);
    this.confirm();
    return file;
  }
}
