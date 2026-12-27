/**
 * Desempenho com a loja cheia: as consultas dos caminhos que rodam o tempo todo (leitor, pasta dos XMLs, F8 e F9
 * abertas, bandeja, sugestão de cupom) não podem percorrer uma tabela que cresce para sempre. Numa loja de um ano
 * (58 mil vendas, 58 mil notas) cada uma dessas varreduras segurava o processo principal de 0,4 s a 1,7 s — com o caixa
 * vendendo. Tempo depende do PC; o plano do SQLite, não: é ele que este teste confere, consulta por consulta.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { addItem, addPayment, newSale } from "../src/shared/sale.ts";
import { findProduct } from "../src/main/backend/catalog.ts";
import { MIGRATIONS } from "../src/main/database/migrations.ts";
import { open, schemaVersion, type Handle } from "../src/main/database/index.ts";
import * as D from "../src/main/fiscal/documents.ts";
import { folderState, setFolder, syncFolder } from "../src/main/fiscal/folder.ts";
import { cashDetail, openCash } from "../src/main/services/cash.ts";
import { recentSales } from "../src/main/services/cancel.ts";
import { suggestCoupons } from "../src/main/services/coupons.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";

/** As que crescem com a loja (as da rede da loja e a fila da cozinha são limpas sozinhas). */
const BIG = new Set(["sales", "sale_items", "payments", "fiscal_documents", "sync_outbox", "audit_logs", "cash_movements", "products", "tef_transactions"]);

function store(sales = 30): Handle {
  const h = open(":memory:");
  const prod = h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES (?,?,?,?,?,'UN',500,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')");
  for (let i = 0; i < 50; i++) prod.run(`p${i}`, String(i + 1), i % 2 ? String(7890000000000 + i) : "", `Produto ${i}`, `produto ${i} ${i + 1}`);
  openCash(h, { openingCents: 0, operatorId: "u1" });
  const doc = h.raw.prepare(`INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,xml,message,attempts,issued_at,created_at,updated_at)
    VALUES (?,?,'65','2',1,?,'1','{}',?,'1',?,'<x/>','',0,?,?,?)`);
  for (let i = 0; i < sales; i++) {
    let s = newSale(`v${i}`);
    s = addItem(s, { productId: "p1", code: "2", description: "Produto 1", unit: "UN", unitCents: 500 }, `v${i}-i`);
    completeSale(h, addPayment(s, "cash", 500, `v${i}-p`), "u1");
    const at = new Date(2026, 10, 1 + (i % 28)).toISOString();
    doc.run(`d${i}`, s.id, i + 1, i % 5 ? "authorized" : "rejected", String(i + 1).padStart(44, "0"), at, at, at);
  }
  return h;
}

/** O mesmo banco, anotando cada SQL que a função pedir. */
function traced(h: Handle): { h: Handle; seen: Set<string> } {
  const seen = new Set<string>();
  const raw = new Proxy(h.raw, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => { seen.add(sql); return target.prepare(sql); };
      return Reflect.get(target, prop, target);
    },
  });
  return { h: { ...h, raw }, seen };
}

