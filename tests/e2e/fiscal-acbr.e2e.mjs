/**
 * Comunicador e ACBrLib REAIS (o AcbrFiscal.exe do projeto do comunicador, ver comunicador.ts), com certificado de teste gerado na hora. Só contingência offline
 * (assina e valida o schema nesta máquina): NADA vai à SEFAZ. Requer o comunicador gerado e openssl.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EXE as exe, openCommunicator } from "./comunicador.ts";
import { accessKey, buildIni, snapshot, tzOffset } from "../../src/main/fiscal/ini.ts";
import { addItem, addPayment, newSale, setDiscount, setSurcharge } from "../../src/shared/sale.ts";

if (!existsSync(exe)) { console.log("pulado: AcbrFiscal.exe não encontrado (STARCHEF_FISCAL_EXE)"); process.exit(0); }
const dir = mkdtempSync(join(tmpdir(), "starchef-acbr-"));
const CNPJ = "11222333000181", PASS = "senha-de-teste-1";

export function testPfx(folder, cnpj = CNPJ, days = 30) {
  const env = { ...process.env, MSYS_NO_PATHCONV: "1" };
  const k = join(folder, "k.pem"), c = join(folder, "c.pem"), p = join(folder, `t-${cnpj}-${days}.pfx`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c, "-days", String(days), "-subj", `/C=BR/O=ICP-Brasil/CN=LOJA TESTE LTDA:${cnpj}`], { env, stdio: "ignore" });
  execFileSync("openssl", ["pkcs12", "-export", "-inkey", k, "-in", c, "-out", p, "-passout", `pass:${PASS}`], { env, stdio: "ignore" });
  rmSync(k);
  return p;
}

const kit = {
  restaurantId: "r", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, backendSeries: [1], provider: "manual", portalUrl: "", defaultProfile: "p", fetchedAt: "",
  issuer: { cnpj: CNPJ, ie: "11111111", legalName: "LOJA TESTE LTDA", tradeName: "Loja Teste", street: "Rua A", number: "10", district: "Centro", city: "Rio de Janeiro", cityIbge: "3304557", uf: "RJ", zip: "22010000" },
  profiles: { p: { id: "p", name: "Alimentação", ncm: "21069090", cest: "", cfop: "5102", origin: "0", csosn: "102", cst: "", icms: 0, pisCst: "49", pis: 0, cofinsCst: "49", cofins: 0, approx: 134500 } },
};
let sale = addItem(newSale("v"), { productId: "a", code: "BP-KILO", description: "Refeição por Kilo", unit: "KG", unitCents: 6990, qtyMilli: 450 }, "i1");
sale = setDiscount(addItem(sale, { productId: "b", code: "BP-REFRI", description: "Refrigerante Lata", unit: "UN", unitCents: 700, qtyMilli: 3000 }, "i2"), "i2", 100);
sale = setSurcharge(sale, "i1", 50);
sale = addPayment(addPayment(addPayment(sale, "voucher", 100, "vale"), "pix", 900, "p1"), "cash", 6000, "p2");

let c;
const step = async (name, fn) => { await fn(); console.log(`✔ ${name}`); };
try {
  c = await openCommunicator(join(dir, "dados"), { simulator: false });
  await step("comunicador real sobe com a ACBrLib", async () => {
    const h = await c.health();
    assert.deepEqual([h.ok, h.engine], [true, "acbrlib"], h.message);
  });
  const pfx = testPfx(dir);
  const emitter = (file, senha) => c.call("/v1/config/emitente", { cnpj: CNPJ, certificado: { pfx_base64: readFileSync(file).toString("base64"), senha }, csc: { id: "1", token: "CSC-DE-TESTE-0123456789" } });
  await step("senha errada e certificado de outro CNPJ são recusados", async () => {
    const wrong = await emitter(pfx, "errada");
    assert.deepEqual([wrong.status, wrong.data.motivo], [500, "senha_invalida"], JSON.stringify(wrong.data));
    const other = await emitter(testPfx(dir, "99888777000166"), PASS);
    assert.equal(other.data.motivo, "cnpj_diferente", JSON.stringify(other.data));
  });
  await step("certificado e CSC guardados cifrados; nada legível em disco", async () => {
    const a = await emitter(pfx, PASS);
    assert.equal(a.status, 200, JSON.stringify(a.data));
    assert.ok(a.data.emitentes[0].certificado.presente && a.data.emitentes[0].csc.configurado);
    const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    for (const f of walk(join(dir, "dados"))) {
      const text = readFileSync(f).toString("latin1");
      for (const secret of [PASS, "CSC-DE-TESTE", c.connection.token, c.vaultKey]) assert.equal(text.includes(secret), false, `${f} contém segredo`);
    }
  });
  await step("ACBrLib aceita o INI no schema oficial, assina, e a chave é a que calculamos", async () => {
    const issuedAt = new Date(), key = accessKey({ cityIbge: "3304557", issuedAt, cnpj: CNPJ, series: 50, number: 7, tpEmis: "9", cNF: "87654321" });
    const ini = buildIni(snapshot(sale, kit, () => null), { series: 50, number: 7, cNF: "87654321", issuedAt, tpEmis: "9", contingency: { at: issuedAt, reason: "Sem comunicacao com a SEFAZ no momento da venda" } });
    const a = await c.call("/v1/nfe/emitir", { modelo: "65", ambiente: "2", uf: "RJ", cnpj: CNPJ, fuso: tzOffset(issuedAt), ini, tp_emis: "9" });
    assert.equal(a.data.situacao, "contingencia", JSON.stringify(a.data).slice(0, 900));
    assert.equal(a.data.chave, key);
    assert.ok(/^https?:/.test(a.data.qrcode) && a.data.qrcode.includes("p="), "QR Code para o DANFE");
    const xml = a.data.xml;
    for (const part of ["<tpEmis>9</tpEmis>", "<vNF>51.96</vNF>", "<vTroco>18.04</vTroco>", "<tPag>17</tPag>", "<tPag>10</tPag>", "<tpIntegra>2</tpIntegra>", "<SignatureValue>", "<qCom>0.4500</qCom>"]) assert.ok(xml.includes(part), `${part}\n${xml}`);
  });
  await step("schema oficial aceita IBS/CBS (integral, redução, diferimento e sem valor), CSOSN 900 e CST 90", async () => {
    const issuedAt = new Date();
    const cases = [["1", { ibsCbs: { cst: "000", cclass: "000001", reduction: 0, deferral: 0 } }], ["1", { ibsCbs: { cst: "200", cclass: "200003", reduction: 600000, deferral: 0 } }], ["1", { ibsCbs: { cst: "510", cclass: "510001", reduction: 0, deferral: 500000 } }],
      ["1", { ibsCbs: { cst: "515", cclass: "515001", reduction: 600000, deferral: 500000 } }], ["1", { ibsCbs: { cst: "410", cclass: "410001", reduction: 0, deferral: 0 } }], ["1", { csosn: "900", icms: 180000 }], ["3", { cst: "90", icms: 180000, pisCst: "01", pis: 16500, cofinsCst: "01", cofins: 76000 }]];
    for (const [i, [crt, over]] of cases.entries()) {
      const k = { ...kit, crt, strict: false, ibsCbs: !!over.ibsCbs, profiles: { p: { ...kit.profiles.p, ...over } } };
      const ini = buildIni(snapshot(sale, k, () => null), { series: 50, number: 20 + i, cNF: "87654321", issuedAt, tpEmis: "9", contingency: { at: issuedAt, reason: "Sem comunicacao com a SEFAZ no momento da venda" } });
      const a = await c.call("/v1/nfe/emitir", { modelo: "65", ambiente: "2", uf: "RJ", cnpj: CNPJ, fuso: tzOffset(issuedAt), ini, tp_emis: "9" });
      assert.equal(a.data.situacao, "contingencia", `${JSON.stringify(over)}\n${JSON.stringify(a.data).slice(0, 700)}`);
      if (over.ibsCbs) {
        assert.ok(a.data.xml.includes(`<cClassTrib>${over.ibsCbs.cclass}</cClassTrib>`), "grupo no XML");
        if (over.ibsCbs.cst !== "410") for (const tag of ["<vCBS>", "<vIBSUF>", "<IBSCBSTot>"]) assert.ok(a.data.xml.includes(tag), `${over.ibsCbs.cst} ${tag}`);
      } else assert.ok(a.data.xml.includes("<pICMS>18.0000</pICMS>"), a.data.xml);
    }
  });
  const sim = await openCommunicator(join(dir, "sim"), { simulator: true });
  try {
    const ctx = { modelo: "65", ambiente: "2", uf: "RJ", cnpj: CNPJ, fuso: "-03:00" }, range = { ano: 26, serie: 50, numero_inicial: 7, numero_final: 9, justificativa: "numeros pulados por falha" };
    await sim.call("/v1/config/emitente", { cnpj: CNPJ, certificado: { pfx_base64: readFileSync(pfx).toString("base64"), senha: PASS }, csc: { id: "1", token: "CSC-DE-TESTE-0123456789" } });
    const a = await sim.call("/v1/nfe/inutilizar", { ...ctx, ...range });
    if (a.status === 404) console.log("  (emissor sem inutilização: versão anterior)");
    else await step("emissor real (SEFAZ simulada): inutiliza, repetir confirma, faixa inválida não sai", async () => {
      assert.deepEqual([a.trusted, a.data.situacao, a.data.cstat], [true, "inutilizada", "102"], JSON.stringify(a));
      assert.equal((await sim.call("/v1/nfe/inutilizar", { ...ctx, ...range })).data.cstat, "563");
      const bad = await sim.call("/v1/nfe/inutilizar", { ...ctx, ...range, numero_final: 5 });
      assert.deepEqual([bad.trusted, bad.data.erro], [true, "documento_invalido"], JSON.stringify(bad));
    });
  } finally { sim.stop(); }
  // O comunicador 1c97370 rotula isto como sem_comunicacao (bug dele); o serviço reconhece pelo texto (SCHEMA_ERROR).
  await step("documento inválido é recusado pelo schema, sem sair", async () => {
    const s = snapshot(sale, kit, () => null);
    s.lines[0].ncm = "1";
    const issuedAt = new Date();
    const a = await c.call("/v1/nfe/emitir", { modelo: "65", ambiente: "2", uf: "RJ", cnpj: CNPJ, fuso: tzOffset(issuedAt), tp_emis: "9", ini: buildIni(s, { series: 50, number: 8, cNF: "87654321", issuedAt, tpEmis: "9", contingency: { at: issuedAt, reason: "Sem comunicacao com a SEFAZ" } }) });
    assert.match(String(a.data.mensagem), /falha na valida.*NCM/is, JSON.stringify(a.data).slice(0, 400));
    assert.equal(a.data.situacao, undefined);
  });
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  c?.stop();
  await new Promise((r) => setTimeout(r, 1500));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
