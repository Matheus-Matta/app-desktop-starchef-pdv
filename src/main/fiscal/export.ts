/** XMLs de um mês numa pasta, para o contador. Só leitura do banco; arquivo existente e diferente não é sobrescrito. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Handle } from "../database/index.ts";
import { DomainError } from "../services/common.ts";

type Row = { access_key: string; xml: string | null; status: string; cancel_protocol: string | null; cancel_xml: string | null; number: number; series: number };

export function exportXml(h: Handle, month: unknown, dir: string): { files: number; cancelled: number; missing: number } {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month ?? ""));
  if (!m) throw new DomainError("Mês inválido.");
  const from = new Date(Number(m[1]), Number(m[2]) - 1, 1), to = new Date(Number(m[1]), Number(m[2]), 1);
  const rows = h.raw.prepare("SELECT access_key, xml, status, cancel_protocol, cancel_xml, number, series FROM fiscal_documents WHERE status IN ('authorized','contingency','cancelled') AND access_key IS NOT NULL AND issued_at >= ? AND issued_at < ? ORDER BY series, number")
    .all(from.toISOString(), to.toISOString()) as Row[];
  const list = ["serie;numero;situacao;chave;protocolo_cancelamento;arquivo"];
  const out = { files: 0, cancelled: 0, missing: 0 };
  const put = (name: string, xml: string) => {
    const file = join(dir, name);
    if (existsSync(file) && readFileSync(file, "utf8") !== xml) throw new DomainError(`Já existe outro conteúdo em ${name}. Escolha uma pasta vazia.`);
    writeFileSync(file, xml, "utf8");
    out.files++;
  };
  const voids = h.raw.prepare("SELECT environment e, series s, first f, last l, protocol p, xml FROM fiscal_voids WHERE status='done' AND created_at >= ? AND created_at < ?").all(from.toISOString(), to.toISOString()) as { e: string; s: number; f: number; l: number; p: string | null; xml: string | null }[];
  for (const v of voids) {
    const name = `inutilizacao-${v.e}-${v.s}-${v.f}-${v.l}.xml`;
    if (v.xml) put(name, v.xml);
    list.push([v.s, v.f === v.l ? v.f : `${v.f} a ${v.l}`, "inutilizada", "", v.p ?? "", v.xml ? name : "SEM XML"].join(";"));
  }
  for (const r of rows) {
    if (!/^[0-9A-Z]{44}$/.test(r.access_key)) continue; // vira nome de arquivo
    const name = r.status === "contingency" ? `${r.access_key}-pendente.xml` : `${r.access_key}-nfe.xml`;
    if (r.status === "cancelled") out.cancelled++;
    if (r.xml) put(name, r.xml);
    else out.missing++;
    if (r.cancel_xml) put(`${r.access_key}-canc.xml`, r.cancel_xml);
    list.push([r.series, r.number, r.status === "authorized" ? "autorizada" : r.status === "cancelled" ? "cancelada" : "contingencia", r.access_key, r.cancel_protocol ?? "", r.xml ? name : "SEM XML"].join(";"));
  }
  if (rows.length === 0 && voids.length === 0) throw new DomainError("Nenhuma nota emitida neste mês.");
  writeFileSync(join(dir, `notas-${m[0]}.csv`), `${list.join("\r\n")}\r\n`, "utf8");
  return out;
}
