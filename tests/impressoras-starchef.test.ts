import assert from "node:assert/strict";
import { test } from "node:test";

import { type ApiClient, OfflineError } from "../src/main/backend/api.ts";
import { open } from "../src/main/database/index.ts";
import { listCloudPrinters, listSectors, printerBody, saveCloudPrinter } from "../src/main/services/cloudPrinters.ts";

const R = "R1", ID = "aaaaaaaa-0000-4000-8000-000000000001";
const input = { name: "Cozinha USB", connection: "windows" as const, driver: "escpos" as const, endpoint: "EPSON TM-T20", host: "", port: 9100, sectorId: "sec", autoPrint: true, active: true, drawerPin: 2 as const, drawerOnMs: 100, drawerOffMs: 400, baudRate: 9600 };

function rig(offline = false) {
  const calls: [string, string, Record<string, unknown> | undefined][] = [];
  const server: Record<string, unknown> = { id: ID, restaurant: R, name: "Cozinha", connection_type: "network", host: "10.0.0.5", port: 9100, sector: "sec", sector_name: "Cozinha", auto_print: true, is_active: true, settings: { paper: 80 } };
  const api = { request: async (m: string, path: string, body?: Record<string, unknown>) => {
    if (offline) throw new OfflineError("x");
    calls.push([m, path, body]);
    if (path.startsWith("/printers/?")) return { results: [server, { ...server, id: "outra", restaurant: "R2", name: "De outra loja" }] };
    if (path.startsWith("/tables/sectors/")) return { results: [{ id: "sec", name: "Cozinha", restaurant: R }, { id: "x", name: "Outra loja", restaurant: "R2" }] };
    if (m === "GET") return server;
    return { ...body, id: m === "POST" ? "nova" : ID, sector_name: "Cozinha" };
  } } as unknown as ApiClient;
  return { c: { h: open(":memory:"), api, operatorId: "u", restaurantId: R }, calls };
}

test("impressoras do StarChef: só as da loja vinculada, com o setor; setores também só da loja", async () => {
  const r = rig();
  const list = await listCloudPrinters(r.c);
  assert.deepEqual(list.map((p) => [p.name, p.sectorName, p.connection, p.host]), [["Cozinha", "Cozinha", "network", "10.0.0.5"]]);
  assert.ok(r.calls[0]![1].includes("restaurant=R1"));
  assert.deepEqual(await listSectors(r.c), [{ id: "sec", name: "Cozinha" }]);
});

test("salvar: USB pela fila do Windows; nova vai com a loja; editar mantém as configurações avançadas", async () => {
  const r = rig();
  const created = await saveCloudPrinter(r.c, input);
  assert.equal(created.id, "nova");
  const [m, path, body] = r.calls.at(-1)!;
  assert.deepEqual([m, path, body!.restaurant, body!.connection_type, body!.endpoint, body!.host, body!.sector, body!.auto_print], ["POST", "/printers/", R, "windows", "EPSON TM-T20", null, "sec", true]);
  await saveCloudPrinter(r.c, { ...input, id: ID, connection: "serial", endpoint: "COM3", baudRate: 19200 });
  const patch = r.calls.at(-1)!;
  assert.deepEqual([patch[0], patch[1]], ["PATCH", `/printers/${ID}/`]);
  assert.deepEqual(patch[2]!.settings, { paper: 80, baudrate: 19200 }, "o que o PDV não mostra continua");
});

test("salvar: recusa antes da rede o que o StarChef recusaria; sem internet avisa", async () => {
  assert.throws(() => printerBody({ ...input, name: " " }, R), /nome/);
  assert.throws(() => printerBody({ ...input, endpoint: "" }, R), /lista do Windows/);
  assert.throws(() => printerBody({ ...input, connection: "network", host: "impressora.local" }, R), /IP/);
  assert.throws(() => printerBody({ ...input, connection: "serial", endpoint: "LPT1" }, R), /porta serial/);
  assert.throws(() => printerBody({ ...input, drawerOnMs: 900 }, R), /gaveta/);
  await assert.rejects(saveCloudPrinter(rig(true).c, input), /conexão/i);
});
