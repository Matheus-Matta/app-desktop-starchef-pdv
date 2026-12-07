import assert from "node:assert/strict";
import { test } from "node:test";

import { type ApiClient, ApiError } from "../src/main/backend/api.ts";
import { saveReference } from "../src/main/backend/reference.ts";
import { open } from "../src/main/database/index.ts";
import { cashPaper } from "../src/main/hardware/printers/receipts.ts";
import { cashProof } from "../src/main/security/approval.ts";
import { addMovement, approveSession, cashDetail, cashDocument, closeCash, openCash } from "../src/main/services/cash.ts";
import { completeSale } from "../src/main/services/sales.ts";
import { CommercialSync } from "../src/main/sync/commercial.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const HASH = "pbkdf2_sha256$1000$sal$abc=";
type Call = { method: string; path: string; body: Record<string, unknown> };
function rig(opts: { proof?: boolean; opening?: string } = {}) {
  const h = open(":memory:"), calls: Call[] = [], clock = { t: Date.parse("2026-11-25T15:00:00Z") };
  saveReference(h, { printers: [], scales: [], stations: [{ id: "st", name: "Caixa 1" }], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }, { id: "x", name: "PIX", type: "pix", reference: false }] });
  const b = { status: opts.opening ?? "open" };
  const api = { request: async (method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ method, path, body });
    if (path === "/cash-register/open/") return { id: "rc1", status: b.status };
    if (path.endsWith("/withdrawal/") || path.endsWith("/supply/")) return { id: `rm${calls.length}`, status: "pending" };
    if (path.endsWith("/approve/")) { b.status = b.status === "pending_manager_approval" && !body.movement ? "open" : b.status; return {}; }
    if (path.endsWith("/close/")) { b.status = "pending_manager_approval"; return { id: "rc1", status: b.status }; }
    if (method === "GET" && path === "/cash-register/rc1/") return { id: "rc1", status: b.status };
    if (path === "/orders/submit/") return { order: { sequence: 1, total: body.expected_total, payment_status: "paid" } };
    return {};
  } } as unknown as ApiClient;
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: "u1", restaurantId: "R" }), onChange: () => {}, now: () => clock.t,
    cashProof: (remote, nonce) => (opts.proof === false ? null : cashProof(HASH, remote, nonce)) });
  const run = async () => { for (let i = 0; i < 6; i++) { clock.t += 600_000; await sync.run(); } };
  const status = () => h.raw.prepare("SELECT event_type t, status s, failure_reason r FROM sync_outbox ORDER BY seq").all() as { t: string; s: string; r: string | null }[];
  const cash = openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1", operatorName: "Maria" });
  return { h, b, calls, run, status, cash };
}

test("sangria autorizada aqui: o StarChef recebe a PROVA da senha (nunca a senha) depois da sangria, com o id dela", async () => {
  const r = rig();
  addMovement(r.h, { kind: "withdrawal", amountCents: 3000, reason: "banco", operatorId: "u1", approval: "Depósito do dia" });
  await r.run();
  assert.deepEqual(r.calls.map((c) => c.path), ["/cash-register/open/", "/cash-register/rc1/withdrawal/", "/cash-register/rc1/approve/"]);
  const p = r.h.raw.prepare("SELECT json_extract(payload,'$.nonce') n FROM sync_outbox WHERE event_type='cash.approval'").get() as { n: string };
  assert.deepEqual(r.calls[2]!.body, { reason: "Depósito do dia", movement: "rm2", cash_password_proof: cashProof(HASH, "rc1", p.n), proof_nonce: p.n });
  assert.ok(r.status().every((s) => s.s === "sent"));
  assert.equal(cashDetail(r.h).movements[0]!.approved, true);
});

test("sem a senha do restaurante no terminal: a sangria vai, a autorização fica recusada com o motivo", async () => {
  const r = rig({ proof: false });
  addMovement(r.h, { kind: "supply", amountCents: 500, operatorId: "u1", approval: "troco" });
  await r.run();
  const a = r.status().find((s) => s.t === "cash.approval")!;
  assert.equal(r.status().find((s) => s.t === "cash.supply")!.s, "sent");
  assert.equal(a.s, "blocked");
  assert.match(a.r!, /senha do restaurante/);
});

