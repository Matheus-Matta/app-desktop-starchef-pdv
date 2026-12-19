import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, OfflineError } from "../src/main/backend/api.ts";
import type { ApiClient } from "../src/main/backend/api.ts";
import { open } from "../src/main/database/index.ts";
import type { Answer, FiscalTransport } from "../src/main/fiscal/communicator.ts";
import { type FiscalKit, saveKit } from "../src/main/fiscal/kit.ts";
import { certificateState, provisionCertificate } from "../src/main/fiscal/provision.ts";

const KIT = { restaurantId: "r", environment: "2", crt: "1", cscId: "1", offlineContingency: true, ibsCbs: false, backendSeries: [], provider: "acbrlib", portalUrl: "", defaultProfile: null, fetchedAt: "", configId: "cfg-1",
  issuer: { cnpj: "11222333000181", ie: "1", legalName: "LOJA", tradeName: "Loja", street: "R", number: "1", district: "C", city: "Rio", cityIbge: "3304557", uf: "RJ", zip: "22010000" }, profiles: {} } as unknown as FiscalKit;
const A1 = { configurado: true, mudou: true, sha256: "aa11", vence_em: "2027-03-01T00:00:00Z", pfx_base64: "UEZY", senha: "s3nh@" };

function rig(o: { present?: boolean; server?: (path: string) => unknown; accept?: boolean; cnpj?: [string, string]; identity?: string; twoStep?: { sha?: string } } = {}) {
  const h = open(":memory:");
  saveKit(h, o.cnpj ? { ...KIT, issuer: { ...KIT.issuer, cnpj: o.cnpj[0] } } : KIT);
  const gets: string[] = [], pushed: Record<string, unknown>[] = [], steps: string[] = [];
  let present = o.present ?? false;
  const api = { request: async (_m: string, path: string) => {
    gets.push(path);
    const r = o.server ? o.server(path) : A1;
    if (r instanceof Error) throw r;
    return r;
  } } as unknown as ApiClient;
  const ans = (status: number, data: Record<string, unknown>): Answer => ({ status, data, trusted: true, notSent: false });
  const transport: FiscalTransport = {
    health: async () => ({ ok: true, engine: "acbrlib", message: "" }),
    call: async (path, body) => {
      if (path === "/v1/config/ler") return ans(200, { emitentes: present ? [{ cnpj: o.cnpj?.[1] ?? "11.222.333/0001-81", certificado: { presente: true, vence_em: "2027-03-01" } }] : [] });
      if (path === "/v1/config/identidade" && o.identity) return ans(200, { chave: o.identity, algoritmo: "x25519-hkdf-sha256-aes256gcm-v1" });
      if (path === "/v1/config/emitente-envelope") { pushed.push(body); present = true; return ans(200, {}); }
      if (o.twoStep && path === "/v1/config/preparar") { steps.push("preparar"); return ans(200, { candidato: "c-1", cnpj: "11222333000181", sha256: o.twoStep.sha ?? "aa11" }); }
      if (o.twoStep && path === "/v1/config/ativar") { steps.push(`ativar:${String(body.candidato)}`); present = true; return ans(200, { sha256: o.twoStep.sha ?? "aa11" }); }
      if (o.twoStep && path === "/v1/config/descartar") { steps.push(`descartar:${String(body.candidato)}`); return ans(200, { descartado: true }); }
      if (path === "/v1/config/emitente") {
        pushed.push(body);
        if (o.accept === false) return ans(422, { erro: "configuracao", mensagem: "Senha do certificado inválida." });
        present = true;
        return ans(200, {});
      }
      return ans(404, {});
    },
  };
  const pausing = { ok: true, paused: 0, resumed: 0 };
  const run = (manager: boolean, force = false) => provisionCertificate({ h, api, transport, manager, operatorId: "u1", force,
    pause: async () => { pausing.paused++; return pausing.ok; }, resume: () => { pausing.resumed++; } });
  const audits = () => (h.raw.prepare("SELECT action, detail FROM audit_logs WHERE action LIKE 'fiscal.certificate%'").all() as { action: string; detail: string }[]);
  return { h, gets, pushed, run, audits, steps, pausing };
}

