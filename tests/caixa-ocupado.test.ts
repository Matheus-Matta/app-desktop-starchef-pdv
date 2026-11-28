import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchReference } from "../src/main/backend/reference.ts";
import type { ApiClient } from "../src/main/backend/api.ts";
import { busyMessage } from "../src/shared/ipc.ts";

const R = "rest-1", USER = "u-1", AQUI = "inst-aqui";
const session = (installation: string) => ({ operator: "caixa 1", opened_terminal_installation_id: installation, opened_terminal_label: "Navegador 4682ae", opened_at: "2026-11-28T04:44:00Z" });
const api = {
  request: async (_m: string, path: string) => path.startsWith("/cash-stations/") ? { results: [
    { id: "a", name: "caixa 1", restaurant: R, operators: [USER], current_session: session("inst-outro") },
    { id: "b", name: "caixa 2", restaurant: R, operators: [USER], current_session: session(AQUI) },
    { id: "c", name: "caixa 3", restaurant: R, operators: [USER], current_session: null },
    { id: "d", name: "caixa 4", restaurant: R, operators: ["outro"], current_session: null },
  ] } : path.startsWith("/restaurants/") ? {} : { results: [] },
} as unknown as ApiClient;

test("caixa aberto em outro terminal vem marcado; o deste terminal e o livre, não", async () => {
  const { stations } = await fetchReference(api, R, USER, AQUI);
  assert.deepEqual(stations.map((s) => s.id), ["a", "b", "c"]);
  assert.deepEqual(stations[0]!.busy, { operator: "caixa 1", terminal: "Navegador 4682ae", openedAt: "2026-11-28T04:44:00Z" });
  assert.equal(stations[1]!.busy, null);
  assert.equal(stations[2]!.busy, null);
});

test("o aviso diz quem, onde e o que fazer, como o StarChef", () => {
  const m = busyMessage("caixa 1", { operator: "caixa 1", terminal: "Navegador 4682ae", openedAt: "2026-11-28T04:44:00Z" });
  assert.match(m, /^O caixa 1 já está aberto por caixa 1 no terminal Navegador 4682ae desde 28\/11\/2026 às \d\d:44\. Finalize a sessão ou solicite uma transferência gerencial\.$/);
  assert.equal(busyMessage("caixa 1", { operator: "", terminal: "", openedAt: "" }), "O caixa 1 já está aberto por outro operador. Finalize a sessão ou solicite uma transferência gerencial.");
});
