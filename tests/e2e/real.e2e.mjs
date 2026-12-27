/**
 * App real × backend StarChef v3 real (dev/backend-teste.compose.yml) × comunicador fiscal real com SEFAZ SIMULADA.
 * Nada vai à SEFAZ. Perfil temporário.   npm run test:e2e:real
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";

import Database from "better-sqlite3";

import { openCommunicator } from "./comunicador.ts";
import { launch, SCAN, sleep } from "./harness.mjs";

const API = process.env.STARCHEF_API ?? "http://127.0.0.1:18080/api/v1";
if (!(await fetch(API.replace(/\/api\/v1$/, "/health/")).then((r) => r.ok, () => false))) { console.error("Suba o backend de teste: docker compose -f dev/backend-teste.compose.yml up -d"); process.exit(1); }

const profile = mkdtempSync(join(tmpdir(), "starchef-real-"));
const keys = mkdtempSync(join(tmpdir(), "starchef-pfx-"));
const PASS = "senha-de-teste-1", pfx = join(keys, "teste.pfx");
const ossl = (...a) => execFileSync("openssl", a, { env: { ...process.env, MSYS_NO_PATHCONV: "1" }, stdio: "ignore" });
ossl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(keys, "k"), "-out", join(keys, "c"), "-days", "30", "-subj", "/C=BR/O=ICP-Brasil/CN=BURGER PALACE:11222333000181");
ossl("pkcs12", "-export", "-inkey", join(keys, "k"), "-in", join(keys, "c"), "-out", pfx, "-passout", `pass:${PASS}`);
writeFileSync(join(profile, "config.json"), JSON.stringify({ apiUrl: API }));
// O Comunicador Fiscal aberto à parte, como no PC da loja, com a SEFAZ simulada.
const comm = await openCommunicator(join(keys, "comunicador"), { simulator: true });
const xmlDir = join(keys, "XMLs");
const ENV = { ...comm.env, STARCHEF_E2E_PFX: pfx, STARCHEF_E2E_XML_DIR: xmlDir };

// Impressora de rede de teste: guarda tudo o que "sairia no papel".
const paper = [];
const printer = createServer((c) => { const j = []; c.on("data", (d) => j.push(d)); c.on("end", () => paper.push(Buffer.concat(j).toString("latin1"))); c.on("error", () => {}); });
await new Promise((ok) => printer.listen(0, "127.0.0.1", ok));
const printed = async (re, what) => { for (let i = 0; i < 50; i++) { const j = paper.find((x) => re.test(x)); if (j) return j; await sleep(100); } throw new Error(`não imprimiu: ${what}\n${paper.join("\n=====\n")}`); };
const tokens = {}; // um login por usuário: o servidor limita logins por minuto
const api = async (path, user) => {
  tokens[user] ??= (await (await fetch(`${API}/auth/login/`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: user, password: "admin12345", no_cookie: true }) })).json()).access;
  const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${tokens[user]}` } });
  assert.ok(r.ok, `${path}: ${r.status}`);
  return r.json();
};
/** Escrita como admin (só no backend de teste): a senha do restaurante entra e sai pelo próprio cadastro da loja. */
const adminSend = async (method, path, body) => {
  await api("/menu/products/?page_size=1", "admin");
  const r = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${tokens.admin}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${await r.text()}`);
};
const STORE_PASS = "4321";
let storeId = null;
// A API do StarChef não apaga a senha (vazio mantém a atual): no backend de teste, apaga direto no banco do contêiner.
const storePassword = async (value) => {
  if (value) return adminSend("PATCH", `/restaurants/${storeId}/`, { cash_action_password: value });
  execFileSync("docker", ["exec", process.env.STARCHEF_TEST_CONTAINER ?? "starchef-desktop-teste-backend-1", "python", "manage.py", "shell", "-c", `from apps.restaurants.models import Restaurant; Restaurant.all_objects.filter(pk="${storeId}").update(cash_action_password="")`], { stdio: "ignore" });
};
/** Diálogo de cancelamento: motivo pronto e, se pedir, a senha do restaurante. */
const confirmReason = async (password) => {
  await app.until("!!document.querySelector('[data-approval] [data-reason]')", "diálogo com motivo");
  await app.js("document.querySelector('[data-approval] [data-reason]').click()");
  if (password) await fill("Senha do restaurante", password);
  await app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()");
  await app.until("!document.querySelector('[data-approval]')", "fechar o cancelamento");
};
const synced = async () => {
  await app.js("window.starchef.sync.now()");
  for (let i = 0; i < 100; i++) { const c = (await app.js("window.starchef.sync.counts()")).data; if (c.pending + c.blocked === 0) return; if (c.blocked) break; await sleep(200); }
  throw new Error(JSON.stringify((await app.js("window.starchef.sync.list()")).data.filter((x) => x.status !== "sent")));
};
let n = 0, app, firstOrder, series;
const startedAt = new Date().toISOString();
let opened = []; // sessões de caixa que esta rodada abriu: liberadas no fim, para a próxima rodada abrir de novo
/** Admin no StarChef com resposta JSON (aprovar a abertura, liberar a sessão no fim). */
const adminJson = async (method, path, body) => {
  await api("/menu/products/?page_size=1", "admin");
  const r = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${tokens.admin}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return r.json().catch(() => ({}));
};
/** F6 › abre com R$ 100,00. O backend de teste guarda os fechamentos de outras rodadas: se o troco não confere, o gerente aprova no StarChef. */
const openCash = async () => {
  await app.key("F6");
  await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Abrir caixa' && !document.querySelector('[data-dialog]').textContent.includes('Buscando seus caixas')", "janela de abertura");
  await app.js("document.querySelector('[data-dialog] input:not([type=checkbox]):not([type=radio])')?.focus()");
  await app.type("100,00");
  await app.key("Enter");
  const lock = "!!document.querySelector('[data-opening-lock], [data-manager-only]')";
  await app.until(`!document.querySelector('[data-dialog]:not([data-lock])') || ${lock}`, "abrir caixa")
    .catch(async (e) => { throw new Error(`${e.message} Janela: ${await app.js("document.querySelector('[data-dialog]')?.textContent ?? ''")}`); });
  for (let i = 0; i < 40 && !opened.length; i++) {
    if (i) await sleep(500);
    opened = ((await adminJson("GET", "/cash-stations/?page_size=100")).results ?? []).filter((x) => (x.current_session?.opened_at ?? "") >= startedAt).map((x) => x.current_session.id);
  }
  for (let i = 0; i < 12 && !(await app.js(lock)); i++) await sleep(250);
  if (await app.js(lock)) {
    for (const id of opened) await adminJson("POST", `/cash-register/${id}/approve/`, { reason: "gerente conferiu o troco" });
    await app.until(`!(${lock})`, "libera depois da aprovação no StarChef");
  }
};
const step = async (name, fn) => { await fn(); n++; console.log(`✔ ${name}`); };
const total = (v) => app.until(`document.querySelector('[aria-live=polite]').textContent.includes('${v}')`, `total ${v}`);
const fill = async (label, text) => { await app.js(`document.querySelector('[aria-label="${label}"]').select()`); await app.type(text); };
const info = async () => (await app.js("window.starchef.fiscal.info()")).data;
const save = () => app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.trim() === 'Salvar').click()");
const toPay = async () => { for (let i = 0; i < 40; i++) { await sleep(150); await app.key("Enter"); if (await app.js("document.querySelector('[data-dialog] h2')?.textContent === 'Pagamento'")) return; } throw new Error("pagamento não abriu: " + await app.footer()); };
const pay = async (value) => { await toPay(); await fill("Valor", value); await app.key("Enter"); await app.key("Enter"); await app.until("!document.querySelector('[data-dialog]:not([data-lock])')", "finalizar"); };
const more = async (name) => { await app.key("F8"); await app.js(`[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('${name}')).click()`); };
/** As notas deste terminal (a tela as lista em páginas: emitidas e com erro). */
const allDocs = async () => { const out = []; for (const list of ["issued", "failed"]) out.push(...(await app.js(`window.starchef.fiscal.documents({ list: "${list}", pageSize: 200 })`)).data.items); return out; };
const docs = async (status, count) => {
  for (let i = 0; i < 100; i++) { const d = (await allDocs()).filter((x) => x.status === status); if (d.length >= count) return d; await sleep(200); }
  throw new Error(`esperava ${count} nota(s) ${status}: ${JSON.stringify((await allDocs()))}`);
};

try {
  app = await launch(profile, ENV);
  await step("login real: senha errada recusada, caixa.maria entra no Burger Palace", async () => {
    await fill("Usuário", "caixa.maria");
    await fill("Senha", "errada");
    await app.key("Enter");
    await app.until("document.querySelector('[role=alert]')?.textContent === 'Usuário ou senha incorretos.'", "recusa");
    await fill("Senha", "admin12345");
    await app.key("Enter");
    await app.until("document.body.textContent.includes('Burger Palace') && document.body.textContent.includes('15 produtos') && document.body.textContent.includes('Online')", "entrar");
  });
  await step("kit fiscal veio do StarChef: emitente, ambiente, ID do CSC e séries usadas lá", async () => {
    await app.until("window.starchef.fiscal.info().then((r) => r.ok && !!r.data.kit && r.data.emitter.ok)", "kit e emissor");
    const i = await info();
    assert.deepEqual([i.kit.cnpj, i.kit.environment, i.kit.cscId, i.kit.uf, i.kit.missing, i.kit.backendSeries, i.emitter.engine, i.enabled], ["11222333000181", "2", "1", "RJ", [], [1], "simulador", false]);
  });
  await step("cadastro do StarChef alimenta o terminal: caixas do operador, balança e impressoras", async () => {
    assert.deepEqual((await app.js("window.starchef.cash.stations()")).data.map((x) => x.name), ["Caixa Principal"], "só o caixa em que a operadora está vinculada");
    const ref = (await app.js("window.starchef.hardware.reference()")).data;
    assert.deepEqual([ref.scales[0].port, ref.scales[0].protocol, ref.printers.map((x) => x.name).sort()], ["COM3", "toledo_prt2", ["Bar", "Caixa", "Cozinha"]]);
  });
  await step("tela de equipamentos: balança do cadastro do StarChef (travada) ou personalizada; impressora personalizada de rede", async () => {
    await more("Equipamentos");
    await app.until("document.querySelector('[aria-label=\"Origem da balança\"]')?.options.length > 1", "cadastro");
    const choose = (label, value) => app.js(`(() => { const e = document.querySelector('[aria-label="${label}"]'); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(e, ${value}); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await choose("Origem da balança", "e.options[1].value");
    await app.until("document.querySelector('[aria-label=\"Porta da balança\"]').value === 'COM3' && document.querySelector('[aria-label=\"Protocolo\"]').value === 'toledo' && document.querySelector('[aria-label=\"Porta da balança\"]').disabled", "balança do StarChef, travada");
    await choose("Origem da balança", "''"); // personalizada: volta a editar
    await app.until("!document.querySelector('[aria-label=\"Porta da balança\"]').disabled", "personalizada editável");
    await choose("Porta da balança", "''"); // sem balança física neste teste
    await app.js("[...document.querySelectorAll('[role=tab]')].find((t) => t.textContent.startsWith('Impressora')).click()");
    await choose("Conexão da impressora", "'network'");
    await fill("Endereço IP", "127.0.0.1");
    await fill("Porta TCP", String(printer.address().port));
    await app.js("document.querySelector('[aria-label=\"Abrir a gaveta em venda com dinheiro\"]').click()");
    await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent === 'Imprimir teste').click()");
    await printed(/TESTE DE IMPRESSAO/, "teste");
    await app.until("document.querySelector('[data-dialog] [role=alert]')?.textContent.includes('Teste enviado')", "fim do teste");
    // "Abrir gaveta" fica travado para a operadora: só gerente abre a gaveta sem venda
    await app.until("![...document.querySelectorAll('[data-dialog] button')].some((b) => b.disabled && b.textContent !== 'Abrir gaveta')", "botões livres");
    assert.equal(await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent === 'Abrir gaveta')?.disabled"), true, "operadora não abre a gaveta sem venda");
    await save();
    await app.until("!document.querySelector('[data-dialog]:not([data-lock])')", "salvar");
    const hw = (await app.js("window.starchef.hardware.settings()")).data;
    assert.deepEqual([hw.scale, hw.printer.connection, hw.printer.drawer], [null, "network", true]);
  });
  await step("série do StarChef e senha errada são recusadas na tela; o CSC vem do StarChef", async () => {
    await more("Nota fiscal");
    assert.equal(await app.dialog(), "Nota fiscal (NFC-e)");
    await app.until("!!document.querySelector('[aria-label=\"Série\"]')", "formulário");
    assert.equal(await app.js("!!document.querySelector('[aria-label=\"CSC\"], [aria-label=\"ID do CSC\"]')"), false, "o CSC não se digita no PDV");
    assert.ok(await app.js("document.querySelector('[data-dialog]').textContent.includes('(ID 1)')"), "ID do CSC do cadastro do StarChef");
    const alert = (t) => app.until(`document.querySelector('[data-dialog] [role=alert]')?.textContent.includes('${t}')`, t);
    if ((await info()).seriesFromServer) assert.equal(await app.js("document.querySelector('[aria-label=\"Série\"]').disabled"), true, "série dada pelo StarChef");
    else {
      await fill("Série", "1");
      await save();
      await alert("já é usada pelo StarChef");
      await fill("Série", "50");
    }
    series = Number(await app.js("document.querySelector('[aria-label=\"Série\"]').value"));
    await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('Escolher certificado')).click()");
    await app.until("document.querySelector('[data-dialog]').textContent.includes('teste.pfx')", "certificado escolhido");
    await fill("Senha do certificado", "errada");
    await save();
    await alert("enha");
    await fill("Senha do certificado", PASS);
    await app.js("document.querySelector('[aria-label=\"Emitir pelo Comunicador local\"]').click()");
  });
  await step("certificado e senha digitados, CSC do StarChef: emissão ligada", async () => {
    await save();
    await app.until("window.starchef.fiscal.info().then((r) => r.ok && r.data.ready)", "fiscal pronto")
      .catch(async (e) => { throw new Error(`${e.message} Tela: ${await app.js("(document.querySelector('[data-dialog]:not([data-lock])')?.innerText ?? 'sem janela').slice(0, 1500)")} Info: ${JSON.stringify({ ...(await info()), documents: undefined })}`); });
    // salvou: a janela fecha e a senha não fica em lugar nenhum da tela
    await app.until("!document.querySelector('[aria-label=\"Senha do certificado\"]')?.value", "a senha sai da tela");
    assert.equal(/senha-de-teste/.test(JSON.stringify(await info())), false);
    if (await app.js("!!document.querySelector('[data-dialog]:not([data-lock])')")) await app.key("Escape");
  });
  await step("venda por EAN e por peso com CPF: nota autorizada com número da série do terminal", async () => {
    await openCash();
    await app.scan("7891000100103");
    await total("7,00");
    await app.scan("BP-KILO");
    assert.equal(await app.dialog(), "Pesagem — Refeição por Kilo");
    await app.key("F2");
    await app.type("0,450");
    await app.key("Enter");
    await total("38,46");
    await app.key("u", 2, 85);
    await app.type("52998224725");
    await app.key("Enter");
    await pay("50,00");
    assert.equal(await app.focus(), SCAN);
    await docs("authorized", 1); // a nota sai antes do DANFE (o erro mostra as notas)
    const danfe = await printed(new RegExp(`NFC-e n. 1 Serie ${series}\\b`), "DANFE");
    for (const part of ["SEM VALOR FISCAL", "CPF: 52998224725", "TROCO", "Via Consumidor", "QR CODE INDISPONIVEL"]) assert.ok(danfe.includes(part), part);
    assert.ok(paper.some((j) => j.startsWith("\u001bp")), "gaveta abriu");
    const [d] = await docs("authorized", 1);
    assert.deepEqual([d.series, d.number, d.emissionType, d.accessKey.length], [series, 1, "1", 44]);
  });
  await step("a venda está no StarChef: paga, com itens, peso, CPF e o caixa certo", async () => {
    await synced();
    const sale = (await app.js("window.starchef.sync.list()")).data.find((x) => x.type === "sale.completed");
    assert.equal(sale.status, "sent");
    const orders = (await api("/orders/?ordering=-created_at&page_size=1", "admin")).results;
    const full = await api(`/orders/${orders[0].id}/`, "admin");
    assert.deepEqual([full.total, full.payment_status, full.order_type, full.service_fee, full.discount], ["38.46", "paid", "counter", "0.00", "0.00"]);
    assert.deepEqual(full.items.map((i) => Number(i.quantity)).sort(), [0.45, 1]);
    assert.deepEqual([full.payments.length, full.payments[0].amount, full.payments[0].change_amount], [1, "38.46", "11.54"]);
    assert.equal(full.fiscal, null, "o backend não emitiu uma segunda nota");
    firstOrder = full.id;
  });
  await step("caixa sem cargo de gerente: desconto e cancelar item com a senha do restaurante; o StarChef aceita a venda", async () => {
    storeId = (await app.js("window.starchef.session.current()")).data.restaurantId;
    // o backend de teste é dividido com outros testes (os de 3 PDVs deixam a senha): começa sem ela
    await storePassword("");
    await app.js("window.starchef.catalog.sync()");
    await app.until("window.starchef.session.current().then((r) => !r.data.cashPassword)", "loja começa sem senha");
    await app.scan("7891000200209");
    await total("5,00");
    await app.key("d", 2, 68);
    assert.equal(await app.dialog(), "Desconto");
    await fill("Senha do restaurante", "1234");
    await app.key("Enter");
    await app.until("/não tem senha do restaurante/.test(document.querySelector('[data-approval] [role=alert]')?.textContent ?? '')", "loja sem senha: não libera");
    await app.key("Escape");
    await storePassword(STORE_PASS);
    await app.js("window.starchef.catalog.sync()");
    await app.until("window.starchef.session.current().then((r) => r.data.cashPassword)", "hash da senha chegou");
    await app.scan("7891000200209");
    await total("10,00");
    await app.key("Delete");
    // venda ainda aberta (0.1.11+): cancelar item pede só o motivo, a senha fica para a venda concluída
    await app.until("!!document.querySelector('[data-approval] [data-reason]')", "cancelar item pede o motivo");
    assert.equal(await app.js("!!document.querySelector('[data-approval] [aria-label=\"Senha do restaurante\"]')"), false, "item da venda aberta sem senha");
    await confirmReason(null);
    await total("0,00"); // as duas leituras eram uma linha só (2 unidades)
    await app.scan("7891000200209");
    await total("5,00");
    await app.key("d", 2, 68);
    await fill("Senha do restaurante", "errada");
    await app.key("Enter");
    await app.until("/incorreta/.test(document.querySelector('[data-approval] [role=alert]')?.textContent ?? '')", "senha errada");
    await fill("Senha do restaurante", STORE_PASS);
    await app.key("Enter");
    await app.until("/^Desconto — item/.test(document.querySelector('[data-dialog] h2')?.textContent ?? '')", "valor do desconto");
    await app.type("1,00");
    await app.key("Enter");
    await total("4,00");
    await pay("4,00");
    await synced();
    const last = (await api("/orders/?ordering=-created_at&page_size=1", "admin")).results[0], o = await api(`/orders/${last.id}/`, "admin");
    assert.deepEqual([o.discount, o.total, o.payment_status], ["1.00", "4.00", "paid"]);
    // o cofre também guarda a chave que assina as vendas e a da rede da loja: o arquivo fica, cifrado, sem a senha legível
    if (existsSync(join(profile, "approvals.bin"))) assert.equal(readFileSync(join(profile, "approvals.bin")).includes(STORE_PASS), false, "a senha não fica legível no cofre");
    await storePassword("");
    await app.js("window.starchef.catalog.sync()");
    await app.until("window.starchef.session.current().then((r) => !r.data.cashPassword)", "loja sem senha de novo");
  });
  await step("queda do app: numeração continua, segredos continuam guardados", async () => {
    for (let i = 0; i < 150; i++) { // chave do cofre em disco (ver security/vault.ts)
      if (existsSync(join(profile, "Local State")) && readFileSync(join(profile, "Local State"), "utf8").includes("encrypted_key")) break;
      await sleep(100);
    }
    await app.kill();
    assert.ok((await comm.health()).ok, "o Comunicador Fiscal é outro programa: a queda do app não o derruba");
    app = await launch(profile, ENV);
    await app.until("window.starchef.fiscal.info().then((r) => r.ok && r.data.ready)", "fiscal pronto sem digitar nada de novo");
    await app.scan("7891000200209");
    await total("5,00");
    await pay("5,00");
    const list = await docs("authorized", 3);
    assert.deepEqual(list.map((d) => d.number).sort(), [1, 2, 3]);
    await synced();
    const before = (await api("/orders/?page_size=1", "admin")).count;
    await app.js("window.starchef.sync.now()");
    assert.equal((await api("/orders/?page_size=1", "admin")).count, before, "nada foi reenviado");
    assert.equal((await api(`/orders/${firstOrder}/`, "admin")).payments.length, 1);
  });
  await step("comanda pela tela: lança, desiste da cobrança sem perder o item e cobra com a taxa de serviço", async () => {
    const free = (await api("/commands/?status=free&page_size=1", "admin")).results[0];
    const button = (text) => app.js(`[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.trim().startsWith('${text}')).click()`);
    await app.key("F4");
    await app.until("!!document.querySelector('[aria-label=Comanda]')", "comandas");
    await fill("Comanda", String(free.number));
    await app.key("Enter");
    await app.until("!!document.querySelector('[aria-label=\"Produto da comanda\"]')", "comanda aberta");
    await fill("Produto da comanda", "BP-AGUA");
    await app.key("Enter");
    for (let i = 0; i < 20 && !(await app.js("!!document.querySelector('[data-options-price], [data-command-item]')")); i++) await sleep(100);
    if (await app.js("!!document.querySelector('[data-options-price]')")) await button("Confirmar"); // aceita observação
    for (let i = 0; i < 50 && !(await app.js("!!document.querySelector('[data-command-item]')")); i++) await sleep(100);
    assert.ok(await app.js("!!document.querySelector('[data-command-item]')"), await app.js("[...document.querySelectorAll('[data-dialog]')].map((d) => d.textContent).join(' | ')"));
    // 0.1.11+: a comanda é a própria tela de venda; "Ir para pagamento" leva direto ao pagamento
    const toPayment = async () => {
      await app.js("[...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('Ir para pagamento')).click()");
      await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Pagamento'", "pagamento da comanda");
    };
    await toPayment();
    await app.until("document.querySelector('[aria-label=Valor]').value === '5,50'", "água com a taxa de serviço");
    await app.key("Escape"); // desistiu de cobrar agora: o item continua na comanda
    await app.until("document.querySelector('[data-dialog] h2')?.textContent !== 'Pagamento'", "volta da cobrança");
    await synced();
    const left = await api(`/commands/${free.id}/items/`, "admin");
    assert.equal(left.items.length, 1, "desistir da cobrança não apaga da comanda");
    if (!(await app.js("!!document.querySelector('[aria-label=\"Produto da comanda\"]')"))) {
      await app.key("F4");
      await app.until(`!!document.querySelector('[data-command="${free.number}"]')`, "comanda em uso");
      await app.js(`document.querySelector('[data-command="${free.number}"]').click()`);
    }
    await app.until("document.querySelectorAll('[data-command-item]').length === 1", "itens");
    await toPayment();
    await app.js("document.querySelector('[aria-label=\"Taxa de serviço\"]').click()");
    await app.until("document.querySelector('[aria-label=Valor]').value === '5,00'", "taxa retirada");
    await app.js("document.querySelector('[aria-label=\"Taxa de serviço\"]').click()");
    await app.until("document.querySelector('[aria-label=Valor]').value === '5,50'", "taxa de volta");
    await fill("Valor", "5,50");
    await app.key("Enter");
    await app.key("Enter");
    await app.until("!document.querySelector('[data-dialog]:not([data-lock])')", "finalizar");
    await synced();
    assert.equal((await api(`/commands/${free.id}/items/`, "admin")).items.length, 0);
  });
  await step("sangria com a senha do restaurante: comprovante sai aqui, o StarChef aprova pela prova da senha; reimpressão sai como 2ª via", async () => {
    await storePassword(STORE_PASS);
    await app.js("window.starchef.catalog.sync()");
    await app.until("window.starchef.session.current().then((r) => r.data.cashPassword)", "hash da senha chegou");
    await app.key("F6");
    await app.until("!!document.querySelector('[data-drawer-hidden]')", "gaveta oculta para o caixa comum");
    await app.key("2", 1);
    await app.until("!!document.querySelector('[aria-label=\"Senha do restaurante\"]')", "sangria pede a senha");
    await fill("Valor retirado (R$)", "10,00");
    await fill("Motivo", "troco para o banco");
    await fill("Justificativa", "deposito do dia");
    await fill("Senha do restaurante", "errada");
    await app.key("Enter");
    await app.until("/incorreta/.test(document.querySelector('[data-dialog]:not([data-page]) [role=alert]')?.textContent ?? '')", "senha errada não registra");
    await fill("Senha do restaurante", STORE_PASS);
    await app.key("Enter");
    const paperOut = await printed(/COMPROVANTE DE SANGRIA DE CAIXA[\s\S]*Autorizado por: senha do restaurante[\s\S]*10,00[\s\S]*deposito do dia/, "comprovante de sangria");
    assert.equal(paperOut.includes(STORE_PASS), false);
    await synced();
    const remote = (await api("/cash-register/?status=open&page_size=50", "admin")).results.find((x) => opened.includes(x.id));
    const mov = (await api(`/cash-register/${remote.id}/`, "admin")).movements.find((m) => Number(m.amount) === -10);
    assert.equal(mov?.status, "approved", JSON.stringify(mov));
    const before = paper.length;
    await app.js("document.querySelector('[data-reprint] [data-doc=withdrawal]').click()");
    for (let i = 0; i < 50 && paper.length === before; i++) await sleep(100);
    assert.match(paper.at(-1) ?? "", /2a VIA[\s\S]*deposito do dia/);
    await storePassword("");
    await app.js("window.starchef.catalog.sync()");
    await app.until("window.starchef.session.current().then((r) => !r.data.cashPassword)", "loja sem senha de novo");
    await app.key("Escape");
  });
  await step("cancelamento pela tela só com a senha do restaurante: errada não toca a SEFAZ; certa estorna no StarChef", async () => {
    await storePassword(STORE_PASS);
    await app.js("window.starchef.catalog.sync()");
    await app.until("window.starchef.session.current().then((r) => r.data.cashPassword)", "hash da senha chegou"); // sem ele o cancelamento fica travado
    const button = (text) => app.js(`[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.trim() === '${text}').click()`);
    await app.key("F2");
    await app.until("document.querySelectorAll('[data-sale]').length === 4", "lista única: pedidos da loja com as vendas daqui, sem repetir");
    await app.until("[...document.querySelectorAll('[data-order]')].some((r) => !r.dataset.sale)", "pedidos de outros terminais na mesma lista");
    assert.equal(await app.js("document.querySelectorAll('[data-sale]').length"), 4, "sem repetir");
    await app.js("document.querySelector('[data-sale]').querySelectorAll('button')[1].click()");
    await app.until("!!document.querySelector('[aria-label=Motivo]')", "formulário");
    await fill("Motivo", "cliente desistiu da compra");
    assert.equal(await app.js("!!document.querySelector('[data-cancel-order] [aria-label=\"Usuário que autoriza\"]')"), false, "não há usuário e senha: só a senha do restaurante");
    for (const [password, ok] of [["errada", false], [STORE_PASS, true]]) {
      await fill("Senha do restaurante", password);
      await app.js("document.querySelector('[data-cancel-order]').closest('[role=dialog]').querySelector('footer [data-variant=danger]').click()");
      if (!ok) {
        await app.until("/incorreta/.test(document.querySelector('[data-cancel-order] [role=alert]')?.textContent ?? '')", "recusa");
        assert.equal((await docs("authorized", 4)).length, 4, "nada foi cancelado na SEFAZ");
      }
    }
    for (let i = 0; i < 50 && !(await app.js("!!document.querySelector('[data-sale=cancelled]')")); i++) await sleep(200);
    assert.ok(await app.js("!!document.querySelector('[data-sale=cancelled]')"), await app.js("document.querySelector('[data-dialog]')?.textContent"));
    await docs("cancelled", 1);
    const last = (await api("/orders/?ordering=-created_at&page_size=1", "admin")).results[0], o = await api(`/orders/${last.id}/`, "admin");
    assert.deepEqual([o.status, o.payment_status], ["cancelled", "refunded"]);
    await storePassword("");
    await app.key("Escape");
    await synced();
  });
  await step("pasta dos XMLs: as notas já emitidas e as próximas vão sozinhas para MMAAAA\\dia", async () => {
    const r = (await app.js("window.starchef.fiscal.xmlFolder()")).data;
    assert.deepEqual([r.path, r.error], [xmlDir, null]);
    const now = new Date(), day = join(xmlDir, `${String(now.getMonth() + 1).padStart(2, "0")}${now.getFullYear()}`, String(now.getDate()));
    const files = () => (existsSync(day) ? readdirSync(day) : []);
    const done = (await allDocs()).filter((d) => ["authorized", "cancelled"].includes(d.status)).length;
    assert.ok(files().filter((f) => f.endsWith("-nfe.xml")).length >= done, JSON.stringify(files()));
    assert.match(readFileSync(join(day, files().find((f) => f.endsWith("-nfe.xml"))), "utf8"), /<nfeProc>[\s\S]*<protNFe>/, "o XML com o protocolo (o da SEFAZ simulada é resumido)");
    await app.scan("7891000200209");
    await total("5,00");
    await pay("5,00");
    for (let i = 0; i < 100 && files().filter((f) => f.endsWith("-nfe.xml")).length <= done; i++) await sleep(300);
    assert.ok(files().filter((f) => f.endsWith("-nfe.xml")).length > done, "a nota nova foi gravada sozinha");
    await synced();
  });
  await step("banco: XML e evento gravados; nenhum segredo no SQLite", async () => {
    await app.kill();
    app = null;
    const dir = join(profile, "stores"), acc = readdirSync(dir)[0], store = readdirSync(join(dir, acc))[0];
    const db = new Database(join(dir, acc, store, "starchef.sqlite"), { readonly: true });
    const rows = db.prepare("SELECT status, xml, protocol FROM fiscal_documents").all();
    assert.ok(rows.length === 5 && rows.every((r) => ["authorized", "cancelled"].includes(r.status) && r.xml && r.protocol));
    assert.equal(db.prepare("SELECT count(DISTINCT entity_id) n FROM sync_outbox WHERE event_type='fiscal_document.updated'").get().n, 5);
    // O XML do evento de cancelamento só vem de comunicador novo (f472a79+): cada um guardado tem o seu arquivo na pasta.
    const now = new Date(), day = join(xmlDir, `${String(now.getMonth() + 1).padStart(2, "0")}${now.getFullYear()}`, String(now.getDate()));
    assert.equal(readdirSync(day).filter((f) => f.endsWith("-canc.xml")).length, db.prepare("SELECT count(*) n FROM fiscal_documents WHERE cancel_xml IS NOT NULL").get().n);
    assert.equal(db.prepare("SELECT count(*) n FROM fiscal_documents WHERE xml_saved IS NULL").get().n, 0, "todas gravadas na pasta");
    const dump = JSON.stringify(db.prepare("SELECT * FROM settings").all()) + JSON.stringify(db.prepare("SELECT payload FROM sync_outbox").all());
    assert.equal(/CSC-DE-TESTE|senha-de-teste|pfx_base64|admin12345|"4321"/.test(dump), false);
    assert.equal(/4321/.test(JSON.stringify(db.prepare("SELECT * FROM audit_logs").all())), false, "a senha do restaurante não vai à auditoria");
    db.close();
  });
  console.log(`\n${n} passos com backend real ok`);
} catch (e) {
  console.error("✖", e);
  process.exitCode = 1;
} finally {
  if (storeId) await storePassword("").catch(() => undefined); // o backend de teste volta como estava
  if (app) await app.kill();
  const mine = await adminJson("GET", "/cash-stations/?page_size=100").then((r) => (r.results ?? []).filter((x) => (x.current_session?.opened_at ?? "") >= startedAt).map((x) => x.current_session.id)).catch(() => []);
  for (const id of new Set([...opened, ...mine])) await adminJson("POST", `/cash-register/${id}/force-release/`, { reason: "fim do teste real" }).catch(() => undefined);
  printer.close();
  comm.stop();
  await sleep(800);
  for (const d of [profile, keys]) rmSync(d, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
