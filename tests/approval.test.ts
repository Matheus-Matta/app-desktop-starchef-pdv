import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { test } from "node:test";

import type { ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { Grants, verifyDjangoHash } from "../src/main/security/approval.ts";
import { openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, cancelItem, newSale, parseSale, setDiscount, totals } from "../src/shared/sale.ts";

/** Mesmo formato que o Django grava em `cash_action_password`. */
const django = (password: string, salt = "abcSalt123", n = 1000) => `pbkdf2_sha256$${n}$${salt}$${pbkdf2Sync(password, salt, n, 32, "sha256").toString("base64")}`;

test("senha do restaurante: confere o hash do Django sem rede; errada, vazia ou formato estranho não passa", async () => {
  const hash = django("1234");
  assert.equal(await verifyDjangoHash("1234", hash), true);
  assert.deepEqual(await Promise.all(["4321", "", "1234 "].map((p) => verifyDjangoHash(p, hash))), [false, false, false]);
  assert.equal(await verifyDjangoHash("1234", hash.replace("pbkdf2_sha256", "argon2")), false);
  assert.equal(await verifyDjangoHash("1234", "pbkdf2_sha256$abc$s$x"), false);
  assert.equal(await verifyDjangoHash("1234", ""), false);
});

test("liberação: uso único e presa à operação", () => {
  const g = new Grants();
  const id = g.issue("discount", "1234");
  assert.equal(g.has(id, "cancel-item"), false);
  assert.equal(g.take(id, "cancel-item"), null, "outra operação não usa");
  assert.equal(g.take(id, "discount"), "1234");
  assert.equal(g.take(id, "discount"), null, "segunda vez não vale");
  assert.equal(g.take("inventada", "discount"), null);
});

test("item cancelado guarda o motivo e a liberação viaja na venda até o principal", () => {
  let s = addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i");
  s = cancelItem(s, "i", "  Lançado errado ");
  const back = parseSale(JSON.parse(JSON.stringify({ ...s, approval: "11111111-2222-4333-8444-555555555555" })));
  assert.equal(back.items[0]!.cancelReason, "Lançado errado");
  assert.equal(back.approval, "11111111-2222-4333-8444-555555555555");
  assert.equal(parseSale({ ...s, approval: "<script>" }).approval, undefined);
});

test("desconto de quem não é gerente: só conclui liberado; a senha vai no envio e some depois", async () => {
  const h = open(":memory:");
  saveReference(h, { printers: [], scales: [], stations: [{ id: "st", name: "Caixa" }], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }] });
  openCash(h, { openingCents: 0, stationId: "st", operatorId: "u1" });
  const sale = (id: string) => {
    const s = setDiscount(addItem(newSale(id), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 1000 }, `${id}i`), `${id}i`, 100);
    return addPayment(s, "cash", totals(s).total, `${id}p`);
  };
  assert.throws(() => completeSale(h, sale("a"), "u1", undefined, false), /senha do restaurante/);
  completeSale(h, sale("b"), "u1", undefined, false, true);
  completeSale(h, sale("c"), "u1", undefined, false, true);
  const secrets = new Map([["b", "1234"]]);
  const bodies: Record<string, unknown>[] = [];
  const api = { request: async (_m: string, path: string, body: Record<string, unknown>) => {
    if (path === "/orders/submit/") { bodies.push(body); return { order: { sequence: 1, total: body.expected_total, payment_status: "paid" } }; }
    return { id: "rc1", status: "open" };
  } } as unknown as ApiClient;
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: "u1", restaurantId: "R" }), onChange: () => {},
    secrets: { get: async (id) => secrets.get(id) ?? null, drop: async (id) => { secrets.delete(id); } } });
  await sync.run();
  assert.equal(bodies.length, 1, "a venda sem a senha guardada não é enviada");
  assert.equal(bodies[0]!.cash_password, "1234");
  assert.equal(secrets.size, 0, "a senha some depois de aceita");
  const blocked = h.raw.prepare("SELECT status s, failure_reason r FROM sync_outbox WHERE entity_id='c'").get() as { s: string; r: string };
  assert.equal(blocked.s, "blocked");
  assert.match(blocked.r, /senha do restaurante/);
});