test("divergência no fechamento: autoriza só se o StarChef ainda espera; justificativa obrigatória e uma vez só", async () => {
  const r = rig();
  const c = closeCash(r.h, { countedCents: 9950, operatorId: "u1" });
  assert.throws(() => approveSession(r.h, { kind: "closing", sessionId: c.id, reason: " " }), /justificativa/);
  approveSession(r.h, { kind: "closing", sessionId: c.id, reason: "Erro de contagem", operatorId: "u1" });
  assert.throws(() => approveSession(r.h, { kind: "closing", sessionId: c.id, reason: "de novo" }), /já foi autorizada/);
  await r.run();
  assert.deepEqual(r.calls.map((x) => `${x.method} ${x.path}`), ["POST /cash-register/open/", "POST /cash-register/rc1/close/", "GET /cash-register/rc1/", "POST /cash-register/rc1/approve/"]);
  // fechou dentro da tolerância lá: nada a autorizar
  const s = rig();
  const d = closeCash(s.h, { countedCents: 9999, operatorId: "u1" });
  approveSession(s.h, { kind: "closing", sessionId: d.id, reason: "centavo" });
  s.b.status = "open";
  await s.run();
  assert.equal(s.calls.some((x) => x.path.endsWith("/approve/")), false, JSON.stringify(s.calls.map((x) => x.path)));
});

test("abertura com diferença: a autorização não espera o que depende da abertura (sem trava); depois a venda vai", async () => {
  const r = rig({ opening: "pending_manager_approval" });
  completeSale(r.h, addPayment(addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i"), "cash", 650, "pg"), "u1");
  addMovement(r.h, { kind: "withdrawal", amountCents: 100, operatorId: "u1" });
  await r.run();
  assert.ok(cashDetail(r.h).openingPending);
  assert.ok(r.status().some((s) => s.s === "pending"), "a venda espera a abertura ser autorizada");
  approveSession(r.h, { kind: "opening", sessionId: r.cash.id, reason: "Troco conferido pelo gerente", operatorId: "u1" });
  await r.run();
  assert.ok(r.status().every((s) => s.s === "sent"), JSON.stringify(r.status()));
  assert.equal(cashDetail(r.h).openingPending, false);
});

test("comprovantes: abertura, sangria autorizada e fechamento saem daqui e a reimpressão pega o último", () => {
  const r = rig();
  addMovement(r.h, { kind: "withdrawal", amountCents: 1000, reason: "primeira", operatorId: "u1" });
  addMovement(r.h, { kind: "withdrawal", amountCents: 2000, reason: "segunda", operatorId: "u1", approval: "Depósito no banco" });
  completeSale(r.h, addPayment(addPayment(addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 3000 }, "i"), "pix", 1000, "p1"), "cash", 2500, "p2"), "u1");
  const station = (id: string | null) => (id === "st" ? "Caixa 1" : "");
  const o = { store: "Burger Palace", terminal: "A1B2C3", columns: 42, now: new Date("2026-11-25T20:00:00Z") };
  const opening = cashPaper(cashDocument(r.h, "opening", undefined, station), o);
  assert.match(opening, /COMPROVANTE DE ABERTURA DE CAIXA[\s\S]*Caixa: Caixa 1[\s\S]*Operador: Maria[\s\S]*Terminal: A1B2C3[\s\S]*Valor inserido \(troco\) +100,00/);
  const last = cashPaper(cashDocument(r.h, "withdrawal", undefined, station), { ...o, copy: true });
  assert.match(last, /SANGRIA[\s\S]*2a VIA[\s\S]*Autorizado por: senha do restaurante[\s\S]*Valor retirado +20,00[\s\S]*Motivo: segunda[\s\S]*Justificativa: Depósito no banco/);
  assert.throws(() => cashDocument(r.h, "closing"), /Nenhum fechamento/);
  const c = closeCash(r.h, { countedCents: 7000, operatorId: "u1" });
  approveSession(r.h, { kind: "closing", sessionId: c.id, reason: "Erro de contagem" });
  const closing = cashPaper(cashDocument(r.h, "closing", c.id, station), o);
  assert.match(closing, /\(-\) Sangrias +30,00[\s\S]*\(=\) Esperado em caixa +90,00[\s\S]*Valor contado +70,00[\s\S]*Diferenca +-20,00[\s\S]*DINHEIRO +20,00[\s\S]*PIX +10,00[\s\S]*Total de vendas +30,00[\s\S]*FECHADO COM DIVERGENCIA[\s\S]*Justificativa: Erro de contagem/);
  assert.ok(closing.split("\n").every((l) => l.length <= 42), "cabe no papel");
  openCash(r.h, { openingCents: 0, stationId: "st", operatorId: "u1" });
  assert.match(cashPaper(cashDocument(r.h, "closing", undefined, station), o), /Valor contado +70,00/, "reimprimir o último fechamento com outro caixa aberto");
  assert.throws(() => cashDocument(r.h, "closing", "outro-terminal"), /Nenhum fechamento/);
});

