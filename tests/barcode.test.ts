import assert from "node:assert/strict";
import { test } from "node:test";

import { ClipboardService } from "../src/main/hardware/clipboard/service.ts";
import { BurstDetector, ChannelDedup, ean13Ok, gramsFromPrice, type LabelFormat, looksLikeCode, parseBarcodeSettings, parseCode } from "../src/shared/barcode.ts";
import { lineTotal } from "../src/shared/money.ts";

/** Completa 12 dígitos com o verificador EAN-13. */
const ean = (d: string) => [..."0123456789"].map((c) => d + c).find(ean13Ok)!;
const weight: LabelFormat = { prefix: "20", productDigits: 5, valueDigits: 5, kind: "weight", checkDigit: true };
const price: LabelFormat = { ...weight, prefix: "21", kind: "price" };

test("sem formato configurado nada é presumido como etiqueta", () => {
  const code = ean("200030100450");
  assert.deepEqual(parseCode(code, []), { type: "plain", code });
});

test("etiqueta de peso e de preço", () => {
  assert.deepEqual(parseCode(ean("200030100450"), [weight, price]), { type: "label", productCode: "00301", grams: 450, priceCents: null });
  assert.deepEqual(parseCode(ean("210030103146"), [weight, price]), { type: "label", productCode: "00301", grams: null, priceCents: 3146 });
});

test("verificador errado ou valor zerado é recusado; outro tamanho é código comum", () => {
  const good = ean("200030100450");
  const wrong = good.slice(0, 12) + ((Number(good[12]) + 1) % 10);
  assert.equal(parseCode(wrong, [weight]).type, "invalid");
  assert.equal(parseCode(ean("200030100000"), [weight]).type, "invalid");
  assert.equal(parseCode("2000301", [weight]).type, "plain");
});

test("preço da etiqueta sempre fecha exato (peso + ajuste)", () => {
  for (const [p, unit] of [[3146, 6990], [1, 6990], [999, 8990], [12345, 333], [5000, 100]] as const) {
    const r = gramsFromPrice(p, unit)!;
    assert.equal(lineTotal(unit, r.grams) + r.adjustCents, p, `${p} @ ${unit}`);
    if (r.grams > 1) assert.ok(r.adjustCents >= 0, "nunca vira desconto");
  }
});

test("duplicidade: dois canais contam uma vez; o mesmo produto repetido no mesmo canal conta todas", () => {
  const d = new ChannelDedup(400);
  assert.deepEqual([d.accept("A", "keyboard", 0), d.accept("A", "clipboard", 80)], [true, false]);
  assert.deepEqual([d.accept("A", "keyboard", 100), d.accept("A", "keyboard", 150), d.accept("A", "keyboard", 200)], [true, true, true]);
  assert.deepEqual([d.accept("A", "clipboard", 210), d.accept("A", "clipboard", 220), d.accept("A", "clipboard", 230), d.accept("A", "clipboard", 240)], [false, false, false, true]);
  assert.equal(d.accept("A", "keyboard", 5000), true);
});

test("rajada do leitor × digitação humana", () => {
  const b = new BurstDetector();
  [..."7891000100103"].forEach((c, i) => b.char(c, i * 8));
  assert.equal(b.end(13 * 8), "7891000100103");
  [..."12,50"].forEach((c, i) => b.char(c, 1000 + i * 140));
  assert.equal(b.end(1000 + 5 * 140), null);
});

test("clipboard: só aceita o que parece código", () => {
  assert.deepEqual(["7891000100103", "ABC-123", "senha secreta", "https://x.com/1", "12", "abcdef", ""].map(looksLikeCode), [true, true, false, false, false, false, false]);
});

function clip() {
  let seq = 10, text = "conteudo antigo 1", on = true, reads = 0;
  const got: string[] = [];
  const s = new ClipboardService({ sequence: () => seq, read: async () => { reads++; return text; } }, () => on, (c) => got.push(c));
  s.start(1e6); // o teste chama poll() à mão
  return { s, got, reads: () => reads, allow: (v: boolean) => { on = v; }, copy: (t: string, bumps = 1) => { text = t; seq += bumps; }, settle: async () => { for (let i = 0; i < 3; i++) await s.poll(); } };
}

test("clipboard: cópia idêntica repetida conta as duas; uma cópia com vários formatos conta uma", async () => {
  const c = clip();
  await c.settle();
  assert.deepEqual(c.got, [], "o que já estava copiado não é leitura");
  c.copy("7891000100103", 3);
  await c.settle();
  c.copy("7891000100103", 3);
  await c.settle();
  assert.deepEqual(c.got, ["7891000100103", "7891000100103"]);
  c.s.stop();
});

test("clipboard: fora de contexto o conteúdo nem é lido, e não é processado ao voltar", async () => {
  const c = clip();
  c.allow(false);
  c.copy("7891000100103");
  await c.settle();
  assert.equal(c.reads(), 0);
  c.allow(true);
  await c.settle();
  assert.deepEqual([c.got.length, c.reads()], [0, 0]);
  c.copy("minha senha 123");
  await c.settle();
  assert.deepEqual(c.got, []);
  c.s.stop();
});

test("configuração do leitor é validada", () => {
  assert.deepEqual(parseBarcodeSettings(undefined), { clipboard: false, labels: [] });
  assert.equal(parseBarcodeSettings({ clipboard: true, labels: [weight] }).labels.length, 1);
  for (const bad of [{ prefix: "x" }, { productDigits: 0 }, { kind: "z" }, { valueDigits: 4 }]) {
    assert.throws(() => parseBarcodeSettings({ labels: [{ ...weight, ...bad }] }), TypeError);
  }
});
