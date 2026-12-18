import assert from "node:assert/strict";
import { test } from "node:test";

import { type ScaleTransport, ScaleManager, TransportError } from "../src/main/hardware/scales/manager.ts";
import { FrameDecoder, kgToGrams, protocolFor, PROTOCOLS } from "../src/main/hardware/scales/protocols.ts";
import { WeighingSession } from "../src/main/hardware/scales/session.ts";
import { parseScaleSettings, type WeighEvent } from "../src/shared/scale.ts";

const bytes = (s: string) => [...Buffer.from(s, "latin1")];
const one = (id: keyof typeof PROTOCOLS, s: string | number[]) => new FrameDecoder(PROTOCOLS[id]).decode(typeof s === "string" ? bytes(s) : s)[0]!;

test("vetores do Flutter: genérico", () => {
  assert.deepEqual([one("generic", "PESO 1.250 kg\r\n").grams, one("generic", "PESO 1.250 kg\r\n").stable], [1250, null]);
  assert.equal(one("generic", "1500\r").grams, 1500);
  const d = new FrameDecoder(PROTOCOLS.generic);
  assert.deepEqual(d.decode(bytes("0.7")), []); // fragmentado
  assert.equal(d.decode(bytes("50\n"))[0]!.grams, 750);
  const neg = one("generic", "-0.320\n");
  assert.deepEqual([neg.grams, neg.negative], [320, true]);
});

test("vetores do Flutter: Toledo, Filizola, Urano", () => {
  const toledo = one("toledo", [2, ...bytes("001250"), 3]);
  assert.deepEqual([toledo.grams, toledo.stable], [1250, true]);
  assert.equal(one("toledo", [2, ...bytes("I001250"), 3]).stable, false);
  const t = new FrameDecoder(PROTOCOLS.toledo);
  t.decode([2, ...bytes("0012")]);
  assert.equal(t.decode([2, ...bytes("000500"), 3])[0]!.grams, 500);
  const filizola = one("filizola", "000850\r");
  assert.deepEqual([filizola.grams, filizola.stable], [850, null]);
  assert.equal(one("filizola", "S000850\r").stable, true);
  assert.equal(one("filizola", "U000850\r").stable, false);
  assert.equal(one("urano", "+00.500kg\r\n").grams, 500);
  assert.equal(one("urano", "+500g\r").grams, 500);
  assert.equal(one("urano", [2, ...bytes("002845"), 3]).grams, 2845);
  assert.equal(one("urano", "84000.0\r").grams, 84000);
  assert.equal(one("urano", "1250.5\r").grams, 1251);
  assert.deepEqual([PROTOCOLS.urano.request, PROTOCOLS.urano.serial.stopBits], [[0x05], 1]);
  assert.equal(one("urano", [0x1b, ...bytes("PESO:    284 g"), 0x0d]).grams, 284);
  const urano = one("urano", "PESO:    284 g\r");
  assert.deepEqual([urano.grams, urano.stable], [284, null], "o S de PESO não é estabilidade");
});

test("protocolo do backend (toledo_prt2) não cai no genérico; desconhecido cai", () => {
  assert.deepEqual(["toledo_prt2", " URANO ", "inexistente", "toString"].map((x) => protocolFor(x).id), ["toledo", "urano", "generic", "generic"]);
});

test("kg → gramas exato", () => {
  assert.deepEqual(["1.005", "0,450", "2", "0.0005", "0.0004"].map(kgToGrams), [1005, 450, 2000, 1, 0]);
});

test("quadro só de status não vira peso zero", () => assert.equal(one("generic", "S\r").grams, null));

test("lixo binário e quadro gigante não travam o decodificador", () => {
  const d = new FrameDecoder(PROTOCOLS.toledo);
  assert.deepEqual(d.decode([0xff, 0x00, 0x80, ...bytes("x".repeat(500))]), []);
  assert.equal(d.decode([2, ...bytes("000700"), 3])[0]!.grams, 700);
});

const f = (grams: number | null, stable: boolean | null = null, negative = false) => ({ grams, stable, negative, raw: "" });