test("caixa cancelado no StarChef (liberado à força) com vendas na fila: reabre lá com o mesmo troco e tudo vai", async () => {
  const h = open(":memory:"), calls: Call[] = [], clock = { t: Date.parse("2026-11-26T01:00:00Z") };
  saveReference(h, { printers: [], scales: [], stations: [{ id: "st", name: "Caixa 1" }], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }, { id: "x", name: "PIX", type: "pix", reference: false }] });
  const remote: Record<string, string> = {};
  let n = 0;
  const api = { request: async (method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ method, path, body });
    if (path === "/cash-register/open/") { const id = `rc${++n}`; remote[id] = n === 1 ? "pending_manager_approval" : "open"; return { id, status: remote[id] }; }
    const id = path.split("/")[2]!;
    if (method === "GET") return { id, status: remote[id] };
    if (path.endsWith("/close/")) { if (remote[id] !== "open") throw new ApiError(400, "Caixa não está aberto."); remote[id] = "closed"; return { id, status: "closed" }; }
    if (path === "/orders/submit/") { if (remote[String((body.payments as { cash_register: string }[])[0]!.cash_register)] !== "open") throw new ApiError(400, "Caixa fechado."); return { order: { sequence: 1, total: body.expected_total, payment_status: "paid" } }; }
    return {};
  } } as unknown as ApiClient;
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: "u1", restaurantId: "R" }), onChange: () => {}, now: () => clock.t });
  const run = async () => { for (let i = 0; i < 6; i++) { clock.t += 600_000; await sync.run(); } };
  openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  await run();
  remote.rc1 = "cancelled"; // o gerente liberou à força enquanto a abertura esperava aprovação
  h.raw.prepare("UPDATE cash_sessions SET open_approval='Troco conferido'").run(); // autorizada na tela de bloqueio: só então vende
  completeSale(h, addPayment(addItem(newSale("v"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i"), "cash", 650, "pg"), "u1");
  closeCash(h, { countedCents: 10650, operatorId: "u1" });
  await run();
  const st = h.raw.prepare("SELECT event_type t, status s, failure_reason r FROM sync_outbox ORDER BY seq").all() as { t: string; s: string; r: string | null }[];
  assert.ok(st.every((s) => s.s === "sent"), JSON.stringify(st));
  assert.deepEqual(calls.filter((c) => c.path === "/cash-register/open/").map((c) => c.body.opening_amount), ["100.00", "100.00"]);
  assert.equal(remote.rc2, "closed");
  assert.equal((h.raw.prepare("SELECT remote_id r FROM cash_sessions").get() as { r: string }).r, "rc2");
  assert.ok(h.raw.prepare("SELECT 1 FROM audit_logs WHERE action='cash.reopened'").get(), "fica na auditoria");
});

test("dois turnos daqui cancelados lá: o segundo espera o primeiro (autorização + fechamento), sem recusa, e tudo vai", async () => {
  const h = open(":memory:"), calls: Call[] = [], clock = { t: Date.parse("2026-11-26T01:00:00Z") };
  saveReference(h, { printers: [], scales: [], stations: [{ id: "st", name: "Caixa 1" }], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }, { id: "x", name: "PIX", type: "pix", reference: false }] });
  const remote: Record<string, string> = {};
  let n = 0, mode = "open"; // a primeira abertura vale; a REABERTURA lá é que cai em aprovação (abaixo)
  const active = () => Object.keys(remote).find((k) => remote[k] === "open" || remote[k] === "pending_manager_approval");
  const api = { request: async (method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ method, path, body });
    if (path === "/cash-register/open/") {
      if (active()) throw new ApiError(409, "O Caixa 1 já está aberto por Admin StarChef no terminal x desde 26/11/2026 às 13:04.");
      const id = `rc${++n}`; remote[id] = mode; return { id, status: remote[id] };
    }
    if (path.startsWith("/cash-register/current/")) return active() ? { id: active(), status: remote[active()!], cash_station: "st" } : {};
    const id = path.split("/")[2]!;
    if (method === "GET") return { id, status: remote[id] };
    if (path.endsWith("/approve/")) { remote[id] = "open"; return {}; }
    if (path.endsWith("/close/")) { if (remote[id] !== "open") throw new ApiError(400, "Caixa não está aberto."); remote[id] = "closed"; return { id, status: "closed" }; }
    if (path === "/orders/submit/") { if (remote[String((body.payments as { cash_register: string }[])[0]!.cash_register)] !== "open") throw new ApiError(400, "Caixa fechado."); return { order: { sequence: 1, total: body.expected_total, payment_status: "paid" } }; }
    return {};
  } } as unknown as ApiClient;
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: "u1", restaurantId: "R" }), onChange: () => {}, now: () => clock.t, cashProof: (r, nonce) => cashProof(HASH, r, nonce) });
  const run = async () => { for (let i = 0; i < 6; i++) { clock.t += 600_000; await sync.run(); } };
  let k = 0;
  const sell = () => { k++; completeSale(h, addPayment(addItem(newSale(`v${k}`), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, `i${k}`), "cash", 650, `pg${k}`), "u1"); };
  const st = () => h.raw.prepare("SELECT event_type t, status s, failure_reason r FROM sync_outbox ORDER BY seq").all() as { t: string; s: string; r: string | null }[];
  const first = openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  await run();
  sell();
  closeCash(h, { countedCents: 10650, operatorId: "u1" });
  remote.rc1 = "cancelled"; // os dois turnos liberados à força lá (como na loja: o segundo já tinha chegado)
  const second = openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  h.raw.prepare("UPDATE cash_sessions SET remote_id='rc0', remote_note='pending' WHERE id=?").run(second.id);
  h.raw.prepare("UPDATE sync_outbox SET status='sent' WHERE event_type='cash.opened' AND entity_id=?").run(second.id);
  remote.rc0 = "cancelled";
  h.raw.prepare("UPDATE cash_sessions SET open_approval='Troco conferido' WHERE id=?").run(second.id); // autorizada na tela de bloqueio
  sell();
  sell();
  mode = "pending_manager_approval"; // a reabertura do primeiro turno cai em aprovação
  await run();
  assert.ok(st().every((s) => s.s !== "blocked"), `nada recusado: ${JSON.stringify(st())}`);
  assert.ok(st().some((s) => /turno anterior/.test(s.r ?? "")), "o segundo turno explica que espera o anterior");
  assert.ok(cashDetail(h).history.find((s) => s.id === first.id)!.openingPending, "o turno fechado mostra a autorização pendente");
  approveSession(h, { kind: "opening", sessionId: first.id, reason: "Troco conferido", operatorId: "u1" });
  mode = "open";
  await run();
  assert.ok(st().every((s) => s.s === "sent"), JSON.stringify(st()));
  assert.equal(remote.rc2, "closed", "o primeiro turno reaberto foi fechado lá");
  assert.equal(Object.values(remote).filter((s) => s === "open").length, 1, "o segundo turno ficou aberto lá");
});

