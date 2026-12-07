import assert from "node:assert/strict";
import { test } from "node:test";

import type { ApiClient } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { approveSession, cashDetail, closeCash, expectedOpening, openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import type { Reference } from "../src/shared/ipc.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const REF = (extra: Partial<Reference> = {}): Reference => ({ printers: [], scales: [], stations: [{ id: "st", name: "Caixa 1" }], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }], ...extra });
const sell = (h: ReturnType<typeof open>, id: string) =>
  completeSale(h, addPayment(addItem(newSale(id), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, `${id}i`), "cash", 650, `${id}p`), "u1");
const pending = (h: ReturnType<typeof open>) => cashDetail(h).history.filter((s) => s.openingPending || s.closingPending);

test("fundo de troco: a abertura confere com o último fechamento deste caixa AQUI, sem rede, e mostra a diferença", () => {
  const h = open(":memory:");
  saveReference(h, REF());
  assert.equal(expectedOpening(h, "st"), null, "primeira abertura: nada a conferir");
  openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  assert.deepEqual(pending(h), [], "primeira abertura não pede autorização");
  closeCash(h, { countedCents: 10000, operatorId: "u1" });
  assert.equal(expectedOpening(h, "st"), 10000, "o contado no fechamento é o fundo esperado");
  const s = openCash(h, { openingCents: 9000, stationId: "st", operatorId: "u1" });
  assert.deepEqual(pending(h).map((x) => [x.openingPending, x.openingDifferenceCents]), [[true, -1000]], "falta R$ 10,00: pede autorização na hora");
  assert.throws(() => sell(h, "v1"), /espera autorização/, "sem caixa aberto de verdade não há venda");
  approveSession(h, { kind: "opening", sessionId: s.id, reason: "troco conferido", operatorId: "u1", manager: true });
  assert.deepEqual(pending(h), []);
  sell(h, "v2");
});

test("fundo de troco: vale o fechamento mais recente, o daqui ou o do StarChef (outro terminal)", () => {
  const h = open(":memory:");
  saveReference(h, REF());
  openCash(h, { openingCents: 5000, stationId: "st", operatorId: "u1" });
  closeCash(h, { countedCents: 5000, operatorId: "u1" });
  // depois, o mesmo caixa abriu e fechou em outro terminal com R$ 80,00 (veio no login / Sincronizar)
  saveReference(h, REF({ stations: [{ id: "st", name: "Caixa 1", lastClose: { at: "2999-01-01T00:00:00Z", cents: 8000 } }] }));
  assert.equal(expectedOpening(h, "st"), 8000);
  saveReference(h, REF({ stations: [{ id: "st", name: "Caixa 1", lastClose: { at: "2000-01-01T00:00:00Z", cents: 8000 } }] }));
  assert.equal(expectedOpening(h, "st"), 5000, "o do StarChef é mais velho: vale o daqui");
  openCash(h, { openingCents: 5000, stationId: "st", operatorId: "u1" });
  assert.deepEqual(pending(h), []);
});

test("fechamento: a margem do restaurante decide se pede autorização; marcado aqui, só o StarChef fechando libera", async () => {
  const h = open(":memory:");
  saveReference(h, REF({ closingToleranceCents: 200 }));
  openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  assert.equal(closeCash(h, { countedCents: 9850, operatorId: "u1" }).divergent, false, "falta de R$ 1,50 dentro da margem de R$ 2,00");
  assert.deepEqual(pending(h), []);
  openCash(h, { openingCents: 9850, stationId: "st", operatorId: "u1" });
  const c = closeCash(h, { countedCents: 9000, operatorId: "u1" });
  assert.deepEqual([c.divergent, c.differenceCents], [true, -850]);
  assert.deepEqual(pending(h).map((x) => [x.closingPending, x.differenceCents]), [[true, -850]], "pendente gravado: sobrevive a reiniciar");
  // a fila ainda não entregou o fechamento: lá o caixa está aberto, e isso não é aprovação
  let status = "open";
  const api = { request: async (_m: string, path: string) => {
    if (path === "/cash-register/open/") return { id: `rc-${Math.random()}`, status: "open" };
    if (path.endsWith("/close/")) { status = "pending_manager_approval"; return { status }; }
    if (path === "/orders/submit/") return { order: { sequence: 1, total: "0.00", payment_status: "paid" } };
    return { status };
  } } as unknown as ApiClient;
  h.raw.prepare("UPDATE sync_outbox SET status='blocked' WHERE event_type='cash.closed'").run(); // segura o fechamento
  h.raw.prepare("UPDATE cash_sessions SET remote_id='rc-x' WHERE remote_note='closing'").run();
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: "u1", restaurantId: "R" }), onChange: () => {} });
  h.raw.prepare("UPDATE sync_outbox SET status='pending' WHERE event_type='cash.closed' AND status='blocked'").run();
  h.raw.prepare("UPDATE sync_outbox SET next_attempt_at='2999-01-01T00:00:00Z' WHERE event_type='cash.closed'").run();
  await sync.run();
  assert.equal(pending(h).length, 1, "continua pedindo: o caixa aberto lá não libera o fechamento com diferença daqui");
});

test("fechar com a abertura pendente: só depois de autorizá-la; e o fechamento não apaga a marcação da abertura que o StarChef ainda espera", () => {
  const h = open(":memory:");
  saveReference(h, REF());
  openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  closeCash(h, { countedCents: 10000, operatorId: "u1" });
  const s = openCash(h, { openingCents: 9000, stationId: "st", operatorId: "u1" });
  assert.throws(() => closeCash(h, { countedCents: 9000, operatorId: "u1" }), /autorize antes de fechar/);
  approveSession(h, { kind: "opening", sessionId: s.id, reason: "troco conferido", operatorId: "u1", manager: true });
  // autorizada aqui, ainda 'pending' até o StarChef receber: as vendas do turno seguem esperando por ela
  const c = closeCash(h, { countedCents: 5000, operatorId: "u1" });
  assert.equal(c.divergent, true);
  assert.equal((h.raw.prepare("SELECT remote_note n FROM cash_sessions WHERE id=?").get(s.id) as { n: string }).n, "pending");
});