test("sessão: ignora leitura anterior e peso instável; confirma uma única vez", () => {
  const s = new WeighingSession("a", 1000);
  s.push(f(999), 500);
  assert.equal(s.snapshot(1000).state, "waiting");
  s.push(f(450), 1100);
  assert.equal(s.snapshot(1200).state, "unstable");
  s.push(f(600), 2000); // mexeu: recomeça
  assert.equal(s.snapshot(3500).state, "unstable");
  s.push(f(601), 3900); // dentro da tolerância
  assert.equal(s.snapshot(4100).state, "valid");
  assert.equal(s.snapshot(4100).deviceStable, false, "sem bit do equipamento não há confirmação automática");
  assert.equal(s.confirm(4100), 601);
  assert.throws(() => s.confirm(4100));
});

test("sessão: peso zerado e negativo nunca são confirmados", () => {
  for (const frame of [f(0, true), f(300, true, true)]) {
    const z = new WeighingSession("z", 0);
    z.push(frame, 1);
    assert.equal(z.snapshot(9000).state, "invalid");
    assert.throws(() => z.confirm(9000));
  }
});

test("sessão: deriva lenta além da tolerância reinicia a contagem", () => {
  const s = new WeighingSession("d", 0);
  for (let i = 0; i <= 10; i++) s.push(f(500 + i, true), i * 300);
  assert.equal(s.snapshot(3100).state, "unstable");
});

test("sessão: balança contínua muda perde validade; envio único por tecla não; tara desconta", () => {
  const s = new WeighingSession("s", 0);
  for (const at of [0, 1000, 2000, 3000]) s.push(f(500, true), at);
  assert.equal(s.snapshot(3100).state, "valid");
  assert.equal(s.snapshot(8000).state, "no_response");
  const once = new WeighingSession("o", 0, { tareGrams: 120 });
  once.push(f(570, true), 10);
  assert.deepEqual([once.snapshot(8000).state, once.confirm(8000)], ["valid", 450]);
});

test("sessão cancelada não aceita leitura nem confirmação", () => {
  const s = new WeighingSession("c", 0);
  s.push(f(500, true), 1);
  s.cancel();
  assert.throws(() => s.confirm(9000));
});

function rig(over: { mode?: "active" | "passive"; failOpen?: Error; autoConfirm?: boolean } = {}) {
  let clock = 0;
  let data: (b: Uint8Array) => void = () => {};
  let closed: (why: string) => void = () => {};
  const written: number[][] = [];
  const opens = { n: 0 };
  const factory = (): ScaleTransport => ({
    open: async (d, c) => {
      opens.n++;
      if (over.failOpen) throw over.failOpen;
      data = d;
      closed = c;
    },
    write: async (b) => { written.push(b); return true; },
    close: async () => {},
  });
  const m = new ScaleManager(factory, () => {}, () => clock);
  return {
    m, written, opens,
    send: (s: string) => data(Buffer.from(s, "latin1")),
    drop: () => closed("cabo solto"),
    advance: (ms: number) => { clock += ms; },
    config: () => m.configure(parseScaleSettings({ port: "COM3", baudRate: 9600, protocol: "filizola", mode: over.mode ?? "passive", autoConfirm: over.autoConfirm })),
  };
}

test("serviço: peso recebido fora de sessão nunca é reaproveitado", async () => {
  const r = rig();
  await r.config();
  r.send("S000900\r");
  const seen: WeighEvent[] = [];
  const id = r.m.start("pdv", (e) => seen.push(e));
  assert.equal(seen.at(-1)!.state, "waiting");
  r.send("S000450\r");
  r.advance(2100);
  r.send("S000450\r");
  assert.deepEqual([seen.at(-1)!.state, seen.at(-1)!.canConfirm, seen.at(-1)!.autoConfirm], ["valid", true, false]);
  assert.equal(r.m.confirm(id), 450);
  assert.throws(() => r.m.confirm(id), /encerrada/);
});