test("gerente no caixa: o A1 do StarChef vai direto ao comunicador; aqui fica só a impressão digital", async () => {
  const r = rig();
  const s = await r.run(true);
  assert.equal(s.status, "ok");
  assert.deepEqual(r.gets, ["/fiscal/config/cfg-1/desktop-certificate/"], "sem o A1 no comunicador, não diz que tem");
  assert.deepEqual(r.pushed, [{ cnpj: "11222333000181", certificado: { pfx_base64: "UEZY", senha: "s3nh@" } }]);
  assert.equal(s.sha256, "aa11");
  const saved = JSON.stringify(r.h.raw.prepare("SELECT value FROM settings WHERE key='fiscal.certificate'").get());
  assert.ok(!saved.includes("UEZY") && !saved.includes("s3nh@"), "nem o arquivo nem a senha ficam no banco");
  assert.ok(!JSON.stringify(r.audits()).includes("s3nh@"));
  assert.equal(r.audits()[0]!.action, "fiscal.certificate_provisioned");
});

test("A1 igual ao do StarChef: pergunta com a impressão digital e não tira outra cópia", async () => {
  const r = rig({ server: (p) => (p.includes("tenho=aa11") ? { configurado: true, mudou: false, sha256: "aa11", vence_em: A1.vence_em } : A1) });
  await r.run(true);
  r.pushed.length = 0;
  const s = await r.run(true);
  assert.equal(s.status, "ok");
  assert.equal(r.gets.at(-1), "/fiscal/config/cfg-1/desktop-certificate/?tenho=aa11");
  assert.equal(r.pushed.length, 0);
});

test("comunicador reinstalado (sem o emitente) com a impressão digital guardada: baixa de novo", async () => {
  const r = rig();
  await r.run(true);
  const fresh = rig({ present: false });
  fresh.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.certificate',?, 't')").run(JSON.stringify({ status: "ok", sha256: "aa11" }));
  await fresh.run(true);
  assert.deepEqual(fresh.gets, ["/fiscal/config/cfg-1/desktop-certificate/"], "sem ?tenho: o comunicador não tem");
  assert.equal(fresh.pushed.length, 1);
});

test("operador de caixa não baixa o A1: sem ele no comunicador, pede um gerente; com ele, segue", async () => {
  const sem = rig();
  const s = await sem.run(false);
  assert.equal(s.status, "needs_manager");
  assert.deepEqual(sem.gets, []);
  const com = rig({ present: true });
  assert.equal((await com.run(false)).status, "ok");
  assert.deepEqual(com.gets, []);
});

test("StarChef antigo (sem a rota), sem A1 cadastrado, sem rede e comunicador que recusa", async () => {
  assert.equal((await rig({ server: () => new ApiError(404, "Not found") }).run(true)).status, "old_server");
  assert.equal((await rig({ server: () => ({ configurado: false }) }).run(true)).status, "not_configured");
  const off = rig({ server: () => new OfflineError("sem rede") });
  assert.equal((await off.run(true)).status, "unknown", "sem rede nada muda");
  const bad = rig({ accept: false });
  const s = await bad.run(true);
  assert.equal(s.status, "refused");
  assert.match(s.message, /Senha do certificado inválida/);
  assert.equal(bad.audits()[0]!.action, "fiscal.certificate_refused");
  assert.equal(certificateState(bad.h).sha256, null, "o que não entrou no comunicador não fica como recebido");
});

