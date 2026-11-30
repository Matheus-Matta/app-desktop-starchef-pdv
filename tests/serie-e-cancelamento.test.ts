import assert from "node:assert/strict";
import { test } from "node:test";

import type { ApiClient } from "../src/main/backend/api.ts";
import { open } from "../src/main/database/index.ts";
import { syncCancelled } from "../src/main/fiscal/cancelled.ts";
import { reserveNumber, setNextNumber } from "../src/main/fiscal/documents.ts";
import { adoptSeries, fetchTerminalFiscal, serverSeries } from "../src/main/fiscal/kit.ts";

const api = (reply: (path: string) => unknown, seen: string[] = []) =>
  ({ request: async (_m: string, path: string) => { seen.push(path); return reply(path); } }) as unknown as ApiClient;

test("série dada pelo StarChef: pede a que já usa, adota a que vier e abre a numeração dela; StarChef antigo não muda nada", async () => {
  const seen: string[] = [];
  const r = await fetchTerminalFiscal(api(() => ({ csc_id: "0001", csc_token: "T", serie: 3 }), seen), "cfg", 2);
  assert.deepEqual(r, { csc: { id: "0001", token: "T" }, series: 3 });
  assert.equal(seen[0], "/fiscal/config/cfg/desktop-csc/?serie=2");
  assert.deepEqual((await fetchTerminalFiscal(api(() => ({ csc_id: "", csc_token: "" })), "cfg"))!.series, null, "StarChef anterior: sem série");

  const h = open(":memory:");
  h.raw.prepare("INSERT INTO settings VALUES ('fiscal.terminal',?, 't')").run(JSON.stringify({ enabled: true, series: 2, cscId: "1" }));
  setNextNumber(h, "1", 2, 8);
  adoptSeries(h, "1", 3);
  const t = JSON.parse((h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.terminal'").get() as { value: string }).value);
  assert.deepEqual([t.series, t.enabled, serverSeries(h), reserveNumber(h, "1", 3)], [3, true, 3, 1], "série nova começa do 1");
  adoptSeries(h, "1", 2);
  assert.equal(reserveNumber(h, "1", 2), 8, "voltar para uma série já usada aqui não reabre números");
});

test("nota cancelada no StarChef (web ou outro PDV) vira cancelada aqui; sem nota autorizada aqui, nem consulta", async () => {
  const h = open(":memory:");
  const seen: string[] = [];
  const reply = () => ({ results: [
    { access_key: "K1", status: "cancelled", fiscal_payload: { cancelamento: { protocolo: "135260000000099" } } },
    { access_key: "OUTRA", status: "cancelled" },
  ] });
  assert.equal(await syncCancelled(api(reply, seen), h), 0);
  assert.equal(seen.length, 0, "sem nota autorizada: nenhuma chamada");
  const now = new Date().toISOString();
  h.raw.pragma("foreign_keys = OFF"); // a nota avulsa, sem montar a venda
  h.raw.prepare(`INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,message,attempts,created_at,updated_at)
    VALUES ('d1','s1','65','1',2,1,'1','{}','authorized','1','K1','',0,?,?)`).run(now, now);
  assert.equal(await syncCancelled(api(reply, seen), h), 1);
  const d = h.raw.prepare("SELECT status, cancel_protocol, message FROM fiscal_documents WHERE id='d1'").get() as { status: string; cancel_protocol: string; message: string };
  assert.deepEqual([d.status, d.cancel_protocol], ["cancelled", "135260000000099"]);
  assert.match(d.message, /Cancelada no StarChef/);
  assert.match(seen[0]!, /status=cancelled/);
});