test("serviço: confirmação automática com o peso parado, com ou sem o sinal de estável da balança; em movimento, não", async () => {
  for (const [frame, expected] of [["S000450\r", true], ["000450\r", true], ["U000450\r", false]] as const) {
    const r = rig({ autoConfirm: true });
    await r.config();
    const seen: WeighEvent[] = [];
    r.m.start("pdv", (e) => seen.push(e));
    r.send(frame);
    r.advance(2100);
    r.send(frame);
    assert.deepEqual([seen.at(-1)!.canConfirm, seen.at(-1)!.autoConfirm], [expected, expected], frame);
    r.m.cancelAll();
  }
});

test("serviço: tempo de peso parado longo (Balança Rápida, até 30 s) não é engolido pelo 'parou de transmitir'", async () => {
  const r = rig();
  await r.config();
  const seen: WeighEvent[] = [];
  r.m.start("Balança Rápida", (e) => seen.push(e), 0, 5000);
  for (let i = 0; i < 3; i++) r.send("S000450\r"); // balança que só transmite quando o peso muda: depois, silêncio
  r.advance(5100);
  await new Promise((ok) => setTimeout(ok, 250));
  assert.deepEqual([seen.at(-1)!.state, seen.at(-1)!.canConfirm], ["valid", true], "o prato parado vale");
  r.advance(2000);
  await new Promise((ok) => setTimeout(ok, 250));
  assert.equal(seen.at(-1)!.state, "no_response", "balança muda de verdade continua avisada");
  r.m.cancelAll();
});

test("serviço: quadro partido antes da sessão não contamina o peso", async () => {
  const r = rig();
  await r.config();
  r.send("S0009");
  const seen: WeighEvent[] = [];
  r.m.start("pdv", (e) => seen.push(e));
  r.send("000450\r");
  assert.equal(seen.at(-1)!.grams, 450);
  r.m.cancelAll();
});

test("serviço: PDV e Balança Rápida não pesam ao mesmo tempo", async () => {
  const r = rig();
  await r.config();
  const id = r.m.start("PDV", () => {});
  assert.throws(() => r.m.start("Balança Rápida", () => {}), /em uso por: PDV/);
  r.m.cancel(id);
  r.m.cancel(r.m.start("Balança Rápida", () => {}));
});

test("serviço: modo ativo envia o comando; passivo só escuta, até pedir nova leitura", async () => {
  const a = rig({ mode: "active" });
  await a.config();
  a.m.start("pdv", () => {});
  assert.deepEqual(a.written, [[0x05]]);
  a.m.cancelAll();
  const p = rig();
  await p.config();
  const id = p.m.start("pdv", () => {});
  assert.deepEqual(p.written, []);
  await p.m.request(id);
  assert.deepEqual(p.written, [[0x05]]);
  p.m.cancelAll();
});

test("serviço: cabo solto bloqueia a confirmação e reconecta sozinho", async () => {
  const r = rig();
  await r.config();
  const seen: WeighEvent[] = [];
  const id = r.m.start("pdv", (e) => seen.push(e));
  r.send("S000450\r");
  r.advance(2100);
  r.send("S000450\r");
  r.drop();
  assert.equal(seen.at(-1)!.canConfirm, false);
  assert.throws(() => r.m.confirm(id), /cabo solto/);
  await new Promise((ok) => setTimeout(ok, 1200));
  assert.deepEqual([r.opens.n, r.m.status().state], [2, "connected"]);
  assert.equal(seen.at(-1)!.state, "waiting", "peso de antes da queda não volta");
  await r.m.configure(null);
});

test("serviço: porta ocupada é informada", async () => {
  const r = rig({ failOpen: new TransportError("COM3 está em uso por outro programa.", true) });
  await r.config();
  assert.equal(r.m.status().state, "busy");
  await r.m.configure(null);
});

test("configuração inválida é recusada", () => {
  const ok = { port: "COM3", baudRate: 9600, protocol: "toledo", mode: "active" };
  assert.ok(parseScaleSettings(ok));
  for (const bad of [{ port: "C:\\x" }, { baudRate: 1 }, { protocol: "x" }, { mode: "y" }, { settleMs: 0 }]) {
    assert.throws(() => parseScaleSettings({ ...ok, ...bad }), TypeError);
  }
});
