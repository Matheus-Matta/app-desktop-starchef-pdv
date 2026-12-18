import assert from "node:assert/strict";
import { test } from "node:test";

import { open } from "../src/main/database/index.ts";
import { DEFAULT_SCHEDULE, due, getSchedule, markRun, setSchedule } from "../src/main/sync/schedule.ts";

const at = (d: string) => new Date(d); // horário local do PC

test("reenvio automático: padrão 18:00, desligado", () => {
  const h = open(":memory:");
  assert.deepEqual(getSchedule(h), DEFAULT_SCHEDULE);
  assert.equal(due(getSchedule(h), at("2026-12-16T19:00:00")), false);
});

test("reenvio automático: uma vez por dia, depois do horário (e quando o PDV abre mais tarde)", () => {
  const h = open(":memory:");
  setSchedule(h, { sync: true });
  const s = () => getSchedule(h);
  assert.equal(due(s(), at("2026-12-16T17:59:00")), false);
  assert.equal(due(s(), at("2026-12-16T18:00:00")), true);
  assert.equal(due(s(), at("2026-12-16T22:30:00")), true); // estava fechado às 18h: vai quando abrir
  markRun(h, at("2026-12-16T18:00:00"), "3 operação(ões) de volta à fila");
  assert.equal(due(s(), at("2026-12-16T23:59:00")), false);
  assert.equal(due(s(), at("2026-12-17T08:00:00")), false); // dia seguinte: só no horário
  assert.equal(due(s(), at("2026-12-17T18:01:00")), true);
  assert.equal(s().lastResult, "3 operação(ões) de volta à fila");
});

test("reenvio automático: cada um ligado à parte, horário validado", () => {
  const h = open(":memory:");
  assert.deepEqual({ ...setSchedule(h, { fiscal: true, time: "07:30" }), lastRunAt: null }, { ...DEFAULT_SCHEDULE, fiscal: true, time: "07:30" });
  assert.equal(due(getSchedule(h), at("2026-12-16T07:30:00")), true);
  assert.throws(() => setSchedule(h, { time: "25:00" }), /Horário inválido/);
  assert.throws(() => setSchedule(h, { time: "18h" }), /Horário inválido/);
  assert.equal(getSchedule(h).time, "07:30");
  setSchedule(h, { fiscal: false });
  assert.equal(due(getSchedule(h), at("2026-12-16T20:00:00")), false);
});
