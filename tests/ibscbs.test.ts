import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_OPTIONS, ibsCbsSections, ratesOf, ruleProblem } from "../src/main/fiscal/ibscbs.ts";
import { buildIni, type DocLine, type Snapshot, snapshot } from "../src/main/fiscal/ini.ts";
import type { FiscalKit } from "../src/main/fiscal/kit.ts";
import { addItem, addPayment, newSale } from "../src/shared/sale.ts";

const rule = (cst = "000", cclass = "000001", reduction = 0, deferral = 0) => ({ cst, cclass, reduction, deferral });
const get = (secs: [string, Record<string, string>][], name: string) => secs.find(([n]) => n === name)?.[1];
const JUN = new Date(2026, 5, 1), CTX = { crt: "3" };
const one = (base: number, r: ReturnType<typeof rule>) => ibsCbsSections([{ base, ibsCbs: r }], JUN, CTX);

// Os mesmos números dos testes do backend (test_ibs_cbs.py).
test("R$ 100: CBS 0,90 e IBS 0,10; R$ 25: 0,23 e 0,03", () => {
  const a = one(10000, rule()).items[0]!;
  assert.deepEqual([get(a, "gCBS001")!.vCBS, get(a, "gIBSUF001")!.vIBSUF, get(a, "gIBSMun001")!.vIBSMun], ["0.90", "0.10", "0.00"]);
  assert.equal(get(a, "gCBS001")!.pAliqEfet, undefined);
  const b = one(2500, rule());
  assert.deepEqual([get(b.items[0]!, "IBSCBS001"), get(b.items[0]!, "gIBSCBS001"), get(b.items[0]!, "gCBS001"), get(b.items[0]!, "gIBSUF001")],
    [{ CST: "000", cClassTrib: "000001" }, { vBC: "25.00", vIBS: "0.03" }, { pCBS: "0.9000", vCBS: "0.23" }, { pIBSUF: "0.1000", vIBSUF: "0.03" }]);
  assert.deepEqual([get(b.totals, "IBSCBSTot")!.vBCIBSCBS, get(b.totals, "gIBS")!.vIBS, get(b.totals, "gCBSTot")!.vCBS, get(b.totals, "gCBSTot")!.vDif], ["25.00", "0.03", "0.23", "0.00"]);
});

test("redução, diferimento e CST sem valor", () => {
  const r = get(one(10000, rule("200", "200003", 600_000)).items[0]!, "gCBS001")!;
  assert.deepEqual([r.pRedAliq, r.pAliqEfet, r.vCBS], ["60.0000", "0.3600", "0.36"]);
  const d = get(one(10000, rule("510", "510001", 0, 1_000_000)).items[0]!, "gCBS001")!;
  assert.deepEqual([d.vCBS, d.vDif, d.pDif], ["0.00", "0.90", "100.0000"]);
  assert.deepEqual(one(10000, rule("410", "410001")).items[0], [["IBSCBS001", { CST: "410", cClassTrib: "410001" }]]);
});

test("total é a soma dos itens arredondados; item sem regra fica de fora", () => {
  const s = ibsCbsSections([{ base: 160, ibsCbs: rule() }, { base: 160, ibsCbs: rule() }, { base: 999, ibsCbs: null }], JUN, CTX);
  assert.equal(get(s.totals, "gCBSTot")!.vCBS, "0.02"); // 1,44 → 0,01 + 0,01, e não 0,03 de 3,20
  assert.equal(get(s.totals, "IBSCBSTot")!.vBCIBSCBS, "3.20");
  assert.deepEqual(s.items[2], []);
  assert.deepEqual(ibsCbsSections([{ base: 1 }], new Date(2030, 5, 1), CTX).totals, [], "sem grupo não precisa de alíquota");
});