test("abertura aprovada pelo gerente no StarChef, sem nada na fila: o PDV confere lá e libera o bloqueio", async () => {
  const r = rig({ opening: "pending_manager_approval" });
  await r.run();
  assert.ok(cashDetail(r.h).history[0]!.openingPending, "bloqueia enquanto espera");
  r.b.status = "open";
  await r.run();
  assert.equal(cashDetail(r.h).history[0]!.openingPending, false);
  assert.equal(cashDetail(r.h).openingPending, false);
});

test("loja sem senha do restaurante: a autorização vai só com a observação (o StarChef confere o login)", async () => {
  const r = rig({ opening: "pending_manager_approval", proof: false });
  await r.run();
  approveSession(r.h, { kind: "opening", sessionId: r.cash.id, reason: "Troco conferido", operatorId: "u1", manager: true });
  await r.run();
  const a = r.calls.find((c) => c.path.endsWith("/approve/"))!;
  assert.deepEqual(a.body, { reason: "Troco conferido" });
  assert.ok(r.status().every((s) => s.s === "sent"), JSON.stringify(r.status()));
});

test("fechamento com diferença esperando aprovação lá segura o turno seguinte: o PDV pede a autorização e então tudo vai", async () => {
  const h = open(":memory:"), calls: Call[] = [], clock = { t: Date.parse("2026-11-26T01:00:00Z") };
  saveReference(h, { printers: [], scales: [], stations: [{ id: "st", name: "Caixa 1" }], methods: [{ id: "m", name: "Dinheiro", type: "cash", reference: false }, { id: "x", name: "PIX", type: "pix", reference: false }] });
  const remote: Record<string, { status: string; op: string }> = {};
  let n = 0;
  const active = () => Object.keys(remote).find((k) => remote[k]!.status === "open" || remote[k]!.status === "pending_manager_approval");
  const api = { request: async (method: string, path: string, body: Record<string, unknown>) => {
    calls.push({ method, path, body });
    if (path === "/cash-register/open/") {
      if (active()) throw new ApiError(409, "O Caixa 1 já está aberto por Admin StarChef.");
      const id = `rc${++n}`; remote[id] = { status: "open", op: "" }; return { id, status: "open" };
    }
    if (path.startsWith("/cash-register/current/")) { const a = active(); return a ? { id: a, status: remote[a]!.status, pending_operation: remote[a]!.op, cash_station: "st" } : {}; }
    const id = path.split("/")[2]!;
    if (method === "GET") return { id, status: remote[id]!.status, pending_operation: remote[id]!.op };
    if (path.endsWith("/approve/")) { remote[id] = { status: remote[id]!.op === "closing" ? "closed_with_difference" : "open", op: "" }; return {}; }
    if (path.endsWith("/close/")) { remote[id] = Number(body.actual_amount) === 106.5 ? { status: "closed", op: "" } : { status: "pending_manager_approval", op: "closing" }; return { id, status: remote[id]!.status }; }
    if (path === "/orders/submit/") return { order: { sequence: 1, total: body.expected_total, payment_status: "paid" } };
    return {};
  } } as unknown as ApiClient;
  const sync = new CommercialSync({ current: () => ({ h, api, operatorId: "u1", restaurantId: "R" }), onChange: () => {}, now: () => clock.t });
  const run = async () => { for (let i = 0; i < 6; i++) { clock.t += 600_000; await sync.run(); } };
  const st = () => h.raw.prepare("SELECT event_type t, status s, failure_reason r FROM sync_outbox ORDER BY seq").all() as { t: string; s: string; r: string | null }[];
  const first = openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  completeSale(h, addPayment(addItem(newSale("v1"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i1"), "cash", 650, "p1"), "u1");
  closeCash(h, { countedCents: 10000, operatorId: "u1" }); // faltou R$ 6,50
  openCash(h, { openingCents: 10000, stationId: "st", operatorId: "u1" });
  completeSale(h, addPayment(addItem(newSale("v2"), { productId: "p", code: "1", description: "Cola", unit: "UN", unitCents: 650 }, "i2"), "cash", 650, "p2"), "u1");
  await run();
  assert.ok(st().every((s) => s.s !== "blocked"), JSON.stringify(st()));
  assert.ok(st().some((s) => /fechamento do turno anterior/.test(s.r ?? "")), JSON.stringify(st()));
  const turn = cashDetail(h).history.find((s) => s.id === first.id)!;
  assert.equal(turn.closingPending, true, "o PDV pede a autorização do fechamento");
  assert.equal(turn.openingPending, false);
  // como na loja: o fechamento foi enviado antes desta versão, sem a marca. O turno seguinte descobre pelo StarChef.
  h.raw.prepare("UPDATE cash_sessions SET remote_note=NULL WHERE id=?").run(first.id);
  h.raw.prepare("UPDATE sync_outbox SET next_attempt_at=NULL").run();
  await run();
  assert.equal(cashDetail(h).history.find((s) => s.id === first.id)!.closingPending, true, "descobre pelo caixa ocupado lá");
  approveSession(h, { kind: "closing", sessionId: first.id, reason: "Contagem errada", operatorId: "u1", manager: true });
  assert.equal(cashDetail(h).history.find((s) => s.id === first.id)!.closingPending, false, "libera na hora");
  await run();
  assert.ok(st().every((s) => s.s === "sent"), JSON.stringify(st()));
  assert.equal(remote.rc1!.status, "closed_with_difference");
  assert.equal(remote.rc2!.status, "open");
});
