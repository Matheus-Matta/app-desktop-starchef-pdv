/** A tela morre no meio da venda: ela volta sozinha e a venda está lá. Backend de teste em 18080. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, login, sleep } from "./harness.mjs";

const API = process.env.STARCHEF_API ?? "http://127.0.0.1:18080/api/v1";
const profile = mkdtempSync(join(tmpdir(), "starchef-morre-"));
writeFileSync(join(profile, "config.json"), JSON.stringify({ apiUrl: API }));
/** O gerente (admin) no StarChef: aprova a abertura com troco diferente do último fechamento. */
// Um login só (o servidor limita logins por minuto: com um por chamada, a busca da sessão aberta levava 429 e não aprovava).
let token = null;
const admin = async (method, path, body) => {
  token ??= await login(API, "admin");
  return (await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
};
const startedAt = new Date().toISOString();
let opened = []; // as sessões que este teste abriu: liberadas no fim, para a próxima rodada (e os outros testes) abrirem
/** Sem caixa aberto o PDV não vende: abre pela tela, como a operadora faria (o backend de teste guarda o estado de outras rodadas). */
async function openCash() {
  if (!(await app.js("!!document.querySelector('[data-lock]')"))) return;
  await app.key("Enter");
  await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Abrir caixa' && !document.querySelector('[data-dialog]').textContent.includes('Buscando seus caixas')", "abertura");
  const station = await app.js("document.querySelector('[data-dialog] select')?.selectedOptions[0]?.textContent ?? document.querySelector('[data-dialog]').textContent");
  await app.js("document.querySelector('[data-dialog] input:not([type=checkbox]):not([type=radio])')?.focus()");
  await app.type("100,00");
  await app.key("Enter");
  await app.until("!document.querySelector('[data-dialog]') || !!document.querySelector('[data-opening-lock], [data-manager-only]')", "caixa aberto").catch(async (e) => { throw new Error(`${e.message} Janela: ${await app.js("document.querySelector('[data-dialog]')?.textContent ?? ''")}`); });
  for (let i = 0; i < 120 && !(await app.js("!!document.querySelector('[data-opening-lock], [data-manager-only]')")); i++) await sleep(250);
  for (let i = 0; i < 40 && !opened.length; i++) {
    if (i) await sleep(500);
    opened = ((await admin("GET", "/cash-stations/?page_size=100")).results ?? []).filter((x) => station.includes(x.name) && x.current_session && (x.current_session.opened_at ?? "") >= startedAt).map((x) => x.current_session.id);
  }
  if (await app.js("!!document.querySelector('[data-opening-lock], [data-manager-only]')")) {
    // há caixas com o mesmo nome: aprova a sessão que esta rodada abriu
    for (const id of opened) await admin("POST", `/cash-register/${id}/approve/`, { reason: "gerente conferiu o troco" });
    await app.until("!document.querySelector('[data-opening-lock], [data-manager-only]')", "libera depois da aprovação no StarChef");
  }
}
const app = await launch(profile);
try {
  await app.js("document.querySelector('[aria-label=Usuário]').select()");
  await app.type("caixa.maria");
  await app.js("document.querySelector('[aria-label=Senha]').focus()");
  await app.type("admin12345");
  await app.key("Enter");
  await app.until("document.body.textContent.includes('produtos ·')", "entrar");
  await openCash();
  const live = "document.querySelector('[aria-live=polite]')?.textContent ?? ''";
  const empty = await app.js(live);
  await app.scan("BP-REFRI");
  // o preço vem do cardápio do backend de teste: vale o total que a tela mostrou antes de morrer
  await app.until(`(${live}) !== ${JSON.stringify(empty)} && /R\\$\\s*[1-9]/.test(${live})`, "item").catch(async (e) => { throw new Error(`${e.message} Tela: ${await app.js("document.body.innerText.slice(0, 600)")}`); });
  const before = (await app.js(live)).match(/R\$\s*[\d.,]+/)[0];
  await sleep(500);
  app.crash();
  // Espera a tela voltar e o aviso do processo principal chegar ao log (com o PC ocupado no meio da bateria, ler uma vez
  // só aos 6 s pegou a tela já recarregada, mas a linha do log ainda não).
  let d = null;
  for (let i = 0; i < 30; i++) {
    await sleep(i ? 500 : 6000);
    d = await app.diagnose();
    if (d.processo !== "vivo" || (d.telaRecarregou && /processo da tela terminou/.test((d.log ?? []).join()))) break;
  }
  assert.deepEqual([d.processo, d.telaRecarregou], ["vivo", true], JSON.stringify(d));
  assert.match(d.log.join(), /processo da tela terminou/, `log do app: ${d.fim}`);
  // a tela que voltou pode ainda estar carregando (PC ocupado): espera o total aparecer, em vez de ler uma vez só
  let total = "";
  for (let i = 0; i < 40 && !total.includes(before); i++) {
    if (i) await sleep(500);
    total = (await app.fresh("document.querySelector('[aria-live=polite]')?.textContent ?? document.body.textContent.slice(0, 80)")) ?? "";
  }
  assert.ok(total.includes(before), `${total} (esperado ${before}). Tela: ${await app.fresh("document.body.innerText.slice(0, 600)")}`);
  console.log("✔ a tela morreu, voltou sozinha e a venda foi recuperada");
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  await app.kill();
  // também a que abriu no StarChef mas a tela não confirmou a tempo
  const mine = await admin("GET", "/cash-stations/?page_size=100").then((r) => (r.results ?? []).filter((x) => (x.current_session?.opened_at ?? "") >= startedAt).map((x) => x.current_session.id)).catch(() => []);
  for (const id of new Set([...opened, ...mine])) await admin("POST", `/cash-register/${id}/force-release/`, { reason: "fim do teste da tela" }).catch(() => undefined);
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 }); } catch { /* limpeza */ }
}
