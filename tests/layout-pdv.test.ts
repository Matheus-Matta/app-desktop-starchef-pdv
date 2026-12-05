import assert from "node:assert/strict";
import { test } from "node:test";

import { moveHighlight } from "../src/shared/grid.ts";
import { resolve } from "../src/renderer/src/lib/pdvShortcuts.ts";

test("grade do layout restaurante: setas andam um ou uma linha, as bordas seguram e a primeira seta começa no primeiro", () => {
  // 10 produtos em 4 colunas: linhas 0-3, 4-7, 8-9
  assert.equal(moveHighlight(null, 10, 4, "down"), 0, "sem destaque: começa no primeiro");
  assert.equal(moveHighlight(0, 10, 4, "right"), 1);
  assert.equal(moveHighlight(1, 10, 4, "down"), 5);
  assert.equal(moveHighlight(5, 10, 4, "up"), 1);
  assert.equal(moveHighlight(1, 10, 4, "up"), 1, "↑ na primeira linha fica");
  assert.equal(moveHighlight(7, 10, 4, "down"), 7, "↓ sem produto embaixo fica (não pula para o começo)");
  assert.equal(moveHighlight(0, 10, 4, "left"), 0);
  assert.equal(moveHighlight(9, 10, 4, "right"), 9, "no último, → segura");
  assert.equal(moveHighlight(3, 10, 4, "right"), 4, "→ no fim da linha desce para a seguinte");
  assert.equal(moveHighlight(12, 10, 4, "left"), 0, "destaque que sumiu (busca mudou): recomeça");
  assert.equal(moveHighlight(0, 0, 4, "right"), null, "grade vazia");
  assert.equal(moveHighlight(2, 5, 0, "down"), 3, "coluna nunca é zero");
});

test("Shift + seta continua escolhendo o item da venda (a seta sozinha é da grade no layout restaurante)", () => {
  const key = (k: string, shift = false) => ({ key: k, ctrlKey: false, shiftKey: shift, altKey: false });
  assert.equal(resolve(key("ArrowDown", true), "order")?.id, "move-selection-down");
  assert.equal(resolve(key("ArrowUp", true), "order")?.id, "move-selection-up");
  assert.equal(resolve(key("ArrowDown"), "order")?.id, "move-selection-down", "layout mercado: a seta sozinha anda nos itens");
  assert.equal(resolve(key(" "), "order"), null, "Espaço não é atalho do roteador: a tela de venda trata");
});

test("impressoras e balanças: só as do restaurante vinculado (pedido filtrado no StarChef e conferido aqui)", async () => {
  const { fetchReference } = await import("../src/main/backend/reference.ts");
  const asked: string[] = [];
  const row = (id: string, restaurant: string) => ({ id, name: id, restaurant, connection_type: "network", host: "10.0.0.1", port: "COM1", protocol: "toledo" });
  const api = { request: async (_m: string, path: string) => {
    asked.push(path);
    if (path.startsWith("/printers/")) return { results: [row("p-meu", "R1"), row("p-outro", "R2")] };
    if (path.startsWith("/scales/")) return { results: [row("b-meu", "R1"), row("b-outro", "R2")] };
    return { results: [] };
  } } as unknown as Parameters<typeof fetchReference>[0];
  const r = await fetchReference(api, "R1", "u");
  assert.ok(asked.some((p) => p.startsWith("/printers/?restaurant=R1&")), asked.join(" "));
  assert.ok(asked.some((p) => p.startsWith("/scales/?restaurant=R1&")), asked.join(" "));
  assert.deepEqual([r.printers.map((p) => p.id), r.scales.map((s) => s.id)], [["p-meu"], ["b-meu"]]);
});
