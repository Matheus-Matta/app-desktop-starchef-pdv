import assert from "node:assert/strict";
import { test } from "node:test";

import type { SaleSummary } from "../src/shared/ipc.ts";

const calls: string[] = [];
(globalThis as unknown as { window: unknown }).window = { starchef: {
  fiscal: { issue: async (id: string) => { calls.push(`issue:${id}`); return { ok: true, data: `doc-${id}` }; }, contingency: async (id: string) => { calls.push(`contingency:${id}`); return { ok: true, data: null }; } },
  printer: { askedNote: async (doc: string) => { calls.push(`asked:${doc}`); return { ok: true, data: false }; }, note: async (id: string) => { calls.push(`note:${id}`); return { ok: true, data: null }; } },
} };
const { noteTitle, printNote } = await import("../src/renderer/src/pdv/printNote.ts");
const sale = (note: SaleSummary["note"]): SaleSummary => ({ id: "v1", number: 1, totalCents: 100, at: "", cancelled: false, cashOpen: true, sent: true, note });

test("botão Nota fiscal do pedido: venda que nasceu sem nota emite NORMAL e imprime quando ficar pronta; nota travada sai em contingência", async () => {
  assert.deepEqual(await printNote(sale(null)), { ok: true, data: "NFC-e emitida: sai na impressora assim que ficar pronta." });
  assert.deepEqual(calls.splice(0), ["issue:v1", "asked:doc-v1"]);
  assert.match(noteTitle(sale(null))!, /emite agora/);
  await printNote(sale("blocked"));
  assert.deepEqual(calls.splice(0), ["contingency:v1", "note:v1"]);
  assert.equal(noteTitle(sale("authorized")), undefined);
});
