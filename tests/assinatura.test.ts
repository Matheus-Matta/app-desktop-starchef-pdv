import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { test } from "node:test";

import { canonical, makeSigner, signedPart } from "../src/main/security/signing.ts";

const memory = () => {
  const all = new Map<string, string>();
  return { all, get: async (id: string) => all.get(id) ?? null, set: async (id: string, s: string) => { all.set(id, s); } };
};
// SPKI de Ed25519 = prefixo fixo + os 32 bytes da chave crua.
const publicOf = (raw: string) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw, "base64")]), format: "der", type: "spki" });

test("assinatura: JSON canônico igual ao do StarChef (chaves em ordem, sem espaços, acento cru)", () => {
  assert.equal(canonical({ b: [1, "Pão", { z: null, a: true }], a: "x\"y\n", c: undefined }), '{"a":"x\\"y\\n","b":[1,"Pão",{"a":true,"z":null}]}');
  assert.deepEqual(Object.keys(signedPart({ id: "v", nota: { xml: "..." }, cash_password: "s", items: [], kitchen: {} })), ["id", "items"]);
});

test("assinatura: uma chave por PC, guardada no cofre; confere com a pública e não cobre o que não muda a venda", async () => {
  const store = memory();
  const signer = makeSigner(store);
  const body = { id: "v1", restaurant: "R", items: [{ id: "i", product: "p", quantity: 1.5, unit_price: "10.00" }], close: { discount: "1.00" }, expected_total: "14.00", payments: [], nota: { xml: "<x/>" } };
  const a = await signer(body);
  assert.ok(a && store.all.size === 1);
  const pub = publicOf(a.chave);
  assert.ok(verify(null, Buffer.from(canonical(signedPart(body))), pub, Buffer.from(a.valor, "base64")));
  assert.ok(!verify(null, Buffer.from(canonical(signedPart({ ...body, expected_total: "1.00" }))), pub, Buffer.from(a.valor, "base64")));
  // Mesma chave depois de reabrir o app; a nota (que vai junto) não entra na assinatura.
  const b = await makeSigner(store)({ ...body, nota: { xml: "<outra/>" } });
  assert.deepEqual(b, a);
});

test("assinatura: sem cofre do Windows a venda vai sem assinar", async () => {
  const signer = makeSigner({ get: async () => null, set: async () => { throw new Error("sem cofre"); } });
  assert.equal(await signer({ id: "v" }), null);
});
