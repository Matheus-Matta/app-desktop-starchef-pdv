import assert from "node:assert/strict";
import { test } from "node:test";

import { appliesTo, enabled, keyOf, resolve, type Screen, SCREEN, SHORTCUTS } from "../src/renderer/src/lib/pdvShortcuts.ts";

const ev = (key: string, m: { c?: boolean; s?: boolean; a?: boolean } = {}) => ({ key, ctrlKey: !!m.c, shiftKey: !!m.s, altKey: !!m.a });

test("cada tecla leva a uma ação só em cada tela, e toda ação do catálogo é alcançável", () => {
  for (const screen of Object.keys(SCREEN) as Screen[]) {
    for (const s of SHORTCUTS.filter((x) => appliesTo(x, screen) && !x.documentedOnly)) {
      const t = s.trigger;
      assert.equal(resolve(ev(t.key, { c: t.control ?? false, s: t.shift ?? false, a: t.alt ?? false }), screen)?.id, s.id, `${screen}: ${s.id}`);
    }
  }
});

test("mapa do pdv_desktop: páginas F1–F8, caixa F10, ajuda F12; F11 fica com a janela", () => {
  assert.deepEqual(["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"].map((k) => resolve(ev(k), "order")?.id ?? null),
    ["go-sale", "go-orders", "go-tables", "go-commands", "go-customers", "go-cash", "go-products", "go-settings", "notifications", "cash-center", null, "help"]);
  assert.deepEqual([resolve(ev("Enter"), "order")?.id, resolve(ev("Enter"), "payment")?.id, resolve(ev("Enter"), "cash"), keyOf("send-to-kitchen")], ["payment", "confirm", null, "Ctrl + E"]);
  assert.deepEqual([resolve(ev("ArrowDown", { s: true }), "order")?.id, resolve(ev("ArrowDown"), "order")?.id, resolve(ev("ArrowDown"), "payment")?.id], ["move-selection-down", "move-selection-down", "next-payment-method"]);
  assert.deepEqual([resolve(ev("G", { c: true, s: true }), "order")?.id, resolve(ev("g", { c: true }), "order")?.id], ["recover", "park"]);
  assert.equal(resolve(ev("/"), "order"), null);
});

test("diálogo aberto fica com o teclado; em campo só função, Ctrl e o declarado; sem item não cobra", () => {
  const c = { screen: "order" as const, hasTextFocus: false, hasModal: false, hasOrder: true };
  const s = (key: string, m = {}) => resolve(ev(key, m), "order")!;
  assert.deepEqual([enabled(s("Enter"), c), enabled(s("Enter"), { ...c, hasOrder: false }), enabled(s("Enter"), { ...c, hasTextFocus: true }), enabled(s("F2"), { ...c, hasTextFocus: true }), enabled(s("d", { c: true }), { ...c, hasTextFocus: true }), enabled(s("+"), { ...c, hasTextFocus: true }), enabled(s("Tab"), { ...c, hasTextFocus: true })],
    [true, false, false, true, true, false, true]);
  assert.ok(SHORTCUTS.every((x) => !enabled(x, { ...c, hasModal: true })));
});

test("pagamento: desconto no item, cupom, taxa de serviço e valores rápidos têm tecla, sem colidir com a venda", () => {
  assert.deepEqual([resolve(ev("d", { c: true }), "payment")?.id, resolve(ev("b", { c: true }), "payment")?.id, resolve(ev("t", { c: true }), "payment")?.id],
    ["discount", "coupon", "service-fee"]);
  assert.deepEqual([keyOf("discount", "payment"), keyOf("coupon"), keyOf("service-fee"), keyOf("quick-value")], ["Ctrl + D", "Ctrl + B", "Ctrl + T", "Ctrl + 1–4"]);
  assert.equal(resolve(ev("b", { c: true }), "order"), null, "Ctrl + B fora do pagamento não faz nada");
});
