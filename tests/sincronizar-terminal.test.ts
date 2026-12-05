import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError } from "../src/main/backend/api.ts";
import { syncTerminal } from "../src/main/services/terminalSync.ts";

test("sincronizar terminal: envia a fila antes, baixa tudo, e cada parte que falha fica com a cópia guardada", async () => {
  const order: string[] = [];
  const r = await syncTerminal({
    push: async () => { order.push("push"); },
    pulls: [
      ["Produtos", async () => { order.push("produtos"); }],
      ["Comandas", async () => { order.push("comandas"); }],
      ["Pedidos", async () => { throw new ApiError(403, "x"); }],
      ["Clientes", async () => { throw new Error("falhou"); }],
    ],
    products: () => 42, pending: () => 1,
  });
  assert.equal(order[0], "push", "a fila vai antes: o lançado sem rede chega antes de baixar a comanda");
  assert.equal(order.at(-1), "push", "e de novo no fim");
  assert.deepEqual([r.online, r.done, r.failed, r.products, r.pending], [true, ["Produtos", "Comandas"], [{ label: "Pedidos", why: "sem permissão" }, { label: "Clientes", why: "falhou" }], 42, 1]);
});

test("sincronizar terminal sem internet: nada quebra, tudo segue com o guardado", async () => {
  const r = await syncTerminal({
    push: async () => { throw new OfflineError("x"); },
    pulls: [["Produtos", async () => { throw new OfflineError("x"); }], ["Mesas", async () => { throw new OfflineError("x"); }]],
    products: () => 10, pending: () => 3,
  });
  assert.deepEqual([r.online, r.done, r.failed.map((f) => f.why)], [false, [], ["sem conexão", "sem conexão"]]);
});
