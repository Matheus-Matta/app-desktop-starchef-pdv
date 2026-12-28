/**
 * E2E do PDV no Electron real, pelo DevTools Protocol (sem dependência extra). Requer `electron-vite build` antes.
 * Usa um perfil temporário: não toca nos dados do usuário. Encerra SÓ o processo que abriu.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";

import { launch, SCAN, sleep } from "./harness.mjs";

const ACC = "aaaaaaaa-0000-4000-8000-000000000001", STORE = "bbbbbbbb-0000-4000-8000-000000000001";
/** Backend de teste com os contratos da release/v3.0.0 (login, refresh, menu/products). */
async function fakeBackend() {
  const p = (id, name, ean, cents, unit = "unit", over = {}) => ({ id: `cccccccc-0000-4000-8000-${id.padStart(12, "0")}`, name, internal_code: id, ean, current_price: (cents / 100).toFixed(2), pricing_unit: unit,
    is_active: true, restaurants: [STORE], available_for_counter: true, requires_variation: false, category_name: "Geral", ...over });
  const b = { notes: [], hits: 0, pushed: [], terminal: new Set(), tables: [], tableSubmits: [], products: [p("101", "Refrigerante Cola 350 ml", "7891000100103", 650), p("102", "Água mineral 500 ml", "7891000200202", 350),
    p("301", "Buffet por kg", "", 6990, "kg"), p("900", "Pizza com variação", "7891000900906", 5000, "unit", { requires_variation: true, allows_notes: true, variations: [{ id: "vg", name: "Grande", price_delta: "15.00", is_active: true }], addons: [{ id: "ab", name: "Borda", price: "8.00", is_active: true }] })] };
  const server = createHttp((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      b.hits++;
      if (!req.url.includes("/ws/")) b.terminal.add(req.headers["x-terminal-id"]); // o canal ao vivo (WebSocket) não é a API
      const path = new URL(req.url, "http://x").pathname.replace("/api/v1", "");
      const send = (status, data) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
      if (path === "/auth/login/") {
        const { username, password } = JSON.parse(raw);
        if (username !== "ana" || password !== "segredo123") return send(401, { success: false, status_code: 401, error: { code: "authentication_failed", message: { detail: "No active account found with the given credentials" } } });
        return send(200, { access: "acc", refresh: "ref", user: { id: "u1", username: "ana", email: "ana@x.com", name: "Ana Caixa", account_id: ACC, account_name: "Conta", restaurant_id: STORE, restaurant_name: "Cantina Teste", profile_type: b.profile ?? "manager" } });
      }
      if (req.headers.authorization !== "Bearer acc") return send(401, { success: false, status_code: 401, error: { code: "not_authenticated", message: "Autenticação necessária." } });
      if (path === "/menu/products/") return send(200, { count: b.products.length, next: null, results: b.products });
      // Os passos foram escritos para a frente de caixa (mercado); o último troca para o layout restaurante.
      if (path === `/restaurants/${STORE}/`) return send(200, { trade_name: "Cantina Teste", pdv_layout: b.layout ?? "market" });
      const page =(...results) => send(200, { count: results.length, next: null, results });
      if (path === "/cash-stations/") return page({ id: "st1", name: "Caixa 1", restaurant: STORE, operators: ["u1"] });
      if (path === "/payments/methods/") return page({ id: "m1", name: "Dinheiro", method_type: "cash", restaurant: STORE }, { id: "m2", name: "PIX", method_type: "pix", restaurant: STORE });
      if (path === "/cash-register/open/") { b.pushed.push(path); return send(201, { id: "rc1", status: b.cashStatus ?? "open" }); }
      if (path === "/orders/submit/") {
        const o = JSON.parse(raw);
        if (o.order_type === "table" && !o.payments?.length) { b.tableSubmits.push(o); return send(201, { order: { id: o.id, status: "open" } }); } // pedido de mesa aberto: não é venda
        b.pushed.push(path); return send(201, { order: { sequence: 1, total: o.expected_total, payment_status: "paid" } });
      }
      if (path === "/tables/") return page(...b.tables);
      const CARD = { id: "dddddddd-0000-4000-8000-000000000007", number: 7, code: "7000007", status: "occupied", pending_items: b.notes.length, pending_total: "0.00" };
      if (path === "/commands/") return page(...(!new URL(req.url, "http://x").searchParams.get("search") || [CARD.code, "7"].includes(new URL(req.url, "http://x").searchParams.get("search")) ? [CARD] : []));
      if (path === `/commands/${CARD.id}/items/`) {
        if (req.method === "POST") { b.notes.push(JSON.parse(raw)); return send(201, {}); }
        return send(200, { command: CARD, items: b.notes.map((n) => ({ id: n.id, product: n.product, product_name: "x", pricing_unit: "kg", quantity: n.quantity, unit_price: "10.00", total_price: (Number(n.quantity) * 10).toFixed(2), status: "pending" })) });
      }
      if (path.startsWith("/cash-register/")) { b.pushed.push(path); return send(200, { id: "rc1", status: b.cashStatus ?? "closed" }); }
      if (path === "/printers/" && b.printer) return page(b.printer);
      if (path === "/tables/sectors/") return page({ id: "sec", name: "Cozinha", restaurant: STORE }, { id: "bar", name: "Bar", restaurant: STORE });
      if (b.printer && path === `/printers/${b.printer.id}/`) {
        if (req.method === "PATCH") { b.printerSaved = JSON.parse(raw); Object.assign(b.printer, b.printerSaved, { sector_name: b.printerSaved.sector === "bar" ? "Bar" : "Cozinha" }); }
        return send(200, b.printer);
      }
      page();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  b.url = `http://127.0.0.1:${port}/api/v1`;
  b.stop = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  b.start = () => new Promise((r) => server.listen(port, "127.0.0.1", r));
  return b;
}

/** Balança de teste: transmite continuamente o quadro atual (protocolo Filizola) e conta os pedidos recebidos. */
async function fakeScale() {
  const sockets = new Set();
  const scale = { frame: null, requests: 0, port: 0, drop: () => { for (const s of sockets) s.destroy(); } };
  const server = createServer((s) => {
    sockets.add(s);
    s.on("data", (d) => { scale.requests += d.length; });
    s.on("error", () => {});
    s.on("close", () => sockets.delete(s));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  scale.port = server.address().port;
  const timer = setInterval(() => { if (scale.frame) for (const s of sockets) s.write(scale.frame); }, 100);
  scale.close = () => { clearInterval(timer); scale.drop(); server.close(); };
  return scale;
}

const steps = [];
const step = async (name, fn) => { await fn(); steps.push(name); console.log(`✔ ${name}`); };

const profile = mkdtempSync(join(tmpdir(), "starchef-e2e-"));
let app;
let scale;
const backend = await fakeBackend();
writeFileSync(join(profile, "config.json"), JSON.stringify({ apiUrl: backend.url }));
const login = async (password) => {
  await app.js("document.querySelector('[aria-label=Usuário]').select()");
  await app.type("ana");
  await app.js("document.querySelector('[aria-label=Senha]').select()");
  await app.type(password);
  await app.key("Enter");
};
/** Diálogo de cancelamento: escolhe o primeiro motivo pronto e confirma (gerente não digita senha). */
const confirmReason = async () => {
  await app.until("!!document.querySelector('[data-approval] [data-reason]')", "diálogo com motivo");
  await app.js("document.querySelector('[data-approval] [data-reason]').click()");
  await app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()");
  await app.until("!document.querySelector('[data-approval]')", "fechar o cancelamento");
};
/** Caixa fechado: o PDV fica bloqueado; Enter abre a abertura do caixa. */
const openCashNow = async (value) => {
  await app.until("!!document.querySelector('[data-lock]')", "PDV bloqueado com o caixa fechado");
  await app.key("Enter");
  assert.equal(await app.dialog(), "Abrir caixa");
  await app.type(value);
  await app.key("Enter");
  await app.until("!document.querySelector('[data-dialog]')", "caixa aberto");
};
// A busca do produto é assíncrona (e mais lenta logo depois de recarregar a tela): espera a pesagem abrir em vez de olhar uma vez só.
// telas carregadas na primeira abertura (lazy): esperam o arquivo chegar
const shown = (title) => app.until(`document.querySelector('[data-dialog] h2')?.textContent === ${JSON.stringify(title)}`, `abrir ${title}`);
const weighing = () => app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Pesagem — Buffet por kg'", "abrir a pesagem");
const inPdv = () => app.until("!!document.querySelector('[role=status]') && !document.querySelector('[role=status]').textContent.includes('Carregando')", "entrar no PDV");
const files = () => ["vault.bin", "config.json"].map((f) => (existsSync(join(profile, f)) ? readFileSync(join(profile, f)).toString("latin1") : "")).join("");
try {
  app = await launch(profile);
  await step("sem sessão só existe a tela de entrada; negócio recusado", async () => {
    assert.equal(await app.js("!!document.querySelector('[data-login=form]') && !document.querySelector('[role=status]')"), true);
    assert.deepEqual(await app.js("window.starchef.cash.open(100)"), { ok: false, error: "Entre no sistema para continuar." });
    assert.equal((await app.js("window.starchef.hardware.save({ scale: null, barcode: null })")).ok, false);
  });
  await step("IPC: sem sessão nada de negócio responde; argumento malformado nunca derruba nem vaza", async () => {
    const free = ["app", "config", "session", "update", "barcode.setContext", "hardware.ports", "printer.queues", "tef.abort", "sync.now", "scale.status", "scale.request", "scale.confirm", "scale.cancel", "fiscal.pickCertificate"];
    const probe = async (garbage) => app.js(`(async () => {
      const out = [];
      for (const [g, fns] of Object.entries(window.starchef)) for (const [n, fn] of Object.entries(fns)) {
        if (n.startsWith("on") || ${JSON.stringify(free)}.some((f) => f === g || f === g + "." + n)) continue;
        const args = ${garbage};
        out.push([g + "." + n, await fn(...args).then((r) => r && r.ok === false ? "refused: " + r.error : "ANSWERED", (e) => "THROWN " + e.message)]);
      }
      return out;
    })()`);
    for (const args of ["[]", "[null, null, null]", "[{ __proto__: null }, [], 'x'.repeat(5000)]", "['../../x', -1, { from: 1 }]"]) {
      const rows = await probe(args);
      assert.ok(rows.length > 35, String(rows.length));
      const bad = rows.filter(([, r]) => !r.startsWith("refused"));
      assert.deepEqual(bad, [], args);
      assert.equal(/node_modules|[A-Z]:\\\\|at \w+ \(|SQLITE/.test(JSON.stringify(rows)), false, "sem caminho, pilha ou erro de banco na tela");
    }
  });
  await step("servidor http fora da rede local é recusado", async () => {
    assert.equal((await app.js("window.starchef.config.set({ apiUrl: 'http://evil.example/api' })")).apiUrl.includes("evil"), false);
    assert.equal((await app.js(`window.starchef.config.set({ apiUrl: '${backend.url}' })`)).apiUrl, backend.url);
  });
  await step("senha errada não entra; certa entra na loja com o catálogo", async () => {
    await login("errada");
    await app.until("document.querySelector('[role=alert]')?.textContent === 'Usuário ou senha incorretos.'", "recusa");
    await login("segredo123");
    await inPdv();
    assert.ok(await app.js("document.body.textContent.includes('Cantina Teste') && document.body.textContent.includes('Ana Caixa') && document.body.textContent.includes('4 produtos')"));
    assert.equal(backend.terminal.size, 1);
  });
  await step("caixa fechado: PDV bloqueado, leitura e atalhos de venda recusados; Enter abre o caixa", async () => {
    await app.until("!!document.querySelector('[data-lock]')", "bloqueio");
    await app.burst("7891000100103");
    assert.match(await app.footer(), /abra o caixa/);
    await app.key("d", 2, 68);
    await app.key("F2");
    assert.equal(await app.dialog(), "Abra o caixa para iniciar", "nada abre por cima do bloqueio");
    assert.equal(await app.total(), "R$ 0,00");
    await app.key("F8");
    assert.equal(await app.dialog(), "Mais", "configurar o terminal continua possível");
    await app.key("Escape");
    await openCashNow("100,00");
    assert.equal(await app.focus(), SCAN);
  });
  await step("segredos: senha e token não ficam legíveis em disco nem chegam à tela", async () => {
    const disk = files();
    assert.ok(disk.length > 100);
    for (const secret of ["segredo123", '"acc"', '"ref"', "access"]) assert.equal(disk.includes(secret), false, secret);
    const seen = JSON.stringify([await app.js("window.starchef.session.current()"), await app.js("window.starchef.config.get()")]);
    assert.equal(/acc"|"ref"|hash|salt/.test(seen), false);
  });
  await step("com sessão aberta o servidor não pode ser trocado", async () => {
    assert.equal((await app.js("window.starchef.config.set({ apiUrl: 'https://outro.example/api' })")).apiUrl, backend.url);
  });
  await step("variação obrigatória, adicional e observação: preço certo; sem escolher não entra", async () => {
    await app.scan("2*7891000900906");
    await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Pizza com variação'", "opções");
    await app.key("Enter");
    assert.ok(await app.js("document.querySelector('[data-dialog] [role=alert]').textContent.includes('Escolha uma variação')"));
    await app.js("document.querySelector('[aria-label=Grande]').click()");
    await app.js("document.querySelector('[aria-label=Borda]').click()");
    await app.js("document.querySelector('[aria-label=Observação]').focus()");
    await app.type("sem cebola");
    await app.key("Enter");
    await app.until("document.querySelector('[aria-live=polite]').textContent.includes('146,00')", "2 × 73,00");
    await app.key("o", 2, 79);
    await app.until("document.querySelector('[aria-label=Borda]')?.checked && document.querySelector('[aria-label=Observação]').value === 'sem cebola'", "reabrir escolhas");
    await app.js("document.querySelector('[aria-label=Borda]').click()");
    await app.key("Enter");
    await app.until("document.querySelector('[aria-live=polite]').textContent.includes('130,00')", "2 × 65,00");
    await app.key("n", 2, 78);
    assert.equal(await app.dialog(), "Cancelar venda");
    await app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()");
    assert.match(await app.js("document.querySelector('[data-approval] [role=alert]')?.textContent ?? ''"), /motivo/, "sem motivo não cancela");
    await confirmReason();
  });
  await step("renderer isolado: sem require/process e só a ponte tipada", async () => {
    assert.equal(await app.js("typeof require + typeof process"), "undefinedundefined");
    assert.deepEqual(await app.js("Object.keys(window.starchef).sort()"), ["app", "approval", "barcode", "cash", "catalog", "commands", "config", "coupons", "customers", "display", "fiscal", "hardware", "kitchen", "lan", "orders", "printer", "quickScale", "reports", "sales", "scale", "session", "sync", "tables", "tef", "update"]);
  });
  await step("caixa aberto: a leitura entra na venda", async () => {
    await app.scan("7891000100103");
    assert.equal(await app.total(), "R$ 6,50");
    assert.equal(await app.focus(), SCAN);
  });
  await step("mesmo produto bipado em sequência e quantidade*código", async () => {
    for (const c of ["7891000100103", "7891000100103", "2*102"]) await app.scan(c);
    // a leitura vai ao processo principal e volta: espera o total (leitura perdida continua falhando aqui, por tempo)
    await app.until("document.querySelector('[aria-live=polite]').textContent.includes('26,50')", "total 26,50");
    assert.equal(await app.total(), "R$ 26,50");
    assert.deepEqual(await app.js("[...document.querySelectorAll('[aria-label=\"Mais um\"]')].map((b) => b.previousElementSibling.textContent)"), ["3", "2"], "o mesmo produto soma na linha, não cria outra");
  });
  // O Chromium leva ~10 s para gravar a chave do cofre numa instalação nova (ver security/vault.ts).
  for (let i = 0; i < 150; i++) {
    const ls = join(profile, "Local State");
    if (existsSync(ls) && readFileSync(ls, "utf8").includes("encrypted_key")) break;
    await sleep(100);
  }
  await step("queda do processo: venda em andamento volta do disco", async () => {
    await sleep(300);
    await app.kill();
    app = await launch(profile);
    assert.equal(await app.footer(), "Venda em andamento recuperada.");
    assert.equal(await app.total(), "R$ 26,50");
    assert.ok(await app.js("document.body.textContent.includes('Caixa 1 · aberto')"));
  });
  await step("suspensa sobrevive à queda e é recuperada", async () => {
    await app.key("g", 2, 71);
    await sleep(300);
    await app.kill();
    app = await launch(profile);
    assert.equal(await app.total(), "R$ 0,00");
    await app.key("G", 10, 71);
    await app.key("Enter", 0, 13);
    await app.js("document.querySelector('[data-dialog] tbody button')?.click()");
    await app.until("document.querySelector('[aria-live=polite]').textContent.includes('26,50')", "recuperar suspensa");
  });
  await step("PIX acima do restante é recusado DENTRO do diálogo; CPF abre por cima do pagamento", async () => {
    await sleep(450);
    await app.key("Enter");
    assert.equal(await app.dialog(), "Pagamento");
    await app.key("u", 2, 85);
    await app.until("document.querySelector('[data-dialog]:not([data-page]) h2')?.textContent === 'CPF/CNPJ na nota'", "CPF por cima");
    assert.equal(await app.js("!!document.querySelector('[aria-label=Recebimento]') && !document.querySelector('[aria-label=\"Resumo da venda\"]')"), true, "o pagamento continua na tela");
    await app.key("Escape");
    assert.equal(await app.js("!!document.querySelector('[aria-label=Recebimento]') && !document.querySelector('[data-dialog]:not([data-page])')"), true, "Esc fecha só o CPF");
    await app.key("2", 1);
    await app.js("document.querySelector('[aria-label=Valor]').select()");
    await app.type("99,00");
    await app.key("Enter");
    assert.ok(await app.js("document.querySelector('[data-dialog]').textContent.includes('troco só em dinheiro')"));
  });
  await step("dinheiro com troco finaliza só pelo teclado e devolve o foco à leitura", async () => {
    await app.key("1", 1);
    await app.js("document.querySelector('[aria-label=Valor]').select()");
    await app.type("30,00");
    await app.key("Enter");
    await app.key("Enter");
    await app.until("!document.querySelector('[data-dialog]')", "finalizar");
    assert.equal(await app.footer(), "Venda nº 1 concluída: R$ 26,50 · troco R$ 3,50.");
    assert.equal(await app.focus(), SCAN);
  });
  await step("produto por peso: 0,450 kg × R$ 69,90 = R$ 31,46", async () => {
    await app.scan("301");
    await weighing();
    await app.key("Enter"); // sem balança não há o que confirmar
    assert.equal(await app.dialog(), "Pesagem — Buffet por kg");
    await app.key("F2");
    assert.equal(await app.dialog(), "Peso — Buffet por kg");
    await app.type("0,450");
    await app.key("Enter");
    assert.equal(await app.total(), "R$ 31,46");
  });
  await step("não fecha o caixa com venda aberta; fecha depois com a diferença certa", async () => {
    await app.key("F6");
    await app.key("3", 1);
    await app.type("126,50");
    await app.key("Enter");
    assert.ok(await app.js("document.querySelector('[data-dialog]').textContent.includes('antes de fechar o caixa')"));
    await app.key("Escape");
    assert.equal(await app.dialog(), "Caixa", "Esc fecha a operação, a página do caixa fica");
    await app.key("Escape");
    await app.key("Delete");
    await confirmReason();
    await app.key("F6");
    await app.key("3", 1);
    await app.type("126,00");
    await app.key("Enter");
    // contado diferente do esperado: só sai autorizando (sem senha nesta loja, só a justificativa)
    await app.until("!!document.querySelector('[data-divergence]')", "divergência");
    await app.key("Escape");
    assert.ok(await app.js("!!document.querySelector('[data-divergence]')"), "Esc não pula a autorização");
    await app.js("document.querySelector('[data-divergence] [aria-label=Justificativa]').focus()");
    await app.type("Troco conferido duas vezes");
    await app.key("Enter");
    await app.until("!!document.querySelector('[data-closing]')", "fechamento");
    const shown = (await app.js("document.querySelector('[data-closing]').textContent")).replace(/\s/g, " ");
    assert.match(shown, /Contado: R\$.126,00/);
    assert.equal(/126,50|0,50/.test(shown), false, "gerente que não é administrador fecha às cegas");
  });
  await step("banco: 1 venda, eventos na ordem, íntegro", async () => {
    await app.until("window.starchef.sync.counts().then((r) => r.ok && r.data.pending === 0 && r.data.blocked === 0)", "enviar tudo");
    await app.kill();
    app = null;
    const db = new Database(join(profile, "stores", ACC, STORE, "starchef.sqlite"), { readonly: true });
    assert.equal(db.prepare("SELECT count(*) n FROM sales").get().n, 1);
    assert.deepEqual(db.prepare("SELECT event_type e FROM sync_outbox ORDER BY seq").all().map((r) => r.e), ["cash.opened", "sale.completed", "cash.closed", "cash.approval"]); // a divergência autorizada no fechamento vai junto
    assert.deepEqual(db.prepare("SELECT DISTINCT store_id s, operator_id o FROM sync_outbox").all(), [{ s: STORE, o: "u1" }]);
    assert.ok(db.prepare("SELECT product_id p FROM sale_items").all().every((r) => r.p.startsWith("cccccccc")));
    assert.deepEqual(backend.pushed, ["/cash-register/open/", "/orders/submit/", "/cash-register/rc1/close/", "/cash-register/rc1/"], "caixa, venda e fechamento chegaram ao servidor, uma vez cada; a autorização só confere (lá o fechamento não ficou esperando o gerente)");
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    db.close();
  });

  // ---------- Fase 5: sem servidor ----------
  await backend.stop();
  app = await launch(profile);
  await step("servidor fora do ar: reabre na sessão, vende do catálogo local", async () => {
    await inPdv();
    assert.ok(await app.js("document.body.textContent.includes('Offline')"));
    await openCashNow("126,00"); // abrir o caixa não depende do servidor (o fundo é o contado no último fechamento: confere aqui)
    await app.scan("7891000200202");
    await app.until("document.querySelector('[aria-live=polite]').textContent.includes('3,50')", "vender offline");
    await app.key("Delete");
    await confirmReason();
  });
  await step("login offline: senha errada não entra, certa entra", async () => {
    await app.js("window.starchef.session.logout()");
    await app.until("!!document.querySelector('[data-login=form]')", "sair");
    await login("errada");
    await app.until("document.querySelector('[role=alert]')?.textContent === 'Usuário ou senha incorretos.'", "recusa offline");
    await login("segredo123");
    await inPdv();
    assert.ok(await app.js("document.body.textContent.includes('Offline')"));
  });
  await step("servidor volta: novo login fica online e traz o preço novo", async () => {
    await backend.start();
    backend.products[1].current_price = "4.00";
    await app.js("window.starchef.session.logout()");
    await app.until("!!document.querySelector('[data-login=form]')", "sair");
    await login("segredo123");
    await inPdv();
    await app.until("document.body.textContent.includes('Online')", "online");
    await app.scan("102");
    await app.until("document.querySelector('[aria-live=polite]').textContent.includes('4,00')", "preço novo");
    await app.key("Delete");
    await confirmReason();
  });
  await app.kill();

  // ---------- Fase 4: leitor e balança (balança de teste por socket) ----------
  scale = await fakeScale();
  app = await launch(profile, { STARCHEF_E2E_SCALE_PORT: String(scale.port) });
  const total = (v) => app.until(`document.querySelector('[aria-live=polite]').textContent.includes('${v}')`, `total ${v}`);
  const weigh = (s) => app.until(`document.querySelector('[data-weigh]')?.dataset.weigh === '${s}'`, `pesagem em ${s}`);
  const configure = async (autoConfirm, mode = "passive") => {
    const r = await app.js(`window.starchef.hardware.save({ scale: { port: 'COM9', baudRate: 9600, protocol: 'filizola', mode: '${mode}', autoConfirm: ${autoConfirm}, toleranceGrams: 2, settleMs: 600 },
      barcode: { clipboard: false, labels: [{ prefix: '20', productDigits: 5, valueDigits: 5, kind: 'weight', checkDigit: true }, { prefix: '21', productDigits: 5, valueDigits: 5, kind: 'price', checkDigit: true }] } })`);
    assert.equal(r.ok, true, r.error);
    // Espera a tela NOVA (outro timeOrigin): com o PC ocupado o recarregamento demorava a começar, o teste via a tela velha
    // pronta, lia o 301 nela e a leitura se perdia no recarregamento.
    const before = await app.js("performance.timeOrigin");
    await app.js("void setTimeout(() => location.reload(), 0)");
    for (let i = 0; i < 100; i++) {
      await sleep(200);
      if ((await app.js("performance.timeOrigin").catch(() => before)) !== before) break;
    }
    await app.until("!!document.querySelector('[role=status]') && !document.querySelector('[role=status]').textContent.includes('Carregando')", "recarregar");
  };
  const ean = (d) => d + ((10 - ([...d].reduce((s, c, i) => s + Number(c) * (i % 2 ? 3 : 1), 0) % 10)) % 10);

  await step("leitor sem foco no campo: rajada com Enter e com Tab entram na venda", async () => {
    await app.js("document.querySelector('button[title^=\"Tela cheia\"]').focus()");
    await app.burst("7891000100103");
    await total("6,50");
    await app.burst("7891000100103", "Tab");
    await total("13,00");
    await app.js("document.querySelector('button[title^=\"Tela cheia\"]').focus()");
    await app.burst("7891000100103", "Tab");
    await total("19,50");
  });
  await step("leitor dentro do diálogo de desconto é barrado e o valor digitado é preservado", async () => {
    await app.key("d", 2, 68);
    await app.type("1,00");
    await app.burst("7891000100103");
    assert.equal(await app.js("document.querySelector('[data-dialog] input').value"), "1,00");
    assert.match(await app.footer(), /Leitura 7891000100103 ignorada/);
    await app.key("Enter");
    await total("18,50");
  });
  await step("desconto e acréscimo do item abrem com o valor aplicado: editar, 0 ou o botão remover tiram", async () => {
    const field = () => app.js("document.querySelector('[data-dialog] input').value");
    const removeBtn = (label) => app.js(`(() => { const b = [...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('${label}')); if (!b) return 'sem botão'; b.click(); return 'ok'; })()`);
    await app.key("d", 2, 68);
    await app.until("/^Desconto — item/.test(document.querySelector('[data-dialog] h2')?.textContent ?? '')", "desconto de novo");
    assert.equal(await field(), "1,00", "abre com o desconto aplicado");
    await app.type("2,50"); // o valor vem selecionado: digitar troca
    await app.key("Enter");
    await total("17,00");
    await app.key("d", 2, 68);
    assert.equal(await field(), "2,50");
    assert.notEqual(await removeBtn("Remover desconto"), "sem botão");
    await total("19,50");
    await app.key("d", 2, 68);
    assert.equal(await field(), "", "sem desconto, campo vazio");
    assert.equal(await removeBtn("Remover desconto"), "sem botão", "nada a remover");
    await app.key("Escape");
    await app.key("D", 10, 68); // Ctrl+Shift+D: acréscimo
    await app.until("/^Acréscimo — item/.test(document.querySelector('[data-dialog] h2')?.textContent ?? '')", "acréscimo");
    await app.type("1,50");
    await app.key("Enter");
    await total("21,00");
    await app.key("D", 10, 68);
    assert.equal(await field(), "1,50", "abre com o acréscimo aplicado");
    await app.type("0");
    await app.key("Enter");
    await total("19,50");
    assert.match(await app.footer(), /Acréscimo removido/);
    await app.key("d", 2, 68); // volta o desconto de R$ 1,00 que os passos seguintes contam
    await app.type("1,00");
    await app.key("Enter");
    await total("18,50");
  });
  await step("pesagem passiva: peso ao vivo, instável não confirma, estável confirma", async () => {
    await configure(false);
    await app.scan("301");
    await weighing();
    await weigh("waiting");
    scale.frame = "U000300\r";
    await weigh("unstable");
    await app.key("Enter");
    assert.equal(await app.dialog(), "Pesagem — Buffet por kg");
    scale.frame = "S000450\r";
    await weigh("valid");
    assert.equal(await app.js("document.querySelector('[data-value]').textContent.replace(/\\u00a0/g,' ')"), "R$ 31,46");
  });
  await step("outro produto lido durante a pesagem é avisado, não troca nem entra", async () => {
    await app.burst("7891000200202");
    assert.equal(await app.dialog(), "Pesagem — Buffet por kg");
    assert.match(await app.footer(), /ignorada/);
    await app.burst("3010"); // leitura curta: o Enter do leitor não pode confirmar o peso
    assert.equal(await app.dialog(), "Pesagem — Buffet por kg");
    await app.key("Enter");
    await total("49,96");
    assert.equal(await app.focus(), SCAN);
    assert.equal(scale.requests, 0, "modo passivo não envia comando");
  });
  await step("cabo solto: bloqueia, reconecta sozinho e não reaproveita o peso antigo", async () => {
    await app.scan("301");
    await weigh("valid");
    scale.frame = null;
    scale.drop();
    await weigh("link");
    await app.key("Enter");
    assert.equal(await app.dialog(), "Pesagem — Buffet por kg");
    await weigh("waiting");
    await app.key("Escape");
    await total("49,96");
  });
  await step("modo ativo solicita o peso; confirmação automática adiciona uma única vez", async () => {
    await configure(true, "active");
    scale.frame = "S001000\r";
    await app.scan("301");
    await total("119,86");
    await sleep(800);
    assert.equal(await app.dialog(), null);
    assert.equal(await app.total(), "R$ 119,86");
    assert.ok(scale.requests > 0);
    scale.frame = null;
  });
  await step("etiquetas de peso e de preço entram sem abrir pesagem", async () => {
    await app.burst(ean("200030100450"));
    await total("151,32");
    await app.burst(ean("210030101000"));
    await total("161,32");
    assert.equal(await app.dialog(), null);
  });
  await step("comanda: leitor abre o cartão e lança produto; por kg abre a balança; peso digitado também vale", async () => {
    await configure(false);
    const items = (n) => app.until(`document.querySelectorAll('[data-command-item]').length === ${n}`, `${n} item(ns)`);
    await app.key("F4");
    await app.until("document.querySelector('[aria-label=Comanda]') === document.activeElement", "campo da comanda");
    await app.burst("7000007");
    await app.until("document.querySelector('[aria-label=\"Produto da comanda\"]') === document.activeElement", "cartão aberto");
    await app.burst("7891000100103");
    await items(1);
    assert.equal(backend.notes[0].quantity, "1.000");
    scale.frame = "U000300\r";
    await app.type("301");
    await app.key("Enter");
    await weigh("unstable");
    await app.burst("7891000100103");
    await sleep(300);
    assert.equal(backend.notes.length, 1, "leitura durante a pesagem não lança nada");
    scale.frame = "S000450\r";
    await weigh("valid");
    await app.key("Enter");
    for (let i = 0; i < 60 && (await app.js("document.querySelectorAll('[data-command-item]').length")) < 2; i++) await sleep(100);
    assert.equal(await app.js("document.querySelectorAll('[data-command-item]').length"), 2, JSON.stringify({ notes: backend.notes.length, telas: await app.js("[...document.querySelectorAll('[data-dialog]')].map((d) => d.textContent.slice(0, 260))"), pesagem: await app.js("document.querySelector('[data-weigh]')?.dataset.weigh"), foco: await app.js("document.activeElement?.outerHTML.slice(0, 160)") }));
    assert.deepEqual([backend.notes[1].quantity, backend.notes.length], ["0.450", 2]);
    scale.frame = null;
    await app.js("document.querySelector('[aria-label=\"Produto da comanda\"]').focus()");
    await app.type("301");
    await app.key("Enter");
    await weigh("waiting");
    await app.key("F2");
    await app.until("document.querySelector('[aria-label=\"Quantidade da comanda\"]') === document.activeElement", "peso digitado");
    await app.type("0,2");
    await app.key("Enter");
    await app.key("Enter");
    await items(3);
    await sleep(300);
    assert.deepEqual([backend.notes[2].quantity, backend.notes.length], ["0.200", 3], "Enter repetido não lança de novo");
    // A comanda aberta é tela de venda: cartões sempre (o layout da loja aqui é mercado) e a barra com os itens.
    await app.until("document.querySelectorAll('[data-dialog] [data-product-grid] [data-index]').length > 0", "cartões na comanda");
    assert.equal(await app.js("document.querySelectorAll('aside[aria-label=\"Itens da comanda\"] [data-command-item]').length"), 3, "itens na barra lateral");
    await app.js("document.querySelector('[aria-label=\"Produto da comanda\"]').focus()");
    await app.key("ArrowRight", 0, 39);
    await app.until("document.querySelector('[data-dialog] [data-index=\"0\"]')?.getAttribute('aria-selected') === 'true'", "seta destaca o cartão");
    await app.key(" ", 0, 32);
    await items(4);
    assert.ok(await app.js("[...document.querySelectorAll('[data-dialog] button')].some((b) => b.textContent.includes('Enviar à cozinha') && b.dataset.action === 'send-to-kitchen') && [...document.querySelectorAll('[data-dialog] button')].some((b) => b.textContent.includes('Ir para pagamento'))"), "botões da comanda");
    // cancelar item da comanda: o diálogo padrão, motivo obrigatório e sem senha
    await app.js("document.querySelector('aside[aria-label=\"Itens da comanda\"] [aria-label^=\"Cancelar \"]').click()");
    await app.until("!!document.querySelector('[data-approval]')", "diálogo Cancelar item");
    assert.match(await app.js("(document.querySelector('[data-approval]').closest('[data-dialog]') ?? document.querySelector('[data-approval]')).textContent"), /Cancelar item/);
    assert.equal(await app.js("!!document.querySelector('[data-approval] input[type=password]')"), false, "sem senha");
    await app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()");
    assert.match(await app.js("document.querySelector('[data-approval] [role=alert]')?.textContent ?? ''"), /motivo/, "sem motivo não cancela");
    await confirmReason();
    await app.until("/cancelado/.test(document.querySelector('aside[aria-label=\"Itens da comanda\"]').textContent)", "comanda: item cancelado");
    await app.key("Escape");
    await app.key("Escape");
    assert.equal(await app.dialog(), null);
  });
  await step("Balança Rápida: prato parado pede o cartão; o prato e o extra do cardápio entram na comanda pela fila; o mesmo prato não é cobrado de novo", async () => {
    const step = (s) => app.until(`document.querySelector('[data-quick-step]')?.dataset.quickStep === '${s}'`, `balança rápida em ${s}`);
    // CAPTURAS=<pasta>: imagem de cada etapa da tela (para conferir o desenho)
    const shot = async (name) => { if (process.env.CAPTURAS) { await sleep(300); await app.shot(join(process.env.CAPTURAS, `balanca-${name}.png`)); } };
    const before = backend.notes.length;
    await app.key("F8");
    assert.equal(await app.dialog(), "Mais");
    await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('Balança Rápida')).click()");
    await step("weight");
    assert.equal(await app.js("!document.querySelector('nav[aria-label=\"Páginas do PDV\"]') && !document.querySelector('header.app-drag')"), true, "a estação ocupa a tela toda");
    assert.match(await app.js("document.querySelector('[data-quick-step]').textContent"), /Escolha o produto/, "balança só deste PC: sem produto dela");
    const kilo = await app.js("[...document.querySelectorAll('[aria-label=\"Produto por quilo\"] option')].map((o) => o.value).join(',')");
    assert.equal(kilo.split(",").length, 2, `só o produto por quilo: ${kilo}`);
    await app.js(`(() => { const e = document.querySelector('[aria-label="Produto por quilo"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, '${kilo.split(",")[1]}'); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await shot("1-vazia");
    // um extra tocado no cardápio do meio: entra com o prato; o foco continua no campo da comanda (o leitor é um teclado)
    await app.js("document.querySelector('[data-product-grid] [data-product=\"101\"]').click()");
    await app.until("!!document.querySelector('[data-extra=\"101\"]')", "extra na lista");
    assert.equal(await app.focus(), "Comanda", "tocar o extra não tira o foco do campo da comanda");
    scale.frame = "U000300\r";
    await sleep(800);
    assert.equal(await app.js("document.querySelector('[data-quick-step]').dataset.quickStep"), "weight", "oscilando não pesa");
    scale.frame = "S000450\r";
    await step("command");
    assert.match(await app.js("document.querySelector('[data-quick-total]').textContent"), /37,9[56]/, "prato R$ 31,46 + refrigerante R$ 6,50");
    assert.equal(await app.focus(), "Comanda");
    await shot("2-cartao");
    // digitar sem clicar no campo (como no pagamento): o número vai para a comanda
    await app.js("document.activeElement.blur()");
    await app.key("1");
    await app.type("2");
    assert.equal(await app.js("document.querySelector('input[aria-label=Comanda]').value"), "12", "tecla fora do campo vai para a comanda");
    assert.equal(await app.focus(), "Comanda");
    await app.js("document.querySelector('[aria-label=Limpar]').click()");
    // o leitor do cartão (rajada de teclas com Enter) com o foco na busca do cardápio: vai para a comanda e é lido
    await app.js("document.querySelector('[aria-label=\"Buscar extra\"]').focus()");
    await app.burst("7000007");
    await step("done");
    assert.equal(await app.js("document.querySelector('[aria-label=\"Buscar extra\"]').value"), "", "o código não fica na busca");
    await shot("3-lancado");
    for (let i = 0; i < 60 && backend.notes.length < before + 2; i++) await sleep(100);
    assert.deepEqual(backend.notes.slice(before).map((n) => [n.product, n.quantity]), [[kilo.split(",")[1], "0.450"], ["cccccccc-0000-4000-8000-000000000101", "1.000"]], "o prato por quilo e o extra foram ao StarChef");
    await step("weight");
    assert.match(await app.js("document.querySelector('[data-quick-step]').textContent"), /Retire o prato/, "o prato lançado continua na balança");
    assert.equal(await app.js("document.querySelectorAll('[data-extra]').length"), 0, "os extras eram do prato lançado");
    await shot("4-retire");
    await sleep(800);
    assert.equal(backend.notes.length, before + 2, "não pesa o mesmo prato de novo");
    scale.frame = "S000000\r";
    await app.until("/Coloque o prato/.test(document.querySelector('[data-quick-step]').textContent)", "prato retirado");
    scale.frame = null;
    // Reaberto o app (aqui, a tela recarregada), o PC volta na estação com o produto escolhido nele.
    const origin = await app.js("performance.timeOrigin");
    await app.js("void setTimeout(() => location.reload(), 0)");
    for (let i = 0; i < 100 && (await app.js("performance.timeOrigin").catch(() => origin)) === origin; i++) await sleep(200);
    await app.until("!!document.querySelector('[data-quick-step]')", "volta na balança rápida");
    await app.until(`document.querySelector('[aria-label="Produto por quilo"]')?.value === '${kilo.split(",")[1]}'`, "o produto escolhido neste PC");
    await app.key("Escape");
    await app.until("!document.querySelector('[data-quick-step]')", "fechar a balança rápida");
    assert.equal(await app.dialog(), null);
    assert.equal(await app.js("localStorage.getItem('starchef.quickScale.open')"), null, "fechada, o PDV abre na venda");
    assert.equal(await app.js("!!document.querySelector('nav[aria-label=\"Páginas do PDV\"]')"), true, "o PDV volta com o menu");
  });
  await step("produtos: lista só para consulta; itens com ações no centro; teclas trocam de página", async () => {
    await app.key("F1");
    await app.key("n", 2, 78);
    await confirmReason();
    await total("0,00");
    await app.key("F7");
    await app.until("document.querySelectorAll('[data-product]').length === 4", "lista");
    await app.key("Control", 2, 17);
    await app.until("[...document.querySelectorAll('[data-products] button[aria-pressed=true]')].some((b) => b.textContent === 'Geral')", "Ctrl sozinho: próxima categoria");
    await app.key("Shift", 8, 16);
    await app.until("[...document.querySelectorAll('[data-products] button[aria-pressed=true]')].some((b) => b.textContent === 'Todos')", "Shift sozinho: categoria anterior");
    assert.equal(await app.focus(), "Buscar produto na lista");
    await app.burst("7891000100103");
    await app.until("document.querySelectorAll('[data-product]').length === 1 && !!document.querySelector('[data-product=\"101\"]')", "leitor consulta o produto");
    await app.js("document.querySelector('[data-product=\"101\"]').click()");
    await app.key("Delete");
    await app.key("d", 2, 68);
    assert.equal(await app.dialog(), null, "na consulta não se cobra");
    await app.key("Escape");
    await app.type("agua");
    await app.until("!!document.querySelector('[data-product=\"102\"]') && document.querySelectorAll('[data-product]').length === 1", "busca sem acento");
    await app.key("Enter");
    await app.key("F1");
    await total("0,00"); // consultar não lança
    await app.scan("7891000100103");
    await app.js("document.querySelector('[aria-label=\"Mais um\"]').click()");
    await total("13,00");
    await app.scan("102");
    await app.key("Enter");
    assert.equal(await app.dialog(), null, "Enter dobrado do leitor não abre o pagamento");
    await total("17,00");
    await app.key("+", 0, 187);
    await total("21,00"); // + soma no item selecionado
    await app.key("-", 0, 189);
    await total("17,00");
    await app.key("-", 0, 189);
    assert.match(await app.dialog(), /^Cancelar item/);
    await app.key("Escape");
    await app.key("F8");
    await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('Equipamentos')).click()");
    await shown("Equipamentos");
    await app.key("d", 2, 68); // Ctrl + D é da venda
    assert.equal(await app.dialog(), "Equipamentos");
    await app.key("F3");
    assert.equal(await app.dialog(), "Mesas");
    await app.key("F4");
    assert.equal(await app.dialog(), "Comandas");
    await app.key("F5");
    await shown("Clientes"); // F5 é a página de clientes, não o diálogo da venda
    await app.key("F3");
    await app.key("F12");
    assert.equal(await app.dialog(), "Ajuda · Comandas e mesas");
    await app.key("F2"); // com diálogo, o teclado é dele
    assert.equal(await app.dialog(), "Ajuda · Comandas e mesas");
    await app.key("Escape");
    await app.key("F6");
    assert.match(await app.dialog(), /caixa/i);
    await app.key("F1");
    assert.equal(await app.dialog(), null);
    assert.equal(await app.focus(), SCAN);
    await app.js("[...document.querySelectorAll('[aria-label=\"Cancelar item (Delete)\"]')].at(-1).click()");
    assert.match(await app.dialog(), /^Cancelar item/);
    assert.equal(await app.js("!!document.querySelector('[data-dialog] input[type=password]')"), false, "tirar item da venda aberta não pede senha");
    await confirmReason();
    await total("13,00");
  });
  await step("busca por nome no campo da venda: lista abaixo, setas andam, Enter lança o destacado", async () => {
    await app.type("agu");
    await app.until("!!document.querySelector('[data-hit=\"102\"]')", "lista de nomes");
    await app.key("ArrowDown", 0, 40);
    assert.equal(await app.js("document.querySelector('[role=option][aria-selected=true]')?.dataset.hit"), "102", "um só: fica nele");
    await app.key("Enter");
    await total("17,00");
    assert.equal(await app.js("!!document.querySelector('[data-hit]')"), false, "a lista fecha");
    await app.type("2*agua");
    await app.until("!!document.querySelector('[data-hit=\"102\"]')", "lista com quantidade");
    await app.key("Enter");
    await total("25,00");
    await app.burst("7891000100103"); // leitor: dígitos não abrem a lista
    await total("31,50");
    assert.equal(await app.js("!!document.querySelector('[data-hit]')"), false);
  });
  await step("tela de equipamentos abre e mostra a configuração salva", async () => {
    await app.key("F8");
    await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('Equipamentos')).click()");
    await shown("Equipamentos");
    await app.until("document.querySelector('[aria-label=\"Porta da balança\"]')?.value === 'COM9' && !!document.querySelector('[data-origin=custom]')", "porta salva, personalizada");
    await app.key("Escape");
  });
  await step("F8 › Nota fiscal mostra o diagnóstico e Revalidar configuração lista o que conferiu; F8 › Atualização tem a bandeja", async () => {
    await app.key("F8");
    await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('Nota fiscal')).click()");
    await shown("Nota fiscal (NFC-e)");
    await app.until("!!document.querySelector('[data-fiscal-diagnosis]')", "linha de diagnóstico");
    await app.js("[...document.querySelectorAll('[data-fiscal-diagnosis] button')].find((b) => b.textContent.includes('Revalidar')).click()");
    await app.until("document.querySelectorAll('[data-revalidate] li').length >= 2", "o que a revalidação conferiu");
    assert.match(await app.js("document.querySelector('[data-revalidate]').textContent"), /Cadastro fiscal|cadastro fiscal/);
    await app.key("Escape");
    await app.key("F8");
    await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('Atualização')).click()");
    await app.until("!!document.querySelector('[aria-label=\"Continuar na bandeja\"]')", "opção da bandeja");
    assert.equal(app.errors().length, 0, app.errors().join("\n"));
    await app.key("Escape");
  });
  await step("abertura com diferença esperando o gerente: PDV bloqueado pedindo observação (e senha, se a loja tiver); autorizada aqui ou no StarChef, libera", async () => {
    backend.cashStatus = "pending_manager_approval";
    await app.js("window.starchef.cash.current().then((c) => c.ok && c.data ? window.starchef.cash.close(0) : null)");
    assert.ok((await app.js("window.starchef.cash.open(10000, 'st1')")).ok);
    await app.js("window.starchef.sync.now()");
    await app.until("!!document.querySelector('[data-opening-lock]')", "bloqueio da abertura");
    // esta loja não tem senha do restaurante: só a observação
    assert.ok(await app.js("!!document.querySelector('[data-opening-lock] [aria-label=Observação]') && !document.querySelector('[data-opening-lock] [aria-label=\"Senha do restaurante\"]')"));
    const authorize = "[...document.querySelectorAll('[data-opening-lock] button')].find((b) => b.textContent.includes('Autorizar')).click()";
    await app.js(authorize);
    await app.until("document.querySelector('[data-opening-lock] [role=alert]')?.textContent.includes('observação')", "observação obrigatória");
    await app.js("document.querySelector('[data-opening-lock] [aria-label=Observação]').focus()");
    await app.type("Troco conferido");
    backend.pushed.length = 0;
    await app.js(authorize);
    await app.until("!document.querySelector('[data-opening-lock]')", "libera com a observação");
    await app.until("window.starchef.sync.counts().then((r) => r.ok && r.data.pending === 0)", "autorização enviada");
    assert.ok(backend.pushed.includes("/cash-register/rc1/approve/"), JSON.stringify(backend.pushed));
    // o gerente aprova no StarChef: libera sozinho, mesmo sem nada na fila
    await app.js("window.starchef.cash.current().then((c) => c.ok && c.data ? window.starchef.cash.close(0) : null)");
    assert.ok((await app.js("window.starchef.cash.open(10000, 'st1')")).ok);
    await app.js("window.starchef.sync.now()");
    await app.until("!!document.querySelector('[data-opening-lock]')", "bloqueia o turno novo");
    backend.cashStatus = "open";
    await app.js("window.starchef.sync.now()");
    await app.until("!document.querySelector('[data-opening-lock]')", "libera sem nada na fila");
  });
  await step("layout restaurante (StarChef › Restaurante › Layout do PDV): grade de cartões, setas andam, Espaço lança; nome + Enter lança o achado; Shift + ↑ escolhe o item", async () => {
    const cards = "document.querySelectorAll('[data-product-grid] [data-index]').length";
    const panel = "document.querySelector('[aria-label=\"Itens da venda\"]')";
    backend.layout = "restaurant";
    const pizza = backend.products.find((x) => x.internal_code === "900");
    pizza.name = "Pizza com variação grande de calabresa, queijo e borda recheada";
    // Sincronizar (Ctrl + R) traz o layout novo, junto com o resto do cadastro.
    assert.equal(await app.js("!![...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('Buscar'))"), false, "sem o botão Buscar");
    await app.key("r", 2, 82); // Ctrl + R: Sincronizar terminal
    await app.until("/Terminal sincronizado|Sincronizado às/.test(document.querySelector('[role=status]').textContent)", "terminal sincronizado");
    await app.until(`${cards} === 4`, "grade com os 4 produtos");
    // Nome em duas linhas: nada do cartão cortado (nome, código e preço inteiros dentro dele).
    await app.until("[...document.querySelectorAll('[data-product-grid] [data-index]')].some((c) => c.textContent.includes('borda recheada'))", "nome longo na grade");
    const clipped = await app.js(`[...document.querySelectorAll('[data-product-grid] [data-index]')].flatMap((c) => { const box = c.getBoundingClientRect(); return [...c.querySelectorAll('strong, small, span.num')].filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > box.bottom - 1 || r.top < box.top + 1; }).map((e) => c.dataset.product + ': ' + e.textContent.slice(0, 30)); })`);
    assert.deepEqual(clipped, [], "texto cortado no cartão");
    assert.ok(await app.js("[...document.querySelectorAll('[data-product-grid] strong')].every((e) => e.scrollHeight <= e.clientHeight + 1 || getComputedStyle(e).webkitLineClamp === '2')"));
    assert.equal(await app.js("!!document.querySelector('table')"), false, "sem a tabela da frente de caixa");
    // Colunas (no lugar do Sincronizar): a escolha encolhe os cartões e fica neste PC
    assert.equal(await app.js("!!document.querySelector('[data-action=sync-terminal]')"), false, "sem o botão Sincronizar na venda");
    const listbox = "document.querySelector('[data-product-grid] [role=listbox]')";
    await app.js("document.querySelector('[data-action=grid-columns]').click()");
    await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Colunas dos produtos'", "janela das colunas");
    if (process.env.CAPTURAS) await app.shot(join(process.env.CAPTURAS, "colunas-janela.png"));
    await app.js("document.querySelector('[data-columns-choice=\"6\"]').click()");
    await app.until(`${listbox}?.dataset.columns === '6' && getComputedStyle(${listbox}).gridTemplateColumns.split(' ').length === 6`, "6 colunas");
    assert.equal(await app.js("localStorage.getItem('starchef.pdv.columns')"), "6");
    const sizes = await app.js(`JSON.stringify([...${listbox}.querySelectorAll('[data-index]')].map((c) => [Math.round(c.getBoundingClientRect().width), Math.round(c.getBoundingClientRect().height), Math.round(c.querySelector('span').getBoundingClientRect().width)]))`);
    console.log("   cartões com 6 colunas [largura, altura, ícone]:", sizes);
    assert.ok(JSON.parse(sizes).every(([, , art]) => art < 70), "cartões menores");
    if (process.env.CAPTURAS) await app.shot(join(process.env.CAPTURAS, "colunas-6.png"));
    await app.js("document.querySelector('[data-action=grid-columns]').click()");
    await app.until("!!document.querySelector('[data-columns-choice=auto]')", "janela de novo");
    await app.js("document.querySelector('[data-columns-choice=auto]').click()");
    await app.until(`${listbox}?.dataset.columns === 'auto'`, "volta ao automático");
    assert.equal(await app.js("localStorage.getItem('starchef.pdv.columns')"), null);
    await app.js("document.querySelector('[role=combobox]').focus()");
    // em ordem de nome: Água, Buffet (kg), Pizza, Refrigerante
    await app.key("ArrowRight");
    await app.key("ArrowRight");
    const on = "document.querySelector('[data-product-grid] [aria-selected=true]')?.dataset.index";
    assert.equal(await app.js(on), "1", "→ → : o segundo cartão");
    await app.key("ArrowLeft");
    assert.equal(await app.js(on), "0", "← volta um");
    // a venda pode ter itens e preços mudados nos passos anteriores: confere pelo total subindo
    const total = "Number(document.querySelector('[aria-live=polite]').textContent.replace(/[^0-9]/g, ''))";
    const before = await app.js(total);
    await app.key(" ");
    await app.until(`${total} > ${before} && ${panel}.textContent.includes('Água')`, "Espaço lançou o destacado");
    const one = (await app.js(total)) - before;
    await app.key(" ");
    await app.until(`${total} === ${before + 2 * one}`, "Espaço de novo: mais uma água");
    await app.type("refrig");
    await app.until(`${cards} === 1`, "o nome filtra a grade");
    await app.key("Enter");
    await app.until(`${panel}.textContent.includes('Refrigerante')`, "Enter com nome lança o achado");
    await app.until(`${cards} === 4`, "campo limpo, grade inteira");
    assert.equal(await app.js("document.querySelectorAll('aside').length"), 1, "uma barra lateral só, com os itens dentro");
    assert.ok(await app.js(`!!document.querySelector('[aria-label="Resumo da venda"] [aria-label="Itens da venda"]')`));
    const selected = `${panel}.querySelector('li.border-brand')?.textContent ?? ''`;
    const seen = new Set([await app.js(selected)]);
    for (const k of ["ArrowUp", "ArrowDown", "ArrowDown"]) { await app.key(k, 8); seen.add(await app.js(selected)); }
    assert.ok(seen.size >= 2, "Shift + ↑ ↓ troca o item escolhido");
    assert.ok(await app.js("[...document.querySelectorAll('[data-action=send-to-kitchen]')].some((b) => b.textContent.includes('Enviar para os setores') && !b.disabled)"), "botão Enviar para os setores na venda");
    await app.shot(join(tmpdir(), "starchef-layout-restaurante.png"));
    // Enviar para os setores: imprime na impressora do setor, o pedido vira rascunho no F2 e o caixa fica livre.
    const paper = [];
    const kitchen = createServer((sock) => sock.on("data", (d) => paper.push(d.toString("latin1"))));
    await new Promise((r) => kitchen.listen(0, "127.0.0.1", r));
    try {
      for (const x of backend.products) { x.sector = "sec"; x.sector_name = "Cozinha"; }
      backend.printer = { id: "pk", name: "Cozinha", restaurant: STORE, connection_type: "network", driver_type: "escpos", sector: "sec", auto_print: true, host: "127.0.0.1", port: kitchen.address().port };
      await app.js("window.starchef.catalog.sync()");
      await sleep(800);
      const sold = await app.js(total);
      await app.js("[...document.querySelectorAll('[data-action=send-to-kitchen]')].find((b) => !b.disabled).click()");
      await app.until(`${total} === 0`, "caixa livre depois de enviar");
      assert.match(await app.js("document.querySelector('[role=status]').textContent"), /rascunho/i);
      for (let i = 0; i < 80 && !/REFRIGERANTE|Refrigerante/.test(paper.join("")); i++) await sleep(100);
      assert.match(paper.join(""), /REFRIGERANTE|Refrigerante/, "cupom na impressora do setor");
      await app.key("F2");
      await app.until("!!document.querySelector('[data-draft=sectors]')", "rascunho na lista de pedidos");
      assert.match(await app.js("document.querySelector('[data-draft=sectors]').textContent"), /Rascunho[^]*Nos setores/);
      await app.js("document.querySelector('[data-draft=sectors]').click()");
      await app.until(`${total} === ${sold}`, "rascunho de volta na venda");
      assert.equal(await app.dialog(), null);
      assert.equal(await app.js("[...document.querySelectorAll('[data-action=send-to-kitchen]')].some((b) => !b.disabled)"), false, "já enviado: nada novo");
    } finally {
      backend.printer = null;
      kitchen.close();
    }
    pizza.name = "Pizza com variação";
    backend.layout = "market";
    await app.js("window.starchef.catalog.sync()");
    await app.until("!!document.querySelector('table') && !document.querySelector('[data-product-grid]')", "de volta à frente de caixa");
  });
  await step("impressoras do StarChef: gerente vê o setor de cada uma, edita (IP, setor) e salva pelo PDV; produtos mostram o setor", async () => {
    backend.printer = { id: "eeeeeeee-0000-4000-8000-000000000001", name: "Cozinha", restaurant: STORE, connection_type: "network", driver_type: "escpos", sector: "sec", sector_name: "Cozinha", auto_print: true, is_active: true, host: "127.0.0.1", port: 9100, settings: {} };
    try {
      await app.key("F8");
      await app.js("[...document.querySelectorAll('[data-dialog] button')].find((b) => b.textContent.includes('Equipamentos')).click()");
      await app.js("[...document.querySelectorAll('[role=tab]')].find((b) => b.textContent === 'Impressoras do StarChef').click()");
      await app.until("!!document.querySelector('[data-cloud-printer=Cozinha]')", "impressora da loja na lista");
      assert.match(await app.js("document.querySelector('[data-cloud-printer=Cozinha]').textContent"), /Setor: Cozinha/);
      await app.js("document.querySelector('[aria-label=\"Editar Cozinha\"]').click()");
      await app.until("!!document.querySelector('[data-cloud-printer-form]')", "formulário");
      const set = (label, value) => app.js(`(() => { const e = document.querySelector('[aria-label="${label}"]'); const proto = e.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, '${value}'); e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); })()`);
      await set("IP da impressora", "192.168.0.77");
      await set("Setor da impressora", "bar");
      await app.js("document.querySelector('[data-action=save-cloud-printer]').click()");
      await app.until("!!document.querySelector('[data-cloud-printer]') && !document.querySelector('[data-cloud-printer-form]')", "salvou e voltou à lista");
      assert.deepEqual([backend.printerSaved.host, backend.printerSaved.sector, backend.printerSaved.connection_type, backend.printerSaved.restaurant], ["192.168.0.77", "bar", "network", STORE]);
      await app.until("document.querySelector('[data-cloud-printer=Cozinha]')?.textContent.includes('Setor: Bar')", "lista com o setor novo");
      await app.key("Escape");
      await app.key("Escape");
      await app.key("F7");
      await app.until("[...document.querySelectorAll('[data-product]')].some((r) => r.textContent.includes('Cozinha'))", "setor do produto na lista de produtos");
      await app.key("F1");
    } finally {
      backend.printer = null;
    }
  });
  await step("pedido de mesa sem comanda: abre a mesa livre, pessoas preenchem as cadeiras, lança, cozinha, vai ao pagamento e volta à mesa", async () => {
    const T5 = "aaaaaaaa-0000-4000-8000-000000000005";
    backend.tables = [{ id: T5, number: "5", sector_name: "Salão", status: "free", capacity: 4, active_commands: [], current_order: null }];
    const card = "document.querySelector('[data-table=\"5\"]')";
    // A operação não pergunta ao StarChef: a mesa nova chega pelo Sincronizar (ou pelo canal ao vivo).
    await app.key("r", 2, 82); // Ctrl + R: Sincronizar terminal
    await sleep(300);
    await app.until("!/Sincronizando/.test(document.querySelector('[role=status]')?.textContent ?? '')", "terminal sincronizado");
    const money = "Number(document.querySelector('[aria-live=polite]').textContent.replace(/[^0-9]/g, ''))";
    await app.key("F3");
    assert.equal(await app.dialog(), "Mesas");
    await app.until(`${card}?.querySelector('[data-seats]')?.dataset.seats === '0/4'`, "mesa 5 livre, 4 lugares");
    await app.js(`${card}.querySelector('button[title^="Abrir a mesa"]').click()`);
    await app.until("!!document.querySelector('[data-table-order=\"5\"]')", "tela do pedido da mesa");
    assert.equal(await app.dialog(), "Mesa 5");
    for (let i = 0; i < 2; i++) {
      await app.js("document.querySelector('[aria-label=\"Mais uma pessoa\"]').click()");
      await app.until(`document.querySelector('[data-guests]').dataset.guests === '${i + 1}'`, "pessoas");
    }
    assert.equal(await app.js("document.querySelector('[data-table-order] aside [data-chairs]').dataset.chairs"), "2/4", "2 das 4 cadeiras preenchidas");
    await app.js("document.querySelector('[aria-label=\"Produto da mesa\"]').focus()");
    await app.type("101");
    await app.key("Enter");
    await app.until("[...document.querySelectorAll('[data-table-item]')].some((li) => li.textContent.includes('Refrigerante') && li.textContent.includes('Não enviado'))", "item lançado, ainda não enviado");
    // cancelar item ainda não enviado: o mesmo diálogo, com motivo, sem senha; não vai à cozinha
    await app.js("document.querySelector('[aria-label=\"Produto da mesa\"]').focus()");
    await app.type("102");
    await app.key("Enter");
    await app.until("[...document.querySelectorAll('[data-table-item]')].some((li) => li.textContent.includes('Água'))", "água lançada");
    await app.js("[...document.querySelectorAll('[data-table-item]')].find((li) => li.textContent.includes('Água')).querySelector('[aria-label^=\"Cancelar \"]').click()");
    await app.until("!!document.querySelector('[data-approval]')", "diálogo Cancelar item");
    assert.match(await app.js("(document.querySelector('[data-approval]').closest('[data-dialog]') ?? document.querySelector('[data-approval]')).textContent"), /Cancelar item/);
    assert.equal(await app.js("!!document.querySelector('[data-approval] input[type=password]')"), false, "sem senha");
    await confirmReason();
    await app.until("![...document.querySelectorAll('[data-table-item]')].some((li) => li.textContent.includes('Água'))", "água cancelada");
    await app.js("document.querySelector('[data-table-order] [data-action=send-to-kitchen]').click()");
    await app.until("[...document.querySelectorAll('[data-table-item]')].every((li) => li.textContent.includes('Cozinha'))", "item na cozinha");
    await app.shot(join(tmpdir(), "starchef-pedido-de-mesa.png"));
    for (let i = 0; i < 100 && !backend.tableSubmits.some((s) => s.kitchen); i++) await sleep(100);
    const sent = backend.tableSubmits.find((s) => s.kitchen);
    assert.deepEqual([sent?.order_type, sent?.table, sent?.guests, sent?.items.length], ["table", T5, 2, 1], "o StarChef recebe a mesa com as pessoas e o item, junto da rodada");
    // a venda do caixa (rascunho recuperado no passo do layout) está aberta: a mesa não a atropela
    await app.js("document.querySelector('[data-action=table-pay]').click()");
    await app.until("/Termine ou guarde/.test(document.querySelector('[data-table-order] [role=alert]')?.textContent ?? '')", "pede para terminar a venda atual");
    await app.key("Escape");
    assert.equal(await app.dialog(), "Mesas", "Esc volta ao mapa de mesas");
    await app.until(`${card}?.querySelector('[data-seats]')?.dataset.seats === '2/4' && ${card}.textContent.includes('2 pessoas')`, "mapa: ocupada, 2 pessoas");
    await app.shot(join(tmpdir(), "starchef-mapa-de-mesas.png"));
    await app.key("Escape");
    await app.key("g", 2, 71); // guarda a venda do caixa
    await app.until(`${money} === 0`, "caixa livre");
    await app.key("F3");
    await app.until(`!!${card}`, "mapa de mesas");
    await app.js(`${card}.querySelector('button[title^="Abrir o pedido"]').click()`);
    await app.until("!!document.querySelector('[data-table-order=\"5\"]')", "a mesa abre de novo, com o pedido");
    await app.js("document.querySelector('[data-action=table-pay]').click()");
    await app.until("!document.querySelector('[data-table-order]')", "foi para o pagamento");
    for (let i = 0; i < 4 && (await app.dialog()); i++) await app.key("Escape");
    await app.until("document.querySelector('[data-sale-table=\"5\"]')?.textContent.includes('2 pessoas')", "a venda é a conta da mesa 5");
    await app.until(`${money} === 650`, "com o refrigerante");
    await app.js("document.querySelector('[data-action=table-back]').click()");
    await app.until(`${money} === 0`, "Voltar à mesa libera o caixa");
    await app.key("F3");
    await app.until(`${card}?.textContent.includes('2 pessoas') && ${card}.textContent.includes('6,50')`, "a conta continua na mesa");
    await app.key("Escape");
  });
  await step("F9: fila em páginas, filtro pendentes/enviadas/todas e ordem por data", async () => {
    await app.key("F9");
    await app.until("!!document.querySelector('[data-sync-toolbar]')", "F9 com filtros");
    await app.js("document.querySelector('[data-filter=all]').click()");
    await app.until("document.querySelector('[data-filter=all]').getAttribute('aria-pressed') === 'true' && document.querySelectorAll('tr[data-sync]').length > 0", "todas");
    assert.ok((await app.js("document.querySelectorAll('tr[data-sync]').length")) <= 50, "no máximo 50 por página");
    assert.match(await app.js("document.querySelector('[data-pager]').textContent"), /Página 1 de \d+/);
    await app.js("document.querySelector('[data-order]').click()");
    await app.until("document.querySelector('[data-order]').dataset.order === 'oldest'", "mais antigas primeiro");
    await app.shot(join(tmpdir(), "starchef-fila-de-envio.png"));
    await app.key("Escape");
  });
  await step("perfil Balança: entra direto na Balança Rápida, sem Voltar nem atalhos do PDV; Esc pede para sair da sessão", async () => {
    backend.profile = "scale";
    await app.js("window.starchef.session.logout()");
    await app.until("!!document.querySelector('[data-login=form]')", "sair");
    await login("segredo123");
    await app.until("!!document.querySelector('[data-quick-step]')", "abre na balança");
    assert.equal(await app.js("!document.querySelector('[aria-label=\"Voltar (Esc)\"]') && !document.querySelector('nav[aria-label=\"Páginas do PDV\"]')"), true, "sem caminho para o PDV");
    await app.key("F1");
    await app.key("F8");
    await sleep(300);
    assert.equal(await app.js("!!document.querySelector('[data-quick-step]')"), true, "F1 e F8 não tiram da balança");
    await app.key("Escape");
    await app.until("document.querySelector('[data-dialog]:not([data-page]) h2')?.textContent === 'Sair da balança'", "Esc pede para sair");
    await app.key("Escape");
    await sleep(200);
    assert.equal(await app.js("!!document.querySelector('[data-quick-step]')"), true, "desistir de sair fica na balança");
    await app.js("[...document.querySelectorAll('[data-page] button')].find((b) => b.textContent.trim() === 'Sair').click()");
    await app.until("document.querySelector('[data-dialog]:not([data-page]) h2')?.textContent === 'Sair da balança'", "botão Sair");
    await app.js("[...document.querySelectorAll('[data-dialog]:not([data-page]) button')].find((b) => b.textContent.trim().startsWith('Sair')).click()");
    await app.until("!!document.querySelector('[data-login=form]')", "sessão encerrada");
    backend.profile = undefined;
  });
  console.log(`\n${steps.length} passos E2E ok`);
} catch (error) {
  console.error("✖", error);
  process.exitCode = 1;
} finally {
  if (app) await app.kill();
  scale?.close();
  await backend.stop().catch(() => {});
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
