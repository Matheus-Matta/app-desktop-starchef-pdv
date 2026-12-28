/**
 * A loja de teste dos e2e de operação (3 PDVs na mesma rede contra o StarChef do Docker): prepara a loja (comandas
 * novas, cupons, terminais antigos desativados), a "internet" de cada PDV, a balança e o que um operador faz na tela.
 * Importar já prepara a loja (top-level await). Usado por operacao-3pdv e sync-offline.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, login as loginApi, sleep } from "./harness.mjs";

const BACKEND = Number(process.env.STARCHEF_TESTE_PORTA ?? 18090);
const API = `http://127.0.0.1:${BACKEND}/api/v1`;
if (!(await fetch(`http://127.0.0.1:${BACKEND}/health/`).then((r) => r.ok, () => false))) { console.error(`Backend de teste fora do ar na porta ${BACKEND}.`); process.exit(1); }

// ------------------------------------------------------------------ backend (admin, direto)
const tokens = {};
async function api(method, path, body, user = "admin") {
  tokens[user] ??= await loginApi(API, user);
  const r = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${tokens[user]}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}
const all = async (path) => { const out = []; for (let p = 1; p < 50; p++) { const d = await api("GET", `${path}${path.includes("?") ? "&" : "?"}page_size=100&page=${p}`); out.push(...d.results); if (!d.next) break; } return out; };

// ------------------------------------------------------------------ a "internet" de cada PDV
function relay() {
  const sockets = new Set();
  let on = true, mode = "ok", lost = 0;
  const server = createServer((c) => {
    if (!on) return c.destroy();
    const up = connect(BACKEND, "127.0.0.1");
    // "resposta perdida": o pedido chega inteiro ao StarChef, que grava; a resposta some no caminho (o PDV reenvia)
    if (mode === "lossy") up.once("data", () => { lost++; c.destroy(); up.destroy(); });
    sockets.add(c); sockets.add(up);
    const end = () => { c.destroy(); up.destroy(); sockets.delete(c); sockets.delete(up); };
    c.on("error", end); up.on("error", end); c.on("close", end); up.on("close", end);
    c.pipe(up); up.pipe(c);
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({
    url: `http://127.0.0.1:${server.address().port}/api/v1`,
    get on() { return on; },
    get lost() { return lost; },
    /** "ok" ou "lossy" (o StarChef recebe e grava, a resposta não volta). */
    // as conexões já abertas (o PDV as reaproveita) caem: o próximo envio abre outra, já no modo novo
    mode(v) { mode = v; for (const s of sockets) s.destroy(); },
    set(v) { on = v; if (!v) for (const s of sockets) s.destroy(); },
    close: () => { on = false; for (const s of sockets) s.destroy(); server.close(); },
  })));
}

