import assert from "node:assert/strict";
import { test } from "node:test";

import { effectivePrinter, effectiveScale, sourceMissing } from "../src/shared/devices.ts";
import type { Reference } from "../src/shared/ipc.ts";
import { PRINTER_DEFAULTS } from "../src/shared/printer.ts";
import type { ScaleSettings } from "../src/shared/scale.ts";

const ref = (over: Partial<Reference> = {}): Reference => ({
  stations: [], methods: [],
  scales: [{ id: "b1", name: "Balança do caixa", port: "COM4", protocol: "toledo_prt2", baudRate: 4800 }],
  printers: [{ id: "i1", name: "Caixa", connection: "network", driver: "escpos", endpoint: "", host: "192.168.0.50", port: 9100, baudRate: 9600, drawerPin: 5, drawerOnMs: 60, drawerOffMs: 400 }],
  ...over,
});
const local: ScaleSettings = { port: "COM3", baudRate: 9600, protocol: "generic", mode: "active", autoConfirm: true, toleranceGrams: 5, settleMs: 1500 };

test("balança do StarChef: porta, protocolo e baud vêm do cadastro; modo e estabilidade são deste PDV", () => {
  assert.deepEqual(effectiveScale({ ...local, source: "b1" }, ref()), { ...local, source: "b1", port: "COM4", protocol: "toledo", baudRate: 4800 });
  assert.deepEqual(effectiveScale(local, ref()), local, "personalizada: o que está aqui");
  assert.equal(effectiveScale(null, ref()), null);
});

test("cadastro mudou lá: segue o novo; sumiu ou ficou sem porta: fica a última cópia (vale sem internet)", () => {
  const s = { ...local, port: "COM4", source: "b1" };
  assert.equal(effectiveScale(s, ref({ scales: [{ id: "b1", name: "x", port: "COM7", protocol: "filizola", baudRate: 9600 }] }))!.port, "COM7");
  assert.deepEqual(effectiveScale(s, ref({ scales: [] })), s);
  assert.deepEqual(effectiveScale(s, ref({ scales: [{ id: "b1", name: "x", port: "", protocol: "toledo", baudRate: 9600 }] })), s);
  assert.equal(sourceMissing("b1", []), true);
  assert.equal(sourceMissing(undefined, []), false);
});

test("impressora do StarChef: conexão, endereço e gaveta do cadastro; papel e impressão automática deste PDV", () => {
  const p = { ...PRINTER_DEFAULTS, target: "EPSON", columns: 32 as const, autoReceipt: false, source: "i1" };
  assert.deepEqual(effectivePrinter(p, ref()), { ...p, connection: "network", target: "192.168.0.50", port: 9100, baudRate: 9600, drawerPin: 5, drawerOnMs: 60, drawerOffMs: 400 });
  const own = { ...PRINTER_DEFAULTS, target: "EPSON" };
  assert.deepEqual(effectivePrinter(own, ref()), own);
});
