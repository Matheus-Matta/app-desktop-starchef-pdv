import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

import { open } from "../src/main/database/index.ts";
import { dailyBackup, KEEP, prune } from "../src/main/database/maintenance.ts";
import { exportXml } from "../src/main/fiscal/export.ts";
import { SerialReader } from "../src/main/hardware/reader.ts";
import { closeCash, openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { parseBarcodeSettings } from "../src/shared/barcode.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const DAY = 86_400_000, tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
function store(close = true) {
  const dir = mkdtempSync(join(tmpdir(), "starchef-man-")), h = open(join(dir, "s.sqlite"));
  openCash(h, { openingCents: 0, stationId: "x", operatorId: "u" });
  completeSale(h, addPayment(addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i"), "cash", 650, "pg"), "u");
  if (close) closeCash(h, { countedCents: 650, operatorId: "u" });
  return { dir, h, end: () => { h.raw.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const bodies = (h: ReturnType<typeof open>) => (h.raw.prepare("SELECT payload p FROM sync_outbox ORDER BY seq").all() as { p: string }[]).filter((r) => r.p === "{}").length;

test("retenção: só corpo de evento antigo e confirmado; venda e auditoria ficam", () => {
  const s = store(), n = (t: string) => (s.h.raw.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n, before = [n("sales"), n("sale_items"), n("payments"), n("audit_logs"), n("sync_outbox")];
  const later = Date.now() + (KEEP.outboxDays + 1) * DAY;
  assert.equal(prune(s.h, later).events, 0, "não confirmado não sai");
  s.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  assert.equal(prune(s.h).events, 0, "recente não sai");
  assert.equal(prune(s.h, later).events, 3);
  assert.deepEqual([n("sales"), n("sale_items"), n("payments"), n("audit_logs"), n("sync_outbox")], before);
  assert.equal(bodies(s.h), 3);
  s.end();
});

test("retenção: caixa aberto não perde nada; pendência parada segura só o que é dela", () => {
  const s = store(false), later = Date.now() + 400 * DAY;
  s.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  assert.equal(prune(s.h, later).events, 0);
  s.end();
  const t = store();
  t.h.raw.prepare("UPDATE sync_outbox SET status='sent'").run();
  t.h.raw.prepare("UPDATE sync_outbox SET status='blocked' WHERE event_type='sale.completed'").run();
  const sale = (t.h.raw.prepare("SELECT entity_id e FROM sync_outbox WHERE event_type='sale.completed'").get() as { e: string }).e;
  // outro evento já enviado da MESMA venda (a nota dela, por exemplo) também fica
  t.h.raw.prepare("INSERT INTO sync_outbox (id, seq, event_type, entity_type, entity_id, terminal_id, payload, status, created_at) SELECT 'mesma', (SELECT max(seq)+1 FROM sync_outbox), 'fiscal_document.updated', entity_type, entity_id, terminal_id, '{\"x\":1}', 'sent', created_at FROM sync_outbox WHERE entity_id=? LIMIT 1").run(sale);
  assert.equal(prune(t.h, later).events, 2, "a abertura e o fechamento do caixa saem");
  assert.deepEqual((t.h.raw.prepare("SELECT payload p FROM sync_outbox WHERE entity_id=? ORDER BY seq").all(sale) as { p: string }[]).map((r) => r.p === "{}"), [false, false], "a venda parada e o resto dela ficam");
  t.end();
});

test("cópia diária: uma por dia, abre íntegra com os dados, mantém só as últimas; as anteriores à de hoje ficam compactadas", async () => {
  const s = store(), dir = join(s.dir, "backups");
  for (let i = 1; i <= KEEP.daily + 3; i++) assert.ok(await dailyBackup(s.h, new Date(2026, 0, i)));
  assert.equal(await dailyBackup(s.h, new Date(2026, 0, KEEP.daily + 3)), null);
  const files = readdirSync(dir).sort();
  assert.equal(files.length, KEEP.daily);
  assert.equal(files.at(-1), "diario-2026-01-10.sqlite", "a de hoje: banco pronto para abrir");
  assert.deepEqual(files.slice(0, -1), Array.from({ length: KEEP.daily - 1 }, (_, i) => `diario-2026-01-${String(i + 4).padStart(2, "0")}.sqlite.gz`), "as anteriores: compactadas");
  const plain = statSync(join(dir, files.at(-1)!)).size;
  assert.ok(statSync(join(dir, files[0]!)).size < plain / 2, "a compactada ocupa bem menos");
  const copy = open(join(dir, files.at(-1)!));
  assert.equal((copy.raw.prepare("SELECT count(*) n FROM sales").get() as { n: number }).n, 1);
  copy.raw.close();
  // a compactada, descompactada, é o mesmo banco íntegro
  writeFileSync(join(s.dir, "volta.sqlite"), gunzipSync(readFileSync(join(dir, files[0]!))));
  const back = open(join(s.dir, "volta.sqlite"));
  assert.equal((back.raw.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  assert.equal((back.raw.prepare("SELECT count(*) n FROM sales").get() as { n: number }).n, 1);
  back.raw.close();
  s.end();
});

test("exporta os XMLs do mês, com contingência e cancelada identificadas; nunca sobrescreve outro conteúdo", () => {
  const s = store(), out = join(s.dir, "out"), key = (n: number) => String(n).padStart(44, "3");
  mkdirSync(out);
  const ins = s.h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,xml,message,attempts,issued_at,created_at,updated_at,cancel_protocol) VALUES (?,?,'65','2',1,?,'1','{}',?,'1',?,?,'',0,?,'t','t',?)");
  const rows: [string, string, string | null, Date, string | null][] = [["a", "authorized", "<a/>", new Date(2026, 4, 1), null], ["b", "contingency", "<b/>", new Date(2026, 4, 31, 23, 59), null], ["c", "cancelled", "<c/>", new Date(2026, 4, 9), "135"], ["d", "authorized", null, new Date(2026, 4, 9), null], ["e", "authorized", "<e/>", new Date(2026, 5, 1), null], ["f", "rejected", "<f/>", new Date(2026, 4, 9), null]];
  s.h.raw.pragma("foreign_keys = OFF"); // só as notas interessam aqui
  rows.forEach(([id, st, xml, at, p], i) => ins.run(id, "s" + id, i + 1, st, key(i + 1), xml, at.toISOString(), p));
  assert.deepEqual(exportXml(s.h, "2026-05", out), { files: 3, cancelled: 1, missing: 1 });
  assert.deepEqual(readdirSync(out).sort(), [`${key(1)}-nfe.xml`, `${key(2)}-pendente.xml`, `${key(3)}-nfe.xml`, "notas-2026-05.csv"].sort());
  assert.match(readFileSync(join(out, "notas-2026-05.csv"), "utf8"), /cancelada;3+;135[\s\S]*SEM XML/);
  exportXml(s.h, "2026-05", out);
  writeFileSync(join(out, `${key(1)}-nfe.xml`), "outro");
  assert.throws(() => exportXml(s.h, "2026-05", out), /pasta vazia/);
  for (const bad of ["2026-13", "../x", null]) assert.throws(() => exportXml(s.h, bad, out), /Mês/);
  assert.throws(() => exportXml(s.h, "2020-01", out), /Nenhuma/);
  assert.equal(existsSync(join(out, "notas-2020-01.csv")), false);
  s.end();
});

function rig() {
  const b = { ok: true, opens: 0, data: (_: Uint8Array) => {}, close: () => {}, allowed: true };
  const got: string[] = [], blocked: string[] = [];
  const r = new SerialReader({ make: () => ({ open: async (d, c) => { b.opens++; if (!b.ok) throw new Error("x"); b.data = d; b.close = c; }, close: async () => {} }), allowed: () => b.allowed, onCode: (c) => got.push(c), onBlocked: (c) => blocked.push(c), retryMs: 5 });
  return { b, r, got, blocked, send: (s: string) => b.data(Buffer.from(s)) };
}
const S = { port: "COM7", baudRate: 9600 };

test("leitor serial: código partido, sufixos, repetido e sem sufixo", async () => {
  const x = rig();
  await x.r.configure(S);
  x.send("78910"); x.send("00100103\r\n"); x.send("7891000100103\r7891000100103\t");
  assert.deepEqual(x.got, Array(3).fill("7891000100103"));
  x.send("ABC123");
  await tick(150);
  assert.equal(x.got.at(-1), "ABC123");
  x.send("texto qualquer\r\n\x02\r");
  assert.equal(x.got.length, 4);
  await x.r.configure(null);
});

test("leitor serial: com diálogo aberto descarta e avisa; nada entra depois", async () => {
  const x = rig();
  await x.r.configure(S);
  x.b.allowed = false;
  x.send("123456\r");
  x.b.allowed = true;
  await tick(120);
  assert.deepEqual([x.got, x.blocked], [[], ["123456"]]);
  await x.r.configure(null);
});

test("leitor serial: cabo solto reconecta e não junta código pela metade; desligado para de tentar", async () => {
  const x = rig();
  x.b.ok = false;
  await x.r.configure(S);
  assert.equal(x.r.connected, false);
  x.b.ok = true;
  await tick(60);
  assert.equal(x.r.connected, true);
  x.send("789");
  x.b.close();
  await tick(60);
  x.send("456\r");
  assert.deepEqual(x.got, ["456"]);
  await x.r.configure(null);
  const n = x.b.opens;
  x.b.close();
  await tick(60);
  assert.equal(x.b.opens, n);
});

test("configuração do leitor serial é validada", () => {
  assert.deepEqual(parseBarcodeSettings({ reader: S }).reader, S);
  for (const reader of [{ port: "C:\\x", baudRate: 9600 }, { port: "COM1", baudRate: 1 }, {}]) assert.throws(() => parseBarcodeSettings({ reader }), /Leitor/);
});
