import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, type ApiClient, OfflineError } from "../src/main/backend/api.ts";
import { reportBody, sendReport } from "../src/main/backend/report.ts";

const BASE = { appVersion: "0.1.18", communicatorVersion: "1.3.3", restaurantRevision: "2026-12-19T08:00:00Z", fiscalRevision: null, emission: "terminal" as const,
  certificateUntil: "2027-03-01", pending: 3, blocked: 0, lan: null };

test("relatório do terminal: versões, revisão aplicada, quem emite e pendências; nada de segredo", () => {
  const b = reportBody({ ...BASE, blocked: 2, lan: { publicKey: "PUB", address: "192.168.0.21", port: 47815 } });
  assert.deepEqual(b, { app_version: "0.1.18", communicator_version: "1.3.3", restaurant_rules: "2026-12-19T08:00:00Z", emission: "terminal", certificate_until: "2027-03-01",
    pending: 3, blocked_reason: "2 envios recusados pelo StarChef esperando alguém (F9).", lan_public_key: "PUB", lan_address: "192.168.0.21", lan_port: 47815 });
  assert.equal("fiscal_rules" in reportBody(BASE), false, "sem configuração fiscal baixada, não diz revisão");
  assert.equal("lan_address" in reportBody({ ...BASE, lan: { publicKey: "PUB", address: null, port: null } }), false);
});

test("StarChef sem a rota ou sem rede: não quebra nada", async () => {
  const api = (e: unknown) => ({ request: async () => { throw e; } }) as unknown as ApiClient;
  assert.equal(await sendReport(api(new ApiError(404, "não existe")), {}), false);
  assert.equal(await sendReport(api(new OfflineError("sem rede")), {}), false);
  assert.equal(await sendReport({ request: async () => ({}) } as unknown as ApiClient, {}), true);
  assert.equal(await sendReport({ request: async () => ({ lan_key: "precisa_gerente" }) } as unknown as ApiClient, {}), "needs_manager", "chave da rede nova espera um gerente");
  assert.equal(await sendReport(api(new ApiError(403, "Este terminal foi revogado no StarChef.")), {}), "revoked", "revogado: o caixa se desativa");
});