test("CNPJ com letras (formato de 2026): o A1 que o comunicador já tem é achado, sem pedir gerente nem baixar de novo", async () => {
  const r = rig({ present: true, cnpj: ["12ABC345000188", "12.abc.345/0001-88"] });
  assert.equal((await r.run(false)).status, "ok", "operador de caixa: o A1 deste CNPJ está lá");
  const m = rig({ present: true, cnpj: ["12ABC345000188", "12.ABC.345/0001-88"], server: (p) => (p.includes("tenho=") ? { configurado: true, mudou: false, sha256: "aa11" } : A1) });
  await m.run(true);
  await m.run(true);
  assert.equal(m.pushed.length, 1, "uma vez para saber a impressão digital; depois, o mesmo A1 não vai de novo");
  assert.match(m.gets[1]!, /tenho=aa11/);
});

test("comunicador e StarChef com envelope: o A1 vem cifrado para a chave do comunicador e o PDV só repassa", async () => {
  const KEY = "a2V5LWRvLWNvbXVuaWNhZG9yLWRlLXRlc3RlLTMyYg==";
  const ENV = { v: 1, algoritmo: "x25519-hkdf-sha256-aes256gcm-v1", meta: { cnpj: "11222333000181" }, efemera: "e", nonce: "n", dados: "d" };
  const r = rig({ identity: KEY, server: (p) => (p.includes("chave=") ? { configurado: true, mudou: true, sha256: "aa11", vence_em: A1.vence_em, envelope: ENV } : A1) });
  const s = await r.run(true);
  assert.equal(s.status, "ok");
  assert.equal(new URL(`http://x${r.gets[0]}`).searchParams.get("chave"), KEY, "a pública do comunicador vai ao StarChef");
  assert.deepEqual(r.pushed, [{ envelope: ENV }], "só o envelope fechado vai ao comunicador");
  assert.match(r.audits()[0]!.detail, /cifrado para este comunicador/);
  // a próxima conferência: com o mesmo A1, só a impressão digital (e a chave) vão
  await r.run(true);
  assert.equal(new URL(`http://x${r.gets[1]}`).searchParams.get("tenho"), "aa11");
});

test("envelope em duas etapas: prepara, confere a impressão digital, para a fila, ativa e solta; nada fica no diário", async () => {
  const ENV = { v: 1 };
  const r = rig({ identity: "a2V5", twoStep: {}, server: (p) => (p.includes("chave=") ? { configurado: true, mudou: true, sha256: "aa11", vence_em: A1.vence_em, envelope: ENV } : A1) });
  assert.equal((await r.run(true)).status, "ok");
  assert.deepEqual(r.steps, ["preparar", "ativar:c-1"]);
  assert.deepEqual([r.pausing.paused, r.pausing.resumed], [1, 1], "a fila fiscal parou só durante a ativação");
  assert.equal(r.h.raw.prepare("SELECT count(*) n FROM settings WHERE key='fiscal.activation'").get()!.n, 0);
});

test("duas etapas: candidato que não é o A1 do StarChef é descartado; nota no meio adia; PDV que caiu no meio descarta o que sobrou", async () => {
  const ENV = { v: 1 };
  const server = (p: string) => (p.includes("chave=") ? { configurado: true, mudou: true, sha256: "aa11", vence_em: A1.vence_em, envelope: ENV } : A1);
  const bad = rig({ identity: "a2V5", twoStep: { sha: "outro" }, server });
  const s = await bad.run(true);
  assert.equal(s.status, "refused");
  assert.match(s.message, /não é o que o StarChef mandou/);
  assert.deepEqual(bad.steps, ["preparar", "descartar:c-1"]);

  const busy = rig({ identity: "a2V5", twoStep: {}, server });
  busy.pausing.ok = false;
  const later = await busy.run(true);
  assert.notEqual(later.status, "refused", "adiada não é recusa");
  assert.equal(busy.audits().length, 0, "nada de 'recusado' na auditoria");
  assert.deepEqual(busy.steps, ["preparar", "descartar:c-1"]);

  const crashed = rig({ identity: "a2V5", twoStep: {}, server });
  crashed.h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('fiscal.activation',?, 't')").run(JSON.stringify({ candidate: "velho", sha256: "aa11", at: "t" }));
  await crashed.run(true);
  assert.deepEqual(crashed.steps, ["descartar:velho", "preparar", "ativar:c-1"]);
});