/** As varreduras de tabela que cresce no plano da consulta (`sorted`: também a ordenação de tudo para mostrar uma página). */
function scans(h: Handle, sql: string, sorted = false): string[] {
  const bare = sql.replace(/'[^']*'/g, "''");
  const names = [...new Set([...bare.matchAll(/[@:$]([A-Za-z_]\w*)/g)].map((m) => m[1]!))];
  const args = names.length ? [Object.fromEntries(names.map((k) => [k, null]))] : Array((bare.match(/\?/g) ?? []).length).fill(null);
  const plan = (h.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((p) => p.detail);
  return plan.filter((d) => {
    const m = /^SCAN (\w+)(?: AS \w+)?(.*)$/.exec(d);
    if (m && BIG.has(m[1]!) && !/USING (COVERING )?INDEX/.test(m[2]!)) return true;
    return sorted && /TEMP B-TREE FOR ORDER BY/.test(d);
  });
}

function assertIndexed(h: Handle, what: string, run: (h: Handle) => unknown, sorted = false) {
  const t = traced(h);
  run(t.h);
  assert.ok(t.seen.size > 0, `${what}: nenhuma consulta anotada`);
  for (const sql of t.seen) {
    if (!/^\s*(SELECT|UPDATE|DELETE|WITH)/i.test(sql)) continue;
    assert.deepEqual(scans(h, sql, sorted), [], `${what} percorre tabela que cresce:\n${sql.replace(/\s+/g, " ")}`);
  }
}

test("leitor de código: EAN e código vão pelo índice (antes, cada leitura percorria o cadastro inteiro)", () => {
  const h = store(0);
  assertIndexed(h, "EAN", (x) => assert.equal(findProduct(x, "7890000000001")?.id, "p1"));
  assertIndexed(h, "código", (x) => assert.equal(findProduct(x, "3")?.id, "p2"));
  assert.equal(findProduct(h, "  "), null);
});

test("pasta dos XMLs, a cada 15 s e a cada venda: só as notas que faltam, sem ler o XML de todas", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-desempenho-"));
  try {
    const h = store();
    setFolder(h, join(dir, "XMLs"));
    assertIndexed(h, "cópia dos XMLs", (x) => assert.equal(syncFolder(x), 24));
    assertIndexed(h, "estado da pasta", (x) => assert.equal(folderState(x).pending, 0));
    // nota que muda (autorizada depois, cancelada) volta à lista pelo índice
    h.raw.prepare("UPDATE fiscal_documents SET status='authorized' WHERE id='d0'").run();
    h.raw.prepare("UPDATE fiscal_documents SET status='cancelled', cancel_xml='<c/>' WHERE id='d1'").run();
    assert.equal(folderState(h).pending, 2);
    assert.equal(syncFolder(h), 3);
    assert.equal(folderState(h).pending, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F8 › notas (relida a cada 2 s): contagens das abas e busca pelo número sem percorrer as notas", () => {
  const h = store();
  assertIndexed(h, "F8 emitidas", (x) => {
    const p = D.documentsPage(x, { list: "issued" });
    assert.deepEqual(p.counts, { failed: 6, issued: 24, redo: 6 });
    assert.equal(p.total, 24);
  });
  assertIndexed(h, "F8 com falha", (x) => assert.equal(D.documentsPage(x, { list: "failed" }).items.length, 6));
  assertIndexed(h, "F8 busca", (x) => assert.deepEqual(D.documentsPage(x, { list: "issued", search: "12" }).items.map((d) => d.saleNumber), [12]));
  assertIndexed(h, "aviso fiscal da venda", (x) => assert.equal(D.pendingCount(x), 6));
  assertIndexed(h, "bandeja", (x) => D.sendingCount(x));
  assertIndexed(h, "fila fiscal", (x) => D.due(x, new Date().toISOString()));
});

test("F9 (relida a cada 5 s): pendentes, enviadas e todas sem ordenar a fila inteira para mostrar uma página", () => {
  const h = store();
  h.raw.prepare("UPDATE sync_outbox SET status='sent' WHERE seq % 2 = 0").run();
  const sync = new CommercialSync({ current: () => null, onChange: () => {} });
  for (const filter of ["open", "sent", "all"] as const) {
    assertIndexed(h, `F9 ${filter}`, (x) => {
      const p = sync.page(x, { filter });
      assert.ok(p.items.length > 0, filter);
    }, filter !== "open");
  }
  assert.deepEqual(sync.page(h, { filter: "all", pageSize: 10 }).items.map((i) => i.createdAt), [...sync.page(h, { filter: "all", pageSize: 10 }).items.map((i) => i.createdAt)].sort().reverse());
  assertIndexed(h, "contagem da fila", (x) => sync.counts(x));
});

test("cancelar venda e tela do caixa: as últimas vendas e o turno aberto pelo índice", () => {
  const h = store();
  assertIndexed(h, "últimas vendas", (x) => assert.equal(recentSales(x).length, 30));
  assertIndexed(h, "tela do caixa", (x) => assert.equal(cashDetail(x).sales, 30));
});

test("sugestão de cupom (a cada tecla): filtra pelo texto antes de contar os usos; esgotado continua fora", async () => {
  const h = store(2);
  const coupon = (code: string, remaining: number | null) => ({ code, name: `Promo ${code}`, kind: "percent", value: 10, maxCents: null, minCents: 0, enabled: true,
    startsAt: null, endsAt: null, orderTypes: [], requiresDocument: false, byPerson: false, remaining, uses: remaining ?? 0 });
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('coupons.cache',?,datetime('now'))").run(JSON.stringify([coupon("NATAL", 1), coupon("ANO", 5), coupon("LIVRE", null)]));
  // o único uso que restava do NATAL foi nesta venda, que ainda não chegou ao StarChef
  h.raw.prepare("UPDATE sales SET coupon_code='NATAL' WHERE id='v0'").run();
  const c = { h, api: null, restaurantId: "R" } as unknown as Parameters<typeof suggestCoupons>[0];
  assert.deepEqual((await suggestCoupons(c, "")).map((x) => x.code), ["ANO", "LIVRE"]);
  assert.deepEqual((await suggestCoupons(c, "nat")).map((x) => x.code), []);
  assert.deepEqual((await suggestCoupons(c, "ano")).map((x) => x.code), ["ANO"]);
  const t = traced(h);
  await suggestCoupons({ ...c, h: t.h }, "ano");
  const uses = [...t.seen].filter((sql) => sql.includes("coupon_code"));
  assert.equal(uses.length, 1);
  assert.deepEqual(scans(h, uses[0]!), [], "usos do cupom percorrem as vendas");
});

test("migração 24 num banco com vendas e notas: os índices nascem e nada se perde", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-mig24-")), path = join(dir, "loja.sqlite");
  try {
    const old = open(path, MIGRATIONS.filter((m) => m.version < 24));
    assert.equal(schemaVersion(old.raw), 23);
    openCash(old, { openingCents: 0, operatorId: "u1" });
    for (let i = 0; i < 5; i++) completeSale(old, addPayment(addItem(newSale(`m${i}`), { productId: "p", code: "1", description: "x", unit: "UN", unitCents: 100 }, `m${i}-i`), "cash", 100, `m${i}-p`), "u1");
    old.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,xml,message,attempts,created_at,updated_at) VALUES ('d','m0','65','2',1,1,'1','{}','authorized','1',?,'<x/>','',0,'t','t')").run("1".padStart(44, "0"));
    old.raw.close();
    const h = open(path);
    assert.equal(h.migratedFrom, 23);
    assert.equal(schemaVersion(h.raw), MIGRATIONS.at(-1)!.version);
    const indexes = (h.raw.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map((r) => r.name);
    for (const ix of ["ix_fiscal_xml_todo", "ix_fiscal_open", "ix_sales_cloud_fiscal", "ix_fiscal_number", "ix_sales_number", "ix_sales_coupon", "ix_outbox_type_created"]) assert.ok(indexes.includes(ix), ix);
    assert.match((h.raw.prepare("SELECT sql FROM sqlite_master WHERE name='ix_outbox_entity'").get() as { sql: string }).sql, /status, last_attempt_at/);
    assert.match((h.raw.prepare("SELECT sql FROM sqlite_master WHERE name='ix_outbox_type'").get() as { sql: string }).sql, /event_type, status, last_attempt_at/);
    assert.equal((h.raw.prepare("SELECT count(*) n FROM sales").get() as { n: number }).n, 5);
    assert.equal(D.documentsPage(h, { list: "issued" }).total, 1);
    h.raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("integridade do banco: conferida depois de queda, de migração ou uma vez por dia; abertura normal não percorre o banco", () => {
  const dir = mkdtempSync(join(tmpdir(), "starchef-integridade-")), path = join(dir, "loja.sqlite"), day = 86_400_000, t = Date.UTC(2026, 11, 26, 12);
  const left: Handle[] = [];
  /** Abre e diz se conferiu; `crash`: fica aberta (a sessão "cai" sem fechar). */
  const at = (when: number, crash = false) => { const h = open(path, MIGRATIONS, when); if (crash) left.push(h); else h.raw.close(); return h.checked; };
  try {
    assert.equal(at(t), true, "banco novo: confere");
    assert.equal(at(t + 3_600_000), false, "fechou normalmente há 1 h: não confere");
    assert.equal(at(t + 2 * 3_600_000, true), false, "esta cai");
    assert.equal(at(t + 3 * 3_600_000), true, "a sessão anterior não fechou: confere");
    assert.equal(at(t + 3 * 3_600_000 + day - 1), false);
    assert.equal(at(t + 3 * 3_600_000 + day), true, "um dia depois da última conferência: confere");
    assert.equal(at(t), true, "relógio voltou para trás: confere");
    // banco estragado continua sendo recusado quando a conferência roda (aqui: depois de uma queda)
    for (const h of left.splice(0)) h.raw.close();
    const bytes = readFileSync(path);
    writeFileSync(path, Buffer.concat([bytes.subarray(0, 8192), Buffer.alloc(4096, 0x41), bytes.subarray(12288)]));
    writeFileSync(`${path}.aberto`, "1");
    assert.throws(() => open(path, MIGRATIONS, t + 10 * day), /corrompido|malformed|not a database/i);
  } finally {
    for (const h of left) h.raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rede da loja, a cada 2 s: publicar os lançamentos não percorre todos os de comanda já feitos", async () => {
  const { captureOwn } = await import("../src/main/lan/store.ts");
  const { generateKeyPairSync } = await import("node:crypto");
  const h = store(3);
  const me = { id: "caixa-a", key: generateKeyPairSync("ed25519").privateKey };
  const ins = h.raw.prepare("INSERT INTO sync_outbox (id,seq,event_type,event_version,entity_type,entity_id,store_id,terminal_id,operator_id,payload,status,attempts,created_at,priority) VALUES (?,?,'command.items',1,'command','c1','R','T','u1','{}','sent',1,?,0)");
  for (let i = 0; i < 20; i++) ins.run(`antigo-${i}`, 1000 + i, new Date(Date.now() - (30 + i) * 86_400_000).toISOString());
  assertIndexed(h, "captureOwn", (x) => captureOwn(x, me));
  // pelo tipo sozinho (ix_outbox_type) o plano não "percorre", mas lê todos os lançamentos de comanda da história
  const t = traced(h);
  captureOwn(t.h, me);
  const sql = [...t.seen].find((q) => q.includes("command.items"))!;
  const plan = (h.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(new Date().toISOString()) as { detail: string }[]).map((p) => p.detail).join(" ; ");
  assert.match(plan, /ix_outbox_type_created \(event_type=\? AND created_at>\?\)/, plan);
});

test("comandas sem internet: o cartão reusado todo dia não relê os lançamentos já trazidos pela cópia", async () => {
  const { listCommands } = await import("../src/main/services/commands.ts");
  const { OfflineError } = await import("../src/main/backend/api.ts");
  const h = store(3);
  const day = 86_400_000, at = new Date(Date.now() - day).toISOString();
  h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('commands.cache',?,?)").run(JSON.stringify([{ id: "c1", number: "1", code: "1", items: [], at }]), at);
  const ins = h.raw.prepare("INSERT INTO sync_outbox (id,seq,event_type,event_version,entity_type,entity_id,store_id,terminal_id,operator_id,payload,status,attempts,last_attempt_at,created_at,priority) VALUES (?,?,'command.items',1,'command','c1','R','T','u1',?,?,1,?,?,0)");
  const item = (id: string) => JSON.stringify({ item: { id, productId: "p", description: "x", unit: "UN", qtyMilli: 1000, unitCents: 100, note: "" } });
  for (let i = 0; i < 30; i++) { const t = new Date(Date.now() - (2 + i) * day).toISOString(); ins.run(`velho-${i}`, 2000 + i, item(`velho-${i}`), "sent", t, t); }
  const now = new Date().toISOString();
  ins.run("depois", 3000, item("depois"), "sent", now, now);
  ins.run("na-fila", 3001, item("na-fila"), "pending", null, now);
  const c = { h, api: { request: async () => { throw new OfflineError("x"); } }, operatorId: "u1", restaurantId: "R" } as never;
  const t = traced(h);
  const [card] = await listCommands({ ...(c as object), h: t.h } as never, {});
  assert.equal(card!.items, 2); // o enviado depois da cópia e o da fila; os de antes a cópia já trazia
  const sql = [...t.seen].find((q) => q.includes("'command.items'") && q.includes("UNION ALL"))!;
  const plan = (h.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("c1", "c1", at) as { detail: string }[]).map((p) => p.detail).join(" ; ");
  assert.match(plan, /ix_outbox_entity \(entity_id=\? AND event_type=\? AND status=\? AND last_attempt_at>\?\)/, plan);
  // o cobrado neste caixa (vendas com comanda): só as da fila e as enviadas nos últimos dias
  const sold = [...t.seen].find((q) => q.includes("'sale.completed'") && q.includes("UNION ALL"))!;
  const soldPlan = (h.raw.prepare(`EXPLAIN QUERY PLAN ${sold}`).all(at) as { detail: string }[]).map((p) => p.detail).join(" ; ");
  assert.match(soldPlan, /ix_outbox_type \(event_type=\? AND status=\? AND last_attempt_at>\?\)/, soldPlan);
});

test("pedido de mesa e item repassado na venda: as buscas na fila não leem todos os lançamentos da história", () => {
  // Com um ano de loja (550 mil linhas na fila): a espera do pedido de mesa lia a fila inteira (330 ms) e cada item de
  // colega cobrado na venda, todos os lançamentos de comanda (520 ms, dentro da transação). O SQL vem do próprio código.
  const h = store(3);
  const src = (f: string) => readFileSync(join(import.meta.dirname, "..", f), "utf8");
  const plan = (sql: string, args: unknown[]) => (h.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((p) => p.detail).join(" ; ");
  const table = src("src/main/sync/commercial.ts").match(/`(SELECT s\.status st FROM sync_outbox s WHERE s\.seq[^`]*)`/)![1]!;
  const t = plan(table, [1, "e", "t", "t", "t"]);
  assert.match(t, /ix_outbox_seq_status \(status=\? AND seq<\?\)/, t);
  assert.doesNotMatch(t, /ix_outbox_type \(event_type=\?\)/, t);
  const item = [...src("src/main/services/sales.ts").matchAll(/"(SELECT 1 FROM sync_outbox WHERE [^"]*\$\.item\.id[^"]*)"/g)].map((m) => m[1]!);
  assert.equal(item.length, 2, "na comanda e na última semana");
  assert.match(plan(item[0]!, ["c", "i"]), /ix_outbox_entity \(entity_id=\? AND event_type=\?/);
  assert.match(plan(item[1]!, ["2026-01-01", "i"]), /ix_outbox_type_created \(event_type=\? AND created_at>\?\)/);
});