test("regra impossível e ano sem alíquota são recusados", () => {
  for (const [r, re] of [[rule("550", "550001"), /550/], [rule("000", "200001"), /não pertence/], [rule("000", "1"), /cClassTrib/], [rule("000", "000001", 1), /redução/], [rule("200", "200001", 0, 1), /diferimento/]] as const) assert.match(ruleProblem(r)!, re);
  assert.equal(ruleProblem(rule("515", "515001", 1, 1)), null);
  assert.throws(() => ratesOf(2031), /2031/);
  assert.throws(() => ibsCbsSections([{ base: 1, ibsCbs: rule() }], new Date(2031, 0, 10), { crt: "3", options: { ...DEFAULT_OPTIONS, afterCharge: "sem_grupo" as const, chargeFrom: "2099-01-01" } }), /2031/);
});

const KIT = (profile = {}, over = {}) => ({ restaurantId: "r", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: true, strict: false, backendSeries: [1], provider: "manual", portalUrl: "", defaultProfile: "p", fetchedAt: "",
  issuer: { cnpj: "11222333000181", ie: "1", legalName: "L", tradeName: "L", street: "R", number: "1", district: "B", city: "C", cityIbge: "3304557", uf: "RJ", zip: "20000000" },
  profiles: { p: { id: "p", name: "X", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 0, ibsCbs: rule(), ...profile } }, ...over }) as unknown as FiscalKit;
const sale = addPayment(addItem(newSale("v"), { productId: "a", code: "1", description: "X", unit: "UN", unitCents: 2500 }, "i"), "cash", 2500, "p");
const ini = (s: Snapshot, at = new Date(2026, 5, 1)) => buildIni(s, { series: 1, number: 1, cNF: "1", issuedAt: at, tpEmis: "1" });

test("nota: grupo só com a loja ligada; perfil sem regra no modo estrito da loja: a nota não sai", () => {
  assert.match(ini(snapshot(sale, KIT(), () => null, JUN)), /\[gCBS001\]\npCBS=0\.9000\nvCBS=0\.23/);
  assert.ok(!ini(snapshot(sale, KIT({}, { ibsCbs: false }), () => null)).includes("IBSCBS"));
  assert.ok(!ini(snapshot(sale, KIT({ ibsCbs: null }, { ibsOptions: { ...DEFAULT_OPTIONS, defaultCode: "exigir" } }), () => null, JUN)).includes("IBSCBS"));
  assert.throws(() => snapshot(sale, KIT({ ibsCbs: null }, { strict: true, ibsOptions: { ...DEFAULT_OPTIONS, defaultCode: "exigir" } }), () => null, JUN), /cClassTrib[^]*recusa nota com perfil incompleto/);
});

test("CSOSN 900 e CST 90 destacam ICMS; CST 60 com alíquota sobrando não", () => {
  const simple = ini(snapshot(sale, KIT({ csosn: "900", icms: 180_000 }, { ibsCbs: false }), () => null));
  assert.match(simple, /CSOSN=900\nmodBC=3\nvBC=25\.00\npICMS=18\.0000\nvICMS=4\.50/);
  for (const [cst, want] of [["90", "4.50"], ["60", "0.00"], ["00", "4.50"]] as const) {
    const s = snapshot(sale, KIT({ cst, icms: 180_000 }, { crt: "3", ibsCbs: false }), () => null);
    assert.equal(/\nvICMS=(\d+\.\d\d)\nvPIS/.exec(ini(s))![1], want, cst);
  }
  for (const cst of ["20", "10", "70", "51"]) { // Regime Normal como no StarChef: destacam o ICMS do perfil
    const s = snapshot(sale, KIT({ cst, icms: 180_000 }, { crt: "3", ibsCbs: false }), () => null);
    assert.equal(/\nvICMS=(\d+\.\d\d)\nvPIS/.exec(ini(s))![1], "4.50", cst);
  }
  for (const cst of ["40", "41", "60"]) assert.doesNotThrow(() => snapshot(sale, KIT({ cst }, { crt: "3", ibsCbs: false }), () => null), cst);
  assert.throws(() => snapshot(sale, KIT({ cst: "2" }, { crt: "3", ibsCbs: false }), () => null), /CST 2 inválido/);
  const line: DocLine | undefined = snapshot(sale, KIT(), () => null).lines[0];
  assert.equal(line!.base, 2500);
});
