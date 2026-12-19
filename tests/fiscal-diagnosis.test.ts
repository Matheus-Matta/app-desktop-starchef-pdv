import assert from "node:assert/strict";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { oldestOpen } from "../src/main/fiscal/service.ts";

test("F8: a nota mais antiga sem resolver (fila, contingência, recusada, bloqueada), sem as de venda cancelada", () => {
  const h = open(":memory:");
  h.raw.exec("INSERT INTO cash_sessions (id,status,opening_cents,opened_at,terminal_id) VALUES ('c','open',0,'t','t')");
  const sale = h.raw.prepare("INSERT INTO sales (id,number,terminal_id,cash_session_id,status,subtotal_cents,discount_cents,surcharge_cents,total_cents,paid_cents,change_cents,created_at,completed_at) VALUES (?,?,'t','c',?,1,0,0,1,1,0,'t','t')");
  const doc = h.raw.prepare("INSERT INTO fiscal_documents (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,message,attempts,created_at,updated_at) VALUES (?,?,'65','2',50,?,'1','{}',?,'1',?,0,?,?)");
  assert.equal(oldestOpen(h), null);
  sale.run("s1", 1, "cancelled"); doc.run("d1", "s1", 7, "rejected", "x", "2026-12-19T08:00:00Z", "t");
  sale.run("s2", 2, "completed"); doc.run("d2", "s2", 8, "authorized", "", "2026-12-19T08:30:00Z", "t");
  sale.run("s3", 3, "completed"); doc.run("d3", "s3", 9, "contingency", "Sem SEFAZ", "2026-12-19T09:00:00Z", "t");
  sale.run("s4", 4, "completed"); doc.run("d4", "s4", null, "blocked", "NCM", "2026-12-19T10:00:00Z", "t");
  assert.deepEqual(oldestOpen(h), { saleNumber: 3, number: 9, status: "contingency", at: "2026-12-19T09:00:00Z", message: "Sem SEFAZ" });
});