// ------------------------------------------------------------------ balança de teste (Filizola por TCP)
async function fakeScale() {
  const sockets = new Set();
  const scale = { frame: null, port: 0 };
  const server = createServer((s) => { sockets.add(s); s.on("error", () => {}); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  scale.port = server.address().port;
  const timer = setInterval(() => { if (scale.frame) for (const s of sockets) s.write(scale.frame); }, 100);
  scale.grams = (g, stable = true) => { scale.frame = `${stable ? "S" : "U"}${String(g).padStart(6, "0")}\r`; };
  scale.close = () => { clearInterval(timer); for (const s of sockets) s.destroy(); server.close(); };
  return scale;
}

// ------------------------------------------------------------------ registro do que aconteceu
const log = [];
const step = async (name, fn) => {
  const t = Date.now();
  let timer;
  await Promise.race([fn(), new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(`passo travado há 5 min: ${name}`)), 300_000); })]).finally(() => clearTimeout(timer));
  log.push(name);
  console.log(`✔ ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
};
const R = { found: [] }; // o que deu errado e não devia (vai para o relatório no fim, sem parar o teste)
const note = (what) => { R.found.push(what); console.log(`✘ ${what}`); };

// ------------------------------------------------------------------ preparo da loja
const store = (await api("GET", "/restaurants/?page_size=10")).results.find((r) => r.trade_name === "Burger Palace");
const STORE = store.id;
const PRODUCTS = Object.fromEntries((await all(`/menu/products/?restaurant=${STORE}`)).map((p) => [p.internal_code, p]));
const price = (code) => Math.round(Number(PRODUCTS[code].current_price ?? PRODUCTS[code].sale_price) * 100);
/**
 * Caixas abertos ou esperando o gerente (o seed abre um sem terminal; o fechamento com diferença destes testes fica
 * "pending_manager_approval"): libera todos. No começo, senão nenhum PDV abriria o dele; no fim, para os outros testes
 * que usam este backend (tela-morre, real) não encontrarem o Caixa Principal ocupado.
 */
async function releaseOpen(reason) {
  for (const x of (await all(`/cash-register/?restaurant=${STORE}`)).filter((x) => !/^(closed|cancel)/.test(String(x.status)))) {
    await api("POST", `/cash-register/${x.id}/force-release/`, { reason }).catch((e) => console.log(`(caixa ${x.id}: ${e.message.slice(0, 120)})`));
  }
}
await releaseOpen("preparo do teste de 3 PDVs");
// terminais das rodadas anteriores (perfis apagados): o gerente os desativa no StarChef, senão contam na maioria da loja
for (const t of (await all(`/pdv-terminals/?restaurant=${STORE}&is_active=true`))) await api("PATCH", `/pdv-terminals/${t.id}/`, { is_active: false });
// comandas novas a cada rodada (o backend de teste não precisa ser zerado entre uma e outra)
// uma rodada que parou no meio deixa item em aberto: pula para a próxima faixa de 12 comandas vazias
const existing = new Map((await all(`/commands/?restaurant=${STORE}`)).map((c) => [Number(c.number), c]));
const busy = async (n) => existing.has(n) && (await api("GET", `/commands/${existing.get(n).id}/items/`)).items.length > 0;
let FIRST = 1000 + Math.floor((Date.now() / 1000) % 800) * 20;
for (let k = 0; k < 40; k++, FIRST = 1000 + ((FIRST - 1000 + 20) % 16000)) {
  let free = true;
  for (let i = 0; i < 12 && free; i++) if (await busy(FIRST + i)) free = false;
  if (free) break;
  assert.ok(k < 39, "nenhuma faixa de comandas vazia (backend limpo: down -v)");
}
const NUMBERS = Array.from({ length: 12 }, (_, i) => FIRST + i);
const CARDS = {};
for (const n of NUMBERS) CARDS[n] = existing.get(n) ?? await api("POST", "/commands/", { restaurant: STORE, number: n });
const coupons = new Map((await all(`/promotions/coupons/?restaurant=${STORE}`)).map((c) => [c.code, c]));
if (!coupons.has("DEZ10")) await api("POST", "/promotions/coupons/", { restaurant: STORE, code: "DEZ10", name: "Dez por cento", discount_kind: "percent", discount_value: "10.00", is_enabled: true });
if (!coupons.has("MENOS5")) await api("POST", "/promotions/coupons/", { restaurant: STORE, code: "MENOS5", name: "Cinco reais", discount_kind: "amount", discount_value: "5.00", minimum_order_value: "30.00", is_enabled: true });
console.log(`loja ${store.trade_name}: comandas ${NUMBERS[0]}–${NUMBERS.at(-1)}, cupons DEZ10 e MENOS5, taxa ${store.default_service_fee_percent}%`);

// ------------------------------------------------------------------ os 3 PDVs
const base = join(tmpdir(), "starchef-3pdv");
rmSync(base, { recursive: true, force: true });
const scale = await fakeScale();
const PDV = [
  { n: 1, user: "garcom.joao", role: "balança" },
  { n: 2, user: "caixa.maria", role: "caixa", station: "Caixa Principal", opening: "200,00", openingCents: 20000 },
  { n: 3, user: "admin", role: "caixa", station: "Caixa Delivery", opening: "150,00", openingCents: 15000 },
];
for (const p of PDV) {
  p.net = await relay();
  p.profile = join(base, `pdv${p.n}`);
  mkdirSync(p.profile, { recursive: true });
  writeFileSync(join(p.profile, "config.json"), JSON.stringify({ apiUrl: p.net.url }));
}
const env = (p) => ({ STARCHEF_REDE: "1", ...(p.n === 1 ? { STARCHEF_E2E_SCALE_PORT: String(scale.port) } : {}) });

// ------------------------------------------------------------------ como um operador mexe na tela
const ui = (app) => ({
  fill: async (label, text) => { await app.js(`(() => { const e = document.querySelector('[aria-label="${label}"]'); e.focus(); e.select(); })()`); await app.type(text); },
  click: (text, scope = "[data-dialog]") => app.js(`(() => { const b = [...document.querySelectorAll('${scope} button')].find((b) => b.textContent.trim().replace(/^(Alt|Ctrl|Shift)\\+\\w/, '').startsWith(${JSON.stringify(text)}) && !b.disabled); if (!b) throw new Error('sem botão ' + ${JSON.stringify(text)} + ': ' + [...document.querySelectorAll('${scope} button')].map((b) => b.textContent.trim()).filter(Boolean).join(' | ')); b.click(); return true; })()`),
  has: (text, scope = "body") => app.js(`document.querySelector('${scope}')?.textContent.includes(${JSON.stringify(text)}) ?? false`),
  choose: (label, value) => app.js(`(() => { const e = document.querySelector('[aria-label="${label}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event('change', { bubbles: true })); })()`),
  alert: () => app.js("[...document.querySelectorAll('[role=alert]')].map((a) => a.textContent.trim()).filter(Boolean).join(' | ')"),
  screens: () => app.js("[...document.querySelectorAll('[data-dialog]')].map((d) => (d.querySelector('h2')?.textContent ?? '?')).join(' > ')"),
});
const bridge = async (app, expr) => { const r = await app.js(expr); if (!r?.ok) throw new Error(`${expr}: ${r?.error}`); return r.data; };
const counts = (app) => bridge(app, "window.starchef.sync.counts()");

async function login(p, { wrong = false } = {}) {
  const u = ui(p.app);
  await p.app.until("!!document.querySelector('[data-login=form]')", `PDV ${p.n}: tela de entrada`);
  if (wrong) { // usuário distraído: senha errada primeiro
    await u.fill("Usuário", p.user);
    await u.fill("Senha", "admin1234");
    await p.app.key("Enter");
    await p.app.until("/incorret/.test(document.querySelector('[role=alert]')?.textContent ?? '')", `PDV ${p.n}: senha errada recusada`);
  }
  await u.fill("Usuário", p.user);
  await u.fill("Senha", "admin12345");
  await p.app.key("Enter");
  await p.app.until("!!document.querySelector('[data-login=choose]') || (!!document.querySelector('[role=status]') && !document.querySelector('[data-login]'))", `PDV ${p.n}: entrar`);
  if (await p.app.js("!!document.querySelector('[data-login=choose]')")) await u.click("Burger Palace", "[data-login=choose]");
  await p.app.until("!document.querySelector('[data-login]') && document.body.textContent.includes('Burger Palace') && document.body.textContent.includes('Online')", `PDV ${p.n}: na loja, online`);
}

async function openCash(p) {
  const u = ui(p.app);
  await p.app.until("!!document.querySelector('[data-lock]')", `PDV ${p.n}: bloqueado com o caixa fechado`);
  await p.app.key("Enter");
  await p.app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Abrir caixa'", `PDV ${p.n}: abertura`);
  await p.app.until(`!document.querySelector('[data-dialog]').textContent.includes('Buscando seus caixas') && document.querySelector('[data-dialog]').textContent.includes(${JSON.stringify(p.station)})`, `PDV ${p.n}: caixa ${p.station} na tela`);
  const blocked = await u.alert();
  if (blocked) throw new Error(`PDV ${p.n}: abertura barrada: ${blocked}`);
  if (await p.app.js("!!document.querySelector('[data-dialog] select')")) {
    await p.app.js(`(() => { const s = document.querySelector('[data-dialog] select'); const o = [...s.options].find((o) => o.textContent.includes(${JSON.stringify(p.station)})); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, o.value); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  }
  await p.app.js("document.querySelector('[data-dialog] input:not([type=checkbox]):not([type=radio])')?.focus()");
  await p.app.type(p.opening);
  await p.app.key("Enter");
  await p.app.until("!document.querySelector('[data-dialog]') || !!document.querySelector('[data-opening-lock]')", `PDV ${p.n}: caixa aberto`);
  // a diferença com o último fechamento pode chegar do StarChef só depois: espera a abertura chegar lá
  for (let i = 0; i < 40 && !(await p.app.js("!!document.querySelector('[data-opening-lock]')")); i++) {
    const c = await counts(p.app);
    if (c.pending + c.blocked === 0 && i > 3) break;
    await sleep(250);
  }
  if (await p.app.js("!!document.querySelector('[data-manager-only]')")) {
    // caixa sem cargo de gerente e loja sem senha do restaurante: o gerente aprova no StarChef e o PDV libera sozinho
    assert.equal(await p.app.js("!!document.querySelector('[data-opening-lock] textarea')"), false, `PDV ${p.n}: sem campo para quem não pode autorizar`);
    // a diferença aparece aqui antes de a abertura chegar ao StarChef: espera o turno existir lá
    let station = null;
    for (let i = 0; i < 60 && !station?.current_session; i++) { if (i) await sleep(500); station = (await all(`/cash-stations/?restaurant=${STORE}`)).find((x) => x.name === p.station); }
    await api("POST", `/cash-register/${station.current_session.id}/approve/`, { reason: "gerente conferiu o troco" });
    await p.app.until("!document.querySelector('[data-opening-lock]')", `PDV ${p.n}: libera sozinho depois da aprovação no StarChef`);
    p.approvedBy = "StarChef";
  } else if (await p.app.js("!!document.querySelector('[data-opening-lock]')")) {
    // troco diferente do último fechamento: autoriza aqui. Distraído, aperta Autorizar sem escrever nada antes.
    await u.click("Autorizar", "[data-opening-lock]");
    await p.app.until("/observação/.test(document.querySelector('[data-opening-lock] [role=alert]')?.textContent ?? '')", `PDV ${p.n}: sem observação não autoriza`);
    await u.fill("Observação", "troco novo conferido com o gerente");
    await u.click("Autorizar", "[data-opening-lock]");
    await p.app.until("!document.querySelector('[data-dialog]')", `PDV ${p.n}: abertura autorizada`);
  }
}

// ------------------------------------------------------------------ o plano: o que cada comanda deve custar no fim
const lineTotal = (unitCents, qtyMilli) => Math.floor((unitCents * qtyMilli + 500) / 1000);
const percentOf = (cents, bp) => Math.floor((cents * bp + 5000) / 10000);
const FEE_BP = Math.round(Number(store.default_service_fee_percent) * 100);
const plan = Object.fromEntries(NUMBERS.map((n) => [n, { items: [], charges: [] }]));
const brl = (c) => `R$ ${(c / 100).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
const planned = (n, code, qtyMilli) => { const unitCents = price(code); plan[n].items.push({ code, qtyMilli, unitCents, cents: lineTotal(unitCents, qtyMilli), paid: false }); };
/** O que ainda está em aberto na comanda (menos os produtos que o operador desmarcou para cobrar depois). */
const due = (n, skip = []) => plan[n].items.filter((i) => !i.paid && !skip.includes(i.code));
const subtotalOf = (n, skip = []) => due(n, skip).reduce((a, i) => a + i.cents, 0);
/** Vendas de balcão (sem comanda): conferidas no StarChef junto com as das comandas. */
const counter = [];
const couponCents = (code, subtotal) => (code === "DEZ10" || code?.startsWith("UNICO") ? percentOf(subtotal, 1000) : code === "MENOS5" ? (subtotal >= 3000 ? 500 : 0) : 0);
const expected = (n, coupon, { fee = true, skip = [] } = {}) => { const sub = subtotalOf(n, skip); return sub - couponCents(coupon, sub) + (fee ? percentOf(sub, FEE_BP) : 0); };

// ------------------------------------------------------------------ PDV 1: Balança Rápida
const quickStep = (s, what) => PDV[0].app.until(`document.querySelector('[data-quick-step]')?.dataset.quickStep === '${s}'`, what ?? `balança rápida em ${s}`);
async function openQuickScale() {
  const app = PDV[0].app, u = ui(app);
  if (await app.js("!!document.querySelector('[data-quick-step]')")) return;
  await app.key("F8");
  await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Mais'", "menu Mais");
  await u.click("Balança Rápida");
  await quickStep("weight");
  const kilo = PRODUCTS["BP-KILO"].id;
  if ((await app.js("document.querySelector('[aria-label=\"Produto por quilo\"]').value")) !== kilo) await u.choose("Produto por quilo", kilo);
}
/** Um prato: coloca, espera parar, passa o cartão, tira o prato. */
async function plate(n, grams, { card = String(n) } = {}) {
  const app = PDV[0].app;
  await openQuickScale();
  await app.until("/Coloque o prato/.test(document.querySelector('[data-quick-step]').textContent)", "balança vazia");
  scale.grams(grams - 37, false); // ainda balançando
  await sleep(400);
  assert.equal(await app.js("document.querySelector('[data-quick-step]').dataset.quickStep"), "weight", "peso oscilando não pesa");
  scale.grams(grams);
  await quickStep("command", `prato de ${grams} g parado pede o cartão`);
  const shown = await app.js("document.querySelector('[data-quick-total]').textContent.replace(/\u00a0/g, ' ')");
  assert.equal(shown, brl(lineTotal(price("BP-KILO"), grams)), `total do prato de ${grams} g`);
  const newest = "document.querySelector('[data-weighed]')?.dataset.weighing ?? ''", before = await app.js(newest);
  await app.burst(card);
  if (card !== String(n)) return; // cartão errado: quem chama confere
  // "Lançado" fica 1,5 s na tela: com o PC carregado a sondagem pode não ver; a lista dos últimos pratos fica.
  await app.until(`(${newest}) !== '${before}' && document.querySelector('[data-weighed]').dataset.weighed === '${n}'`, `prato na comanda ${n} (${await ui(app).alert()} ${await app.js("document.querySelector('[data-quick-step]')?.textContent")})`);
  planned(n, "BP-KILO", grams);
  scale.grams(0);
  await app.until("/Coloque o prato/.test(document.querySelector('[data-quick-step]').textContent)", "prato retirado");
}

// ------------------------------------------------------------------ PDV 2 e 3: comandas
const commandsOpen = (app) => app.js("!!document.querySelector('[aria-label=Comanda]') && !document.querySelector('[data-quick-step]')");
async function openCommand(p, n) {
  const app = p.app, u = ui(app);
  if (await app.js("!!document.querySelector('[aria-label=\"Produto da comanda\"]')")) { await app.key("Escape"); await app.until("!document.querySelector('[aria-label=\"Produto da comanda\"]')", `PDV ${p.n}: volta à lista`); }
  if (!(await commandsOpen(app))) { await app.key("F4"); await app.until("!!document.querySelector('[aria-label=Comanda]')", `PDV ${p.n}: comandas (${await u.screens()})`); }
  await u.fill("Comanda", String(n));
  await app.key("Enter");
  for (let i = 0; i < 100 && !(await app.js("!!document.querySelector('[aria-label=\"Produto da comanda\"]')")); i++) await sleep(100);
  if (!(await app.js("!!document.querySelector('[aria-label=\"Produto da comanda\"]')"))) throw new Error(`PDV ${p.n}: comanda ${n} não abriu: ${await u.alert()} | ${(await app.js("document.querySelector('[data-dialog]')?.textContent ?? ''")).slice(0, 300)}`);
}
const itemCount = (app) => app.js("document.querySelectorAll('aside[aria-label=\"Itens da comanda\"] [data-command-item]').length");
async function drink(p, n, code, { times = 1 } = {}) {
  const app = p.app, u = ui(app);
  await openCommand(p, n);
  for (let k = 0; k < times; k++) {
    const before = await itemCount(app);
    await u.fill("Produto da comanda", code);
    await app.key("Enter");
    for (let i = 0; i < 30 && !(await app.js("!!document.querySelector('[data-options-price]')")) && (await itemCount(app)) === before; i++) await sleep(100);
    if (await app.js("!!document.querySelector('[data-options-price]')")) await u.click("Confirmar");
    await app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] [data-command-item]').length > ${before}`, `PDV ${p.n}: ${code} na comanda ${n} (${await u.alert()})`);
    planned(n, code, 1000);
  }
}
const totalShown = (app) => app.js("document.querySelector('[aria-live=polite]')?.textContent.replace(/\u00a0/g, ' ') ?? ''");
/** Cobra a comanda inteira: Cobrar → venda → pagamento (cupom e formas) → concluir. */
async function charge(p, n, { coupon = null, pays, wrongCoupon = null, reserved = null, fee = true, skip = [] } = {}) {
  const app = p.app, u = ui(app);
  await openCommand(p, n);
  const open = due(n).length, items = due(n, skip);
  await app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] [data-command-item]').length === ${open}`, `PDV ${p.n}: comanda ${n} com ${open} itens`)
    .catch(async (e) => { throw new Error(`${e.message.split("\n")[0]} | no fim: ${await itemCount(app)} itens: ${await app.js("[...document.querySelectorAll('aside[aria-label=\"Itens da comanda\"] [data-command-item]')].map((x) => x.innerText.replace(/\\s+/g, ' ')).join(' / ')")}; aviso: ${await app.js("document.querySelector('[data-command-hold]')?.textContent ?? ''")}`); });
  if (await app.js("document.querySelector('[data-command-lan]')?.dataset.commandLan === 'reserve'")) {
    // sem internet: os caixas da loja combinam quem cobra; este reserva
    await u.click("Reservar para cobrar");
    await app.until("document.querySelector('[data-command-lan]')?.dataset.commandLan === 'mine'", `PDV ${p.n}: comanda ${n} reservada (${await u.alert()})`);
    await reserved?.();
  }
  const hold = await app.js("document.querySelector('[data-command-hold]')?.textContent ?? ''");
  if (hold) throw new Error(`PDV ${p.n}: comanda ${n} segurada: ${hold}`);
  // a conta é dividida: desmarca o que fica para depois
  for (const code of skip) await app.js(`[...document.querySelectorAll('input[aria-label="Cobrar ${PRODUCTS[code].name}"]')].filter((x) => x.checked).forEach((x) => x.click())`);
  if (skip.length) await app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] input[type=checkbox]:checked').length === ${items.length}`, `PDV ${p.n}: ${items.length} itens marcados para cobrar`);
  await u.click("Ir para pagamento");
  for (let i = 0; i < 60 && (await app.js("document.querySelector('[data-dialog] h2')?.textContent")) !== "Pagamento"; i++) await sleep(100);
  assert.equal(await app.js("document.querySelector('[data-dialog] h2')?.textContent"), "Pagamento", `PDV ${p.n}: pagamento (${await app.footer()})`);
  if (!fee) { // o cliente não quer pagar a taxa de serviço
    await app.js("document.querySelector('[aria-label=\"Taxa de serviço\"]').click()");
    await app.until("document.querySelector('[aria-label=\"Taxa de serviço\"]').checked === false", `PDV ${p.n}: taxa retirada`);
  }
  if (wrongCoupon) {
    await u.fill("Código do cupom", wrongCoupon);
    await app.key("Enter");
    await app.until("!!document.querySelector('[aria-label=\"Cupom de desconto\"] [role=alert]')", `PDV ${p.n}: cupom ${wrongCoupon} recusado`);
  }
  if (coupon) {
    await u.fill("Código do cupom", coupon);
    await app.key("Enter");
    await app.until(`document.querySelector('[aria-label="Cupom de desconto"]').textContent.includes('${coupon} ·')`, `PDV ${p.n}: cupom ${coupon} aplicado (${await u.alert()})`);
  }
  const want = expected(n, coupon, { fee, skip });
  await app.until(`document.querySelector('[aria-label=Valor]')?.value === '${(want / 100).toFixed(2).replace(".", ",")}'`, `PDV ${p.n}: comanda ${n} a pagar ${brl(want)} (tela: ${await app.js("document.querySelector('[aria-label=Valor]')?.value")})`);
  let paid = 0;
  for (const [k, [method, cents]] of pays(want).entries()) {
    await u.choose("Forma de pagamento", method);
    await u.fill("Valor", (cents / 100).toFixed(2).replace(".", ","));
    await app.key("Enter");
    paid += cents;
    if (k === pays(want).length - 1) { await sleep(200); await app.key("Enter"); }
  }
  await app.until("!document.querySelector('[data-dialog]:not([data-lock])')", `PDV ${p.n}: venda da comanda ${n} concluída (${await u.alert()} | ${await app.footer()})`);
  const sale = (await bridge(app, "window.starchef.sales.recent()"))[0];
  assert.equal(sale.totalCents, want, `PDV ${p.n}: venda gravada da comanda ${n}`);
  plan[n].charges.push({ pdv: p.n, sale: sale.id, coupon, total: want, items: items.length, pays: pays(want), change: Math.max(0, paid - want) });
  for (const i of items) i.paid = true;
  p.cashIn = (p.cashIn ?? 0) + pays(want).filter(([m]) => m === "cash").reduce((a, [, c]) => a + c, 0) - Math.max(0, paid - want);
}

/** Fecha o caixa pela página do Caixa (F6): conta e informa. Com diferença: autoriza (gerente) ou deixa para o gerente. */
async function closeCash(p, countedCents) {
  const app = p.app, u = ui(app);
  await app.key("F6");
  await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Caixa'", `PDV ${p.n}: página do Caixa`);
  await u.click("Fechar caixa");
  await app.until("[...document.querySelectorAll('[data-dialog] h2')].some((h) => h.textContent === 'Fechar caixa')", `PDV ${p.n}: fechar caixa`);
  // sangria e suprimento sem a senha do restaurante: a tela lembra que o StarChef só conta os aprovados
  for (let i = 0; i < 20 && p.movements && !(await app.js("!!document.querySelector('[data-unapproved]')")); i++) await sleep(100);
  p.unapprovedWarn = Number(await app.js("document.querySelector('[data-unapproved]')?.dataset.unapproved ?? 0"));
  await u.fill("Dinheiro contado na gaveta (R$)", (countedCents / 100).toFixed(2).replace(".", ","));
  await app.key("Enter");
  await app.until("!!document.querySelector('[data-divergence]') || [...document.querySelectorAll('[data-dialog] h2')].some((h) => h.textContent === 'Caixa fechado')", `PDV ${p.n}: fechamento (${await u.alert()})`);
  let divergent = false;
  if (await app.js("!!document.querySelector('[data-divergence]')")) {
    divergent = true;
    await app.key("Escape"); // distraído: Esc não pula a divergência
    assert.ok(await app.js("!!document.querySelector('[data-divergence]')"), `PDV ${p.n}: Esc não pula a divergência`);
    if (await app.js("!!document.querySelector('[data-divergence] [aria-label=Justificativa]')")) { await u.fill("Justificativa", "recontado duas vezes"); await app.key("Enter"); }
    else await u.click("Deixar para o gerente");
    await app.until("[...document.querySelectorAll('[data-dialog] h2')].some((h) => h.textContent === 'Caixa fechado')", `PDV ${p.n}: fechamento concluído (${await u.alert()})`);
  }
  await u.click("Concluir");
  await app.until("!document.querySelector('[data-dialog]:not([data-page]):not([data-lock])') || !!document.querySelector('[data-lock]')", `PDV ${p.n}: fechou`);
  return divergent;
}

/** Liga/desliga a internet: [PDV1, PDV2, PDV3]. */
async function internet(states, label) {
  PDV.forEach((p, i) => p.net.set(states[i]));
  console.log(`   internet: ${states.map((x, i) => `PDV ${i + 1} ${x ? "on" : "OFF"}`).join(", ")}${label ? ` — ${label}` : ""}`);
  await sleep(300);
}
/** Com internet: tudo o que está na fila chega ao StarChef (nada recusado). */
async function drained(p, ms = 120_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await p.app.js("window.starchef.sync.now()").catch(() => null);
    const c = await counts(p.app);
    if (c.pending + c.blocked === 0) return;
    if (c.blocked) throw new Error(`PDV ${p.n}: fila recusada: ${JSON.stringify((await bridge(p.app, "window.starchef.sync.list()")).filter((x) => x.status !== "sent").map((x) => [x.type, x.status, x.attempts, x.reason]))}`);
    await sleep(1000);
  }
  throw new Error(`PDV ${p.n}: fila não esvaziou: ${JSON.stringify(await counts(p.app))} ${JSON.stringify((await bridge(p.app, "window.starchef.sync.list()")).filter((x) => x.status !== "sent").slice(0, 8))}`);
}

/** O caixa já tem a cópia do StarChef destas comandas (com os itens): sem internet, consegue cobrá-las. */
async function copies(p, numbers, ms = 90_000) {
  const t = Date.now();
  for (const end = t + ms; Date.now() < end; await sleep(1000)) {
    const missing = [];
    for (const n of numbers) {
      const c = await p.app.js(`window.starchef.commands.find('${n}')`);
      const d = c.ok ? await p.app.js(`window.starchef.commands.items('${c.data.id}')`) : null;
      if (!d?.ok || /Falta baixar|não chegou a baixar/.test(d.data.command.hold ?? "")) missing.push(n);
    }
    if (!missing.length) return Date.now() - t;
  }
  throw new Error(`PDV ${p.n}: a cópia das comandas ${numbers.join(", ")} não chegou em ${ms / 1000} s sem Sincronizar`);
}

const lanPeers = async (p) => (await bridge(p.app, "window.starchef.lan.status()")).peers.filter((x) => x.connected).length;

export {
  launch, sleep, BACKEND, API, api, all, relay, fakeScale, log, step, R, note, store, STORE, PRODUCTS, price, FIRST, NUMBERS, CARDS, base, scale, PDV, env, ui, bridge, counts, login, openCash,
  lineTotal, percentOf, FEE_BP, plan, brl, planned, due, counter, subtotalOf, couponCents, expected, quickStep, openQuickScale, plate, commandsOpen, openCommand, itemCount, drink, totalShown, charge,
  closeCash, internet, drained, copies, lanPeers, releaseOpen,
};
