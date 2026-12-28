/**
 * Operação real com 3 PDVs na mesma rede, pela TELA (cliques e teclas), contra o backend StarChef de teste no Docker.
 *
 *   PDV 1: Balança Rápida (garçom João) — só pesa e lança por quilo na comanda.
 *   PDV 2: caixa Maria (Caixa Principal) — lança bebidas e cobra comandas.
 *   PDV 3: admin (Caixa Delivery) — lança bebidas e cobra comandas.
 *
 * Cada PDV fala com o StarChef por um repassador próprio: desligar o repassador é a internet daquele PDV cair (a rede
 * da loja continua). Os três desligados = servidor fora do ar. No fim: cada comanda cobrada uma vez, com tudo o que foi
 * lançado, o valor do plano feito no início, as filas vazias e os caixas fechados com o valor certo.
 *
 * Além das comandas: suprimento (sem internet) e sangria, item lançado errado e cancelado, cliente que não paga a taxa,
 * comanda dividida em duas cobranças, venda de balcão (leitor com quantidade, desconto no item e CPF na nota), venda
 * guardada e retomada, e venda concluída cancelada (o dinheiro sai da gaveta esperada e o pedido fica cancelado no StarChef).
 *
 *   backend: dev/backend-3pdv.compose.yml (porta 18090; docs/07-testes-manuais.md, seção 12)
 *   npm run test:e2e:3pdv
 */
import assert from "node:assert/strict";
import { join } from "node:path";

import { launch, sleep } from "./harness.mjs";
import {
  api, all, log, step, R, note, store, STORE, PRODUCTS, price, NUMBERS, CARDS, base, scale, PDV, env, ui, bridge, counts, login, openCash,
  lineTotal, percentOf, FEE_BP, plan, brl, planned, due, counter, subtotalOf, couponCents, expected, quickStep, openQuickScale, plate, commandsOpen, openCommand, itemCount, drink, totalShown, charge,
  closeCash, internet, drained, copies, lanPeers, releaseOpen,
} from "./loja.mjs";

/** Diagnóstico: o que está na venda aberta do PDV (rascunho guardado no disco). */
const saleNow = async (p, when) => { const d = await p.app.js("window.starchef.sales.loadDrafts()").catch(() => null); console.log(`   [venda PDV ${p.n} ${when}] ${JSON.stringify(d?.ok ? JSON.stringify(d.data).match(/\"description\":\"[^\"]+/g) : d)} | ${await p.app.js("[...document.querySelectorAll('aside')].map((a) => a.getAttribute('aria-label')).join(',')")}`); };
const money = (c) => (c / 100).toFixed(2).replace(".", ",");
const SEARCH = '[aria-label="Código de barras, código ou quantidade*código"]';
/** Suprimento (Alt+1) ou sangria (Alt+2) pela página do Caixa (F6). `wrong`: antes tenta este valor e espera a recusa. */
async function movement(p, kind, cents, reason, { wrong = null } = {}) {
  const app = p.app, u = ui(app), title = kind === "supply" ? "Suprimento" : "Sangria", label = kind === "supply" ? "Valor colocado (R$)" : "Valor retirado (R$)";
  await app.key("F6");
  await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Caixa'", `PDV ${p.n}: página do Caixa`);
  await app.key(kind === "supply" ? "1" : "2", 1, kind === "supply" ? 49 : 50);
  await app.until(`[...document.querySelectorAll('[data-dialog] h2')].some((h) => h.textContent === '${title}')`, `PDV ${p.n}: ${title} (Alt+${kind === "supply" ? 1 : 2})`);
  await u.fill("Motivo", reason);
  if (await app.js("!!document.querySelector('[data-dialog] [aria-label=Justificativa]')")) await u.fill("Justificativa", "conferido com o gerente");
  for (const v of [wrong, cents].filter((x) => x !== null)) {
    await u.fill(label, money(v));
    await app.key("Enter");
    if (v === wrong) await app.until("!!document.querySelector('[data-dialog] [role=alert]')", `PDV ${p.n}: ${title} de ${brl(v)} recusada`);
  }
  await app.until(`![...document.querySelectorAll('[data-dialog] h2')].some((h) => h.textContent === '${title}')`, `PDV ${p.n}: ${title} registrado (${await u.alert()})`);
  p.cashIn = (p.cashIn ?? 0) + (kind === "supply" ? cents : -cents);
  p.movements = (p.movements ?? 0) + 1;
  await app.key("Escape");
  await app.until("!document.querySelector('[data-dialog]:not([data-lock])')", `PDV ${p.n}: de volta à venda`);
}
/** Lê um código na venda (com quantidade: "3*código"). */
async function read(p, code) {
  await p.app.js(`document.querySelector('${SEARCH}')?.focus()`);
  await p.app.scan(code);
}
const shows = (p, cents) => p.app.until(`document.querySelector('[aria-live=polite]')?.textContent.replace(/\u00a0/g, ' ').includes('${money(cents)}')`, `PDV ${p.n}: venda de ${brl(cents)}`);
/** Paga a venda de balcão aberta (Enter com a busca vazia); `cpf`: Ctrl+U no pagamento. */
async function payCounter(p, want, pays, { cpf = null, what = "balcão", open = true } = {}) {
  const app = p.app, u = ui(app);
  if (open) {
    await shows(p, want);
    await sleep(500); // leitor que manda dois Enter: nos 400 ms depois da leitura o Enter não abre o pagamento
    await app.js(`document.querySelector('${SEARCH}')?.focus()`);
    await app.key("Enter");
  }
  await app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Pagamento'", `PDV ${p.n}: pagamento (${await app.footer()})`);
  if (cpf) {
    await app.key("u", 2, 85);
    await app.until("[...document.querySelectorAll('[data-dialog] h2')].at(-1)?.textContent === 'CPF/CNPJ na nota'", `PDV ${p.n}: CPF na nota (${await u.screens()})`);
    await app.type("12345678900"); // distraído: CPF com dígito errado
    await app.key("Enter");
    await app.until("/inválido/.test([...document.querySelectorAll('[data-dialog] [role=alert]')].map((x) => x.textContent).join(' '))", `PDV ${p.n}: CPF inválido recusado`);
    await app.js("document.activeElement?.select?.()");
    await app.type(cpf);
    await app.key("Enter");
    await app.until("[...document.querySelectorAll('[data-dialog] h2')].at(-1)?.textContent === 'Pagamento'", `PDV ${p.n}: de volta ao pagamento (${await u.alert()})`);
  }
  await app.until(`document.querySelector('[aria-label=Valor]')?.value === '${money(want)}'`, `PDV ${p.n}: a pagar ${brl(want)} (tela: ${await app.js("document.querySelector('[aria-label=Valor]')?.value")})`);
  let paid = 0;
  const list = pays(want);
  for (const [k, [method, cents]] of list.entries()) {
    await u.choose("Forma de pagamento", method);
    await u.fill("Valor", money(cents));
    await app.key("Enter");
    paid += cents;
    if (k === list.length - 1) { await sleep(200); await app.key("Enter"); }
  }
  await app.until("!document.querySelector('[data-dialog]:not([data-lock])')", `PDV ${p.n}: venda de ${what} concluída (${await u.alert()} | ${await app.footer()})`);
  const sale = (await bridge(app, "window.starchef.sales.recent()"))[0];
  assert.equal(sale.totalCents, want, `PDV ${p.n}: venda de ${what} gravada`);
  const change = Math.max(0, paid - want);
  p.cashIn = (p.cashIn ?? 0) + list.filter(([m]) => m === "cash").reduce((a, [, c]) => a + c, 0) - change;
  const row = { pdv: p.n, what, sale: sale.id, number: sale.number, total: want, cpf, pays: list, change, cancelled: false };
  counter.push(row);
  return row;
}

let failed = null, restoreCancel = false;
try {
  await step("abre os 3 PDVs (perfis novos, cada um com a sua internet)", async () => {
    for (const p of PDV) p.app = await launch(p.profile, env(p));
  });
  await step("entram pela tela: João (com senha errada antes), Maria e o admin (escolhe a loja)", async () => {
    await login(PDV[0], { wrong: true });
    await login(PDV[1]);
    await login(PDV[2]);
  });
  await step("os caixas da Maria e do admin abrem pela tela, com fundo de troco", async () => {
    await openCash(PDV[1]);
    await openCash(PDV[2]);
  });
  await step("os 3 se enxergam na rede da loja (cada um conectado aos outros 2)", async () => {
    for (let i = 0; i < 240; i++) {
      const n = await Promise.all(PDV.map(lanPeers));
      if (n.every((x) => x === 2)) return;
      if (i % 20 === 0) console.log(`   rede: ${n.join(" / ")}`);
      await sleep(500);
    }
    throw new Error(`rede incompleta: ${JSON.stringify(await Promise.all(PDV.map((p) => bridge(p.app, "window.starchef.lan.status()"))))}`);
  });
  await step("PDV 1 vira Balança Rápida (balança do PC configurada no Equipamentos)", async () => {
    const r = await PDV[0].app.js("window.starchef.hardware.save({ scale: { port: 'COM9', baudRate: 9600, protocol: 'filizola', mode: 'passive', autoConfirm: false, toleranceGrams: 2, settleMs: 600 }, barcode: { clipboard: false, labels: [] } })");
    assert.equal(r.ok, true, r.error);
    await openQuickScale();
  });
  const [A, B, C2, D] = NUMBERS;
  await step(`fase 1 (tudo online): pratos nas comandas ${A}, ${B}, ${C2} e ${D}; o ${A} com dois pratos`, async () => {
    await plate(A, 512);
    await plate(B, 388);
    await plate(A, 245);
    await plate(C2, 630);
    await plate(D, 455);
  });
  await step("fase 1: Maria lança bebidas no A e no B; o admin no C e no D, ao mesmo tempo", async () => {
    await Promise.all([
      (async () => { await drink(PDV[1], A, "BP-REFRI", { times: 2 }); await drink(PDV[1], B, "BP-SUCO"); })(),
      (async () => { await drink(PDV[2], C2, "BP-AGUA"); await drink(PDV[2], D, "BP-REFRI"); })(),
    ]);
  });
  await step("fase 1: Maria cobra o A no dinheiro com troco; o admin cobra o C com DEZ10 (antes tenta um cupom que não existe) em PIX + débito", async () => {
    await Promise.all([
      charge(PDV[1], A, { pays: (t) => [["cash", Math.ceil(t / 1000) * 1000 + 1000]] }),
      charge(PDV[2], C2, { coupon: "DEZ10", wrongCoupon: "XPTO", pays: (t) => [["pix", Math.floor(t / 2)], ["debit", t - Math.floor(t / 2)]] }),
    ]);
  });
  const [, , , , E] = NUMBERS;
  await step(`fase 2 (StarChef FORA DO AR para os 3): prato no ${E} e mais um no ${B}; Maria lança refri no ${E}`, async () => {
    // a loja segue trabalhando um pouco antes da queda: os caixas recebem a cópia das comandas pelo canal ao vivo
    const took = await Promise.all([PDV[1], PDV[2]].map((p) => copies(p, [A, B, C2, D])));
    console.log(`   cópias das comandas nos caixas em ${took.map((x) => (x / 1000).toFixed(0) + " s").join(" / ")}`);
    await internet([false, false, false], "servidor fora do ar");
    await plate(E, 702);
    await plate(B, 333);
    await drink(PDV[1], E, "BP-REFRI");
  });
  await step(`fase 2: o admin reserva o ${B} (com o prato lançado sem internet no PDV 1); a Maria tenta cobrar o mesmo ${B} e é barrada; o admin cobra no crédito`, async () => {
    await charge(PDV[2], B, { pays: (t) => [["credit", t]], reserved: async () => {
      await openCommand(PDV[1], B);
      await PDV[1].app.until("document.querySelector('[data-command-lan]')?.dataset.commandLan === 'other' || /em cobrança/i.test(document.querySelector('[data-command-hold]')?.textContent ?? '')", "Maria vê o B em cobrança no admin");
      // apressada, clica em Ir para pagamento mesmo assim: nada vai para a venda e a tela diz por quê
      await ui(PDV[1].app).click("Ir para pagamento");
      await PDV[1].app.until("/em cobrança/i.test(document.querySelector('[data-dialog] [role=alert]')?.textContent ?? '')", "Maria: a tela diz que o B está em cobrança no outro caixa");
      assert.equal(await PDV[1].app.js("document.querySelector('[data-dialog] h2')?.textContent"), "Comanda " + B, "não foi para o pagamento");
      await PDV[1].app.key("Escape");
    } });
  });
  await step(`fase 2: Maria cobra o ${E} sem internet (reserva e paga no dinheiro trocado)`, async () => {
    await charge(PDV[1], E, { pays: (t) => [["cash", t + 350]] });
  });
  await step("fase 2: o StarChef volta; as filas dos 3 esvaziam sem recusa", async () => {
    await internet([true, true, true], "servidor de volta");
    await Promise.all(PDV.map((p) => drained(p)));
  });
  const [, , , , , F, G, H, I] = NUMBERS;
  await step(`fase 3 (só a Maria SEM internet): prato no ${F}; a Maria lança água no ${F} sem internet`, async () => {
    await internet([true, false, true], "PDV 2 sem internet");
    await plate(F, 820);
    await drink(PDV[1], F, "BP-AGUA");
  });
  await step(`fase 3: o admin (com internet) vê a água que só a Maria tem; apressado, clica Ir para pagamento; reserva e cobra o ${F} com MENOS5 no voucher`, async () => {
    await openCommand(PDV[2], F);
    await PDV[2].app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] [data-command-item]').length === ${plan[F].items.length}`, "admin vê os 2 itens do F");
    assert.match(await PDV[2].app.js("document.querySelector('[data-command-hold]')?.textContent ?? ''"), /StarChef ainda não tem/, "aviso do item só da rede");
    await ui(PDV[2].app).click("Ir para pagamento");
    await PDV[2].app.until("/Reservar para cobrar/.test(document.querySelector('[data-dialog] [role=alert]')?.textContent ?? '')", "a tela diz para reservar");
    await charge(PDV[2], F, { coupon: "MENOS5", pays: (t) => [["voucher", t]] });
  });
  await step(`fase 3: a Maria (sem internet) cobra o ${D} com MENOS5 no débito`, async () => {
    await charge(PDV[1], D, { coupon: "MENOS5", pays: (t) => [["debit", t]] });
  });
  await step("fase 3: a Maria (sem internet) põe R$ 50,00 de troco na gaveta (suprimento pelo Alt+1)", async () => {
    await movement(PDV[1], "supply", 5000, "troco para o almoço");
  });
  await step(`fase 4 (só o admin SEM internet): prato no ${G}; o admin lança suco no ${G} sem internet; a Maria (com internet) reserva e cobra no PIX`, async () => {
    await internet([true, true, false], "PDV 3 sem internet");
    await plate(G, 290);
    await drink(PDV[2], G, "BP-SUCO");
    await charge(PDV[1], G, { pays: (t) => [["pix", t]] });
  });
  await step(`fase 5 (só a Balança Rápida SEM internet): pratos no ${H} e no ${I}; os caixas lançam bebidas e cobram (Maria no dinheiro, admin no crédito)`, async () => {
    await internet([false, true, true], "PDV 1 sem internet");
    await plate(H, 610);
    await plate(I, 199);
    await drink(PDV[1], H, "BP-REFRI");
    await drink(PDV[2], I, "BP-AGUA");
    await Promise.all([
      charge(PDV[1], H, { pays: (t) => [["cash", t]] }),
      charge(PDV[2], I, { pays: (t) => [["credit", t]] }),
    ]);
  });
  const J = NUMBERS[9];
  await step(`erros de propósito na Balança Rápida: cartão que não existe (99999) não lança; o certo (${J}) lança`, async () => {
    await internet([true, true, true], "todos online");
    await drained(PDV[0]);
    await plate(J, 480, { card: "99999" });
    await quickStep("failed", "cartão inexistente: não lançado");
    assert.match(await PDV[0].app.js("document.querySelector('[data-quick-step]').textContent"), /Não lançado/);
    const newest = "document.querySelector('[data-weighed]')?.dataset.weighing ?? ''", before = await PDV[0].app.js(newest);
    await PDV[0].app.burst(String(J));
    // "Lançado" fica 1,5 s na tela: a lista dos últimos pratos é a prova que fica
    await PDV[0].app.until(`(${newest}) !== '${before}' && document.querySelector('[data-weighed]').dataset.weighed === '${J}'`, `prato no ${J} com o cartão certo`);
    planned(J, "BP-KILO", 480);
    scale.grams(0);
    await PDV[0].app.until("/Coloque o prato/.test(document.querySelector('[data-quick-step]').textContent)", "prato retirado");
  });
  await step(`erros de propósito na comanda: produto que não existe não entra; a Maria lança refri no ${J}`, async () => {
    await saleNow(PDV[1], "antes do produto inexistente");
    await openCommand(PDV[1], J);
    const before = await itemCount(PDV[1].app);
    await ui(PDV[1].app).fill("Produto da comanda", "XPTO999");
    await PDV[1].app.key("Enter");
    await sleep(800);
    assert.equal(await itemCount(PDV[1].app), before, "produto inexistente não lança");
    await saleNow(PDV[1], "depois do produto inexistente");
    await drink(PDV[1], J, "BP-REFRI");
    await Promise.all([drained(PDV[0]), drained(PDV[1])]);
  });
  await step(`queda de energia: o PC da Maria desliga com o ${J} no pagamento; o admin cobra o ${J} (antes paga menos e tenta concluir); a Maria volta, tenta concluir a venda antiga e é barrada; cancela a venda`, async () => {
    const m = PDV[1];
    let u = ui(m.app);
    await openCommand(m, J);
    await m.app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] [data-command-item]').length === ${plan[J].items.length}`, "Maria vê o J");
    // o prato da balança pode estar a caminho do StarChef: a comanda aberta relê sozinha e o aviso some
    await m.app.until("!document.querySelector('[data-command-hold]')", `aviso do J sumiu sozinho (${await m.app.js("document.querySelector('[data-command-hold]')?.textContent ?? ''")})`, 30_000);
    await u.click("Ir para pagamento");
    await m.app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Pagamento'", "Maria no pagamento do J");
    await sleep(600);
    await saleNow(m, "antes de desligar");
    await m.app.kill();
    console.log("   PDV 2 desligado à força");
    // o admin cobra o J; distraído, lança só R$ 10 em dinheiro e tenta concluir
    const a = PDV[2], ua = ui(a.app);
    await openCommand(a, J);
    await a.app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] [data-command-item]').length === ${plan[J].items.length}`, "admin vê o J");
    if (await a.app.js("document.querySelector('[data-command-lan]')?.dataset.commandLan === 'reserve'")) {
      // o refri da Maria não chegou ao StarChef antes de o PC dela apagar: só existe na rede; o admin reserva e leva junto
      const hold = await a.app.js("document.querySelector('[data-command-hold]')?.textContent ?? ''");
      console.log(`   aviso no admin: ${hold}`);
      if (!/por Maria/.test(hold)) R.found.push(`o aviso do item só da rede não diz quem lançou: ${hold}`);
      await ua.click("Reservar para cobrar");
      await a.app.until("document.querySelector('[data-command-lan]')?.dataset.commandLan === 'mine'", `admin reservou o J (${await ua.alert()})`);
    }
    await ua.click("Ir para pagamento");
    await a.app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Pagamento'", "admin no pagamento do J");
    await ua.choose("Forma de pagamento", "cash");
    await ua.fill("Valor", "10,00");
    await ua.click("Concluir venda"); // digita menos e manda concluir: lança os R$ 10 e avisa o que falta
    await a.app.until("/Ainda falta/.test(document.querySelector('[data-dialog] [role=alert]')?.textContent ?? '')", "Ainda falta");
    const want = expected(J, null), rest = want - 1000;
    await ua.choose("Forma de pagamento", "debit");
    await ua.fill("Valor", (rest / 100).toFixed(2).replace(".", ","));
    await a.app.key("Enter");
    await sleep(200);
    await a.app.key("Enter");
    await a.app.key("Enter"); // Enter a mais: não cobra duas vezes
    await a.app.until("!document.querySelector('[data-dialog]:not([data-lock])')", `admin concluiu o J (${await ua.alert()})`);
    const sale = (await bridge(a.app, "window.starchef.sales.recent()"))[0];
    assert.equal(sale.totalCents, want, "venda do J");
    plan[J].charges.push({ pdv: 3, sale: sale.id, coupon: null, total: want, items: due(J).length, pays: [["cash", 1000], ["debit", rest]], change: 0 });
    for (const i of due(J)) i.paid = true;
    a.cashIn = (a.cashIn ?? 0) + 1000;
    // a Maria volta: a venda em andamento volta do disco
    m.app = await launch(m.profile, env(m)); u = ui(m.app);
    await m.app.until("document.body.textContent.includes('Burger Palace') && !document.querySelector('[data-login]')", "Maria de volta, sem entrar de novo");
    await m.app.until(`document.querySelector('[aria-live=polite]')?.textContent.replace(/\u00a0/g, ' ').includes('${brl(want).slice(3)}')`, `venda antiga recuperada (${await m.app.footer()})`);
    await saleNow(m, "recuperada");
    const salesBefore = (await bridge(m.app, "window.starchef.sales.recent()")).length;
    for (let i = 0; i < 30 && (await m.app.js("document.querySelector('[data-dialog] h2')?.textContent")) !== "Pagamento"; i++) {
      await sleep(200);
      const at = await m.app.js("({ screens: [...document.querySelectorAll('[data-dialog]')].map((d) => d.querySelector('h2')?.textContent ?? '?').join(' > '), focus: (document.activeElement?.tagName ?? '') + ':' + (document.activeElement?.getAttribute('aria-label') ?? ''), search: document.querySelector('[aria-label=\"Código de barras, código ou quantidade*código\"]')?.value ?? null, total: [...document.querySelectorAll('aside')].map((a) => a.textContent.match(/R\\$\\s?[\\d.,]+/)?.[0]).join('/') })");
      console.log(`   [Enter ${i}] ${JSON.stringify(at)}`);
      await m.app.key("Enter");
    }
    await u.choose("Forma de pagamento", "cash");
    await u.fill("Valor", (want / 100).toFixed(2).replace(".", ","));
    await m.app.key("Enter");
    await sleep(200);
    await m.app.key("Enter");
    await m.app.until("[...document.querySelectorAll('[role=alert]')].some((x) => /cobrad|cobrou|não está mais na comanda|mudou|em cobrança/i.test(x.textContent)) || /cobrad|cobrou|não está mais na comanda|mudou|em cobrança/i.test(document.querySelector('[role=status]')?.textContent ?? '')", `Maria barrada ao concluir a venda antiga (${await u.alert()} | ${await m.app.footer()})`);
    console.log(`   Maria barrada: ${(await u.alert()) || (await m.app.footer())}`);
    assert.equal((await bridge(m.app, "window.starchef.sales.recent()")).length, salesBefore, "a venda antiga não gravou");
    // tira o pagamento e cancela a venda
    for (let i = 0; i < 4 && (await m.app.js("!!document.querySelector('[aria-label=\"Remover pagamento\"]')")); i++) { await m.app.js("document.querySelector('[aria-label=\"Remover pagamento\"]').click()"); await sleep(200); }
    await m.app.key("Escape");
    await m.app.until("!document.querySelector('[data-dialog]:not([data-lock])')", "volta para a venda");
    // o botão Cancelar da venda (Delete cancela só o item); no layout restaurante ele é um quadradinho com dica
    await m.app.js("(() => { const b = [...document.querySelectorAll('button')].find((b) => !b.disabled && b.offsetParent && (/^Cancelar \\(/.test(b.title) || b.textContent.trim().startsWith('Cancelar venda'))); if (!b) throw new Error('sem botão Cancelar'); b.click(); return true; })()");
    await m.app.until("!!document.querySelector('[data-approval]') || /Cancelar venda/i.test(document.querySelector('[data-dialog] h2')?.textContent ?? '')", `diálogo de cancelar a venda (${await u.screens()})`);
    if (await m.app.js("!!document.querySelector('[data-approval] [data-reason]')")) await m.app.js("document.querySelector('[data-approval] [data-reason]').click()");
    await m.app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()");
    await m.app.until("document.querySelector('[aria-live=polite]')?.textContent.replace(/\u00a0/g, ' ').includes('0,00')", `venda antiga cancelada (${await u.alert()})`);
    for (let i = 0; i < 240 && (await lanPeers(m)) < 2; i++) await sleep(500);
  });
  await step("a Maria tenta fechar o caixa com uma venda aberta e é barrada", async () => {
    const m = PDV[1], u = ui(m.app);
    await m.app.key("Escape");
    await m.app.js("document.querySelector('[aria-label=\"Código de barras, código ou quantidade*código\"]')?.focus()");
    await m.app.scan("7891000200209"); // água
    await m.app.until("document.querySelector('[aria-live=polite]')?.textContent.replace(/\u00a0/g, ' ').includes('5,00')", "água na venda");
    await m.app.key("F6");
    await m.app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Caixa'", "página do Caixa");
    await u.click("Fechar caixa");
    await u.fill("Dinheiro contado na gaveta (R$)", "1,00");
    await m.app.key("Enter");
    await m.app.until("/antes de fechar o caixa/.test(document.querySelector('[data-dialog] [role=alert]')?.textContent ?? '')", "barrada com a venda aberta");
    await m.app.key("Escape");
    await m.app.key("Escape");
    await m.app.until("!document.querySelector('[data-dialog]:not([data-lock])')", "de volta à venda");
    // o botão Cancelar da venda (Delete cancela só o item); no layout restaurante ele é um quadradinho com dica
    await m.app.js("(() => { const b = [...document.querySelectorAll('button')].find((b) => !b.disabled && b.offsetParent && (/^Cancelar \\(/.test(b.title) || b.textContent.trim().startsWith('Cancelar venda'))); if (!b) throw new Error('sem botão Cancelar'); b.click(); return true; })()");
    await m.app.until("!!document.querySelector('[data-approval]')", "cancelar a venda da água");
    await m.app.js("document.querySelector('[data-approval] [data-reason]').click()");
    await m.app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()");
    await m.app.until("document.querySelector('[aria-live=polite]')?.textContent.replace(/\u00a0/g, ' ').includes('0,00')", "venda da água cancelada");
  });
  const [, , , , , , , , , , K, L] = NUMBERS;
  await step(`o dia a dia (online): pratos no ${K} e no ${L}; o admin lança 2 sucos no ${K} por engano e cancela um com motivo`, async () => {
    await internet([true, true, true], "todos online");
    await plate(K, 540);
    await plate(L, 415);
    const a = PDV[2];
    await drink(a, K, "BP-SUCO", { times: 2 });
    await a.app.js(`document.querySelector('[aria-label="Cancelar ${PRODUCTS["BP-SUCO"].name}"]').click()`);
    await a.app.until("!!document.querySelector('[data-approval=cancel-item]')", "admin: cancelar o suco a mais");
    await a.app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()"); // distraído: confirma sem motivo
    await sleep(400);
    assert.ok(await a.app.js("!!document.querySelector('[data-approval=cancel-item]')"), "sem motivo não cancela o item");
    await a.app.js("document.querySelector('[data-approval=cancel-item] [data-reason]').click()");
    await a.app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').click()");
    plan[K].items.pop();
    await a.app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] [data-command-item]').length === ${plan[K].items.length}`, `admin: ${K} sem o suco cancelado (${await ui(a.app).alert()})`);
  });
  await step(`o cliente do ${K} não quer pagar a taxa de serviço: o admin tira os 10% e cobra no PIX`, async () => {
    await charge(PDV[2], K, { fee: false, pays: (t) => [["pix", t]] });
  });
  await step(`conta dividida no ${L}: a Maria lança refri e água e cobra só as bebidas no débito; o admin cobra o prato depois no dinheiro`, async () => {
    await drink(PDV[1], L, "BP-REFRI");
    await drink(PDV[1], L, "BP-AGUA");
    await charge(PDV[1], L, { skip: ["BP-KILO"], pays: (t) => [["debit", t]] });
    await drained(PDV[1]);
    await charge(PDV[2], L, { pays: (t) => [["cash", Math.ceil(t / 1000) * 1000]] });
  });
  await step("o admin faz uma sangria: antes tenta tirar mais do que tem na gaveta e é recusado", async () => {
    await movement(PDV[2], "withdrawal", 10000, "depósito no banco", { wrong: 999_900 });
  });
  await step("venda de balcão no admin: lê 3 águas de uma vez (3*código), dá R$ 1,00 de desconto nelas, lê um suco, CPF na nota e paga no PIX", async () => {
    const a = PDV[2], u = ui(a.app);
    await read(a, "3*7891000200209");
    await shows(a, 1500);
    await a.app.key("d", 2, 68); // Ctrl+D: desconto no item selecionado (as águas)
    await a.app.until("/^Desconto/.test([...document.querySelectorAll('[data-dialog] h2')].at(-1)?.textContent ?? '')", `admin: desconto (${await u.screens()})`);
    if (/Desconto$/.test(await a.app.js("[...document.querySelectorAll('[data-dialog] h2')].at(-1)?.textContent"))) throw new Error("o admin (gerente) precisou de senha para dar desconto");
    await a.app.type("1,00");
    await a.app.key("Enter");
    await shows(a, 1400);
    await read(a, "7891000300305");
    await payCounter(a, 2600, (t) => [["pix", t]], { cpf: "52998224725", what: "balcão com desconto e CPF" });
  });
  await step("a Maria guarda uma venda (Ctrl+G), faz outra no dinheiro e retoma a guardada (Ctrl+Shift+G), paga com troco", async () => {
    const m = PDV[1];
    await read(m, "7891000300305"); // suco
    await shows(m, 1200);
    await m.app.key("g", 2, 71);
    await shows(m, 0);
    await read(m, "7891000200209"); // água
    await payCounter(m, 500, (t) => [["cash", t]], { what: "balcão no dinheiro" });
    await m.app.key("G", 10, 71);
    await m.app.until("document.querySelector('[data-dialog] h2')?.textContent === 'Retomar venda guardada'", "vendas guardadas");
    await m.app.key("Enter");
    await payCounter(m, 1200, () => [["cash", 2000]], { what: "venda retomada" });
  });
  await step("o cliente do admin desiste depois de pagar: a loja sem senha do restaurante não deixa cancelar (a tela diz por quê); o gerente liga \"cancelar sem senha\" no StarChef, o admin sincroniza (Ctrl+R) e cancela pelo F2 (motivo curto recusado); o dinheiro sai da gaveta esperada", async () => {
    const a = PDV[2], u = ui(a.app);
    await read(a, "2*7891000100103"); // 2 refris
    const row = await payCounter(a, 1400, (t) => [["cash", t]], { what: "balcão desistido" });
    await drained(a); // só cancela o que já chegou ao StarChef (a tela diz para esperar o envio)
    await a.app.key("F2");
    await a.app.until("!!document.querySelector('tr[data-sale=completed]')", "admin: pedidos (F2)");
    await a.app.js(`(() => { const r = [...document.querySelectorAll('tr[data-sale=completed]')].find((r) => r.textContent.replace(/\u00a0/g, ' ').includes('${money(1400)}')); if (!r) throw new Error('venda não está no F2'); r.click(); return true; })()`);
    const openCancel = async () => {
      // A lista pode ser redesenhada logo depois do Ctrl+R (a sincronização ainda termina): clica até o detalhe abrir.
      const hasButton = "[...document.querySelectorAll('[data-dialog] button')].some((b) => b.textContent.trim().replace(/^(Alt|Ctrl|Shift)\\+\\w/, '').startsWith('Cancelar venda') && !b.disabled)";
      for (let i = 0; i < 40 && !(await a.app.js(hasButton)); i++) {
        await a.app.js(`(() => { const r = [...document.querySelectorAll('tr[data-sale=completed]')].find((r) => r.textContent.replace(/\u00a0/g, ' ').includes('${money(1400)}')); if (r) r.click(); return true; })()`);
        await sleep(250);
      }
      await u.click("Cancelar venda", "[data-dialog]");
      await a.app.until("!!document.querySelector('[data-cancel-order]')", "admin: cancelar a venda");
    };
    await openCancel();
    if (!store.cancel_without_password && await a.app.js("!!document.querySelector('[data-no-password]')")) {
      assert.equal(await a.app.js("document.querySelector('[data-dialog] footer [data-variant=danger]').disabled"), true, "sem senha da loja o botão não cancela");
      for (let i = 0; i < 4 && (await a.app.js("!!document.querySelector('[data-dialog]:not([data-lock])')")); i++) await a.app.key("Escape");
      await api("PATCH", `/restaurants/${STORE}/`, { cancel_without_password: true });
      restoreCancel = true;
      await a.app.key("r", 2, 82); // Ctrl+R: baixa de novo a configuração da loja
      for (let i = 0; i < 60 && !(await a.app.js("window.starchef.session.current().then((r) => !!(r?.data ?? r)?.cancelFree)").catch(() => false)); i++) await sleep(500);
      await a.app.key("F2");
      await a.app.until("!!document.querySelector('tr[data-sale=completed]')", "admin: pedidos (F2) de novo");
      await openCancel();
      assert.equal(await a.app.js("!!document.querySelector('[data-no-password]')"), false, `depois de sincronizar, cancela sem senha (${await a.app.js("document.querySelector('[data-cancel-order]').textContent")})`);
    }
    await u.fill("Motivo", "desistiu");
    await a.app.key("Enter");
    await a.app.until("/15 caracteres/.test(document.querySelector('[data-cancel-order]')?.textContent ?? '')", "motivo curto recusado");
    await u.fill("Motivo", "Cliente desistiu da compra");
    await a.app.key("Enter");
    await a.app.until("!document.querySelector('[data-cancel-order]')", `venda cancelada (${await u.alert()})`);
    const s = (await bridge(a.app, "window.starchef.sales.recent()")).find((x) => x.id === row.sale);
    assert.equal(s?.cancelled, true, "a venda ficou cancelada no PDV");
    row.cancelled = true;
    a.cashIn -= 1400; // a gaveta devolve o dinheiro
    for (let i = 0; i < 4 && (await a.app.js("!!document.querySelector('[data-dialog]:not([data-lock])')")); i++) await a.app.key("Escape");
  });
  await step("mesa (F3): o admin abre uma mesa livre, lança batata e refri, 2 pessoas, e cobra no crédito com a taxa", async () => {
    const a = PDV[2], u = ui(a.app);
    // Cada título que o diálogo mostrar depois do F3: o admin fechou as comandas cobrando uma (a 15911 na falha vista);
    // a abertura seguinte não pode passar nem por um quadro pela comanda de antes.
    await a.app.js("(() => { window.__titles = []; const o = new MutationObserver(() => { for (const h of document.querySelectorAll('[data-dialog] h2')) if (window.__titles.at(-1) !== h.textContent) window.__titles.push(h.textContent); }); o.observe(document.body, { subtree: true, childList: true, characterData: true }); window.__stopTitles = () => o.disconnect(); return true; })()");
    await a.app.key("F3");
    // a tela e o aviso de quando o tempo esgotou (lidos antes da espera, mostravam o instante depois do F3)
    await a.app.until("!!document.querySelector('[data-table]')", "admin: mesas").catch(async (e) => { throw new Error(`${e.message} (${await u.screens()} | ${await u.alert()})`); });
    const titles = await a.app.js("(window.__stopTitles(), window.__titles)");
    assert.ok(!titles.some((t) => t.startsWith("Comanda ")), `F3 mostrou a comanda de antes: ${titles.join(" → ")}`);
    const table = await a.app.js("(() => { const c = [...document.querySelectorAll('[data-table]')].find((c) => /livre/.test(c.textContent)); if (!c) return null; c.querySelector('button').click(); return c.dataset.table; })()");
    if (!table) throw new Error("nenhuma mesa livre na loja de teste");
    await a.app.until("!!document.querySelector('[aria-label=\"Produto da mesa\"]')", `admin: mesa ${table} aberta (${await u.alert()})`);
    const lines = [];
    for (const code of ["BP-BATATA", "BP-REFRI"]) {
      const before = await a.app.js("document.querySelectorAll('[data-table-item]').length");
      await u.fill("Produto da mesa", code);
      await a.app.key("Enter");
      for (let i = 0; i < 30 && !(await a.app.js("!!document.querySelector('[data-options-price]')")) && (await a.app.js("document.querySelectorAll('[data-table-item]').length")) === before; i++) await sleep(100);
      if (await a.app.js("!!document.querySelector('[data-options-price]')")) await u.click("Confirmar");
      await a.app.until(`document.querySelectorAll('[data-table-item]').length > ${before}`, `admin: ${code} na mesa ${table} (${await u.alert()})`);
      lines.push(price(code));
    }
    for (let k = 0; k < 6 && (await a.app.js("Number(document.querySelector('[data-guests]').dataset.guests)")) < 2; k++) { await a.app.js("document.querySelector('[aria-label=\"Mais uma pessoa\"]').click()"); await sleep(300); }
    assert.equal(await a.app.js("document.querySelector('[data-guests]').dataset.guests"), "2", "2 pessoas na mesa");
    await u.click("Ir para pagamento", "body");
    const sub = lines.reduce((x, y) => x + y, 0);
    const row = await payCounter(a, sub + percentOf(sub, FEE_BP), (t) => [["credit", t]], { open: false, what: `mesa ${table}` });
    row.table = table;
  });
  await step("tudo de volta online: as filas dos 3 esvaziam sem recusa", async () => {
    await internet([true, true, true], "todos online");
    await Promise.all(PDV.map((p) => drained(p)));
  });
  await step("StarChef: cada comanda sem item em aberto; cada venda com o valor do plano, os itens e os pagamentos", async () => {
    let sum = 0, want = 0;
    for (const n of NUMBERS) {
      const left = (await api("GET", `/commands/${CARDS[n].id}/items/`)).items.filter((i) => !["paid", "cancelled", "canceled"].includes(String(i.status)));
      if (plan[n].charges.length && left.length) note(`comanda ${n}: ${left.length} item(ns) ainda em aberto no StarChef depois de cobrada: ${left.map((i) => `${i.product_name ?? i.description ?? i.id} ${i.status}`).join(", ")}`);
      if (!plan[n].charges.length && plan[n].items.length) note(`comanda ${n}: lançada e não cobrada no teste`);
      for (const ch of plan[n].charges) {
        const o = await api("GET", `/orders/${ch.sale}/`);
        const total = Math.round(Number(o.total) * 100), paid = (o.payments ?? []).reduce((a, x) => a + Math.round(Number(x.amount) * 100), 0);
        sum += total; want += ch.total;
        if (total !== ch.total) note(`comanda ${n}: venda ${ch.sale} no StarChef com ${brl(total)}, plano ${brl(ch.total)}`);
        if (paid < total) note(`comanda ${n}: pagamentos ${brl(paid)} abaixo do total ${brl(total)}`);
        if (o.payment_status !== "paid") note(`comanda ${n}: pedido ${o.payment_status}`);
        const items = (o.items ?? []).filter((i) => !i.is_cancelled && i.status !== "cancelled");
        if (items.length !== ch.items) note(`comanda ${n}: ${items.length} itens no pedido, cobrados ${ch.items}`);
      }
    }
    for (const c of counter) {
      const o = await api("GET", `/orders/${c.sale}/`);
      const total = Math.round(Number(o.total) * 100), paid = (o.payments ?? []).reduce((a, x) => a + Math.round(Number(x.amount) * 100), 0);
      if (c.cancelled) {
        if (!/cancel/i.test(String(o.status))) note(`${c.what}: venda cancelada no PDV, no StarChef ${o.status}/${o.payment_status}`);
        continue;
      }
      sum += total; want += c.total;
      if (total !== c.total) note(`${c.what}: venda ${c.sale} no StarChef com ${brl(total)}, no PDV ${brl(c.total)}`);
      if (paid < total) note(`${c.what}: pagamentos ${brl(paid)} abaixo do total ${brl(total)}`);
      if (o.payment_status !== "paid") note(`${c.what}: pedido ${o.payment_status}`);
      if (c.table && o.order_type !== "table") note(`${c.what}: pedido ${o.order_type} no StarChef, devia ser de mesa`);
      if (c.cpf && String(o.fiscal_customer_cpf ?? "").replace(/\D/g, "") !== c.cpf) note(`${c.what}: CPF ${c.cpf} não chegou ao pedido (${o.fiscal_customer_cpf ?? "vazio"})`);
    }
    await step("fechamento: o admin conta o dinheiro certo e fecha; a Maria conta R$ 1,00 a menos e deixa a divergência para o gerente", async () => {
      const exp3 = PDV[2].openingCents + (PDV[2].cashIn ?? 0), exp2 = PDV[1].openingCents + (PDV[1].cashIn ?? 0);
      console.log(`   gaveta esperada: Maria ${brl(exp2)}, admin ${brl(exp3)}`);
      // loja sem senha do restaurante: a sangria e o suprimento esperam o gerente no StarChef, que aprova antes do fechamento
      for (const p of [PDV[1], PDV[2]]) {
        const st = (await all(`/cash-stations/?restaurant=${STORE}`)).find((x) => x.name === p.station);
        const reg = st?.current_session ? await api("GET", `/cash-register/${st.current_session.id}/`) : null;
        const pending = (reg?.movements ?? []).filter((m) => ["supply", "withdrawal"].includes(m.movement_type) && m.status === "pending");
        if (pending.length !== (p.movements ?? 0)) note(`caixa ${p.station}: ${pending.length} movimento(s) esperando o gerente no StarChef, feitos ${p.movements ?? 0}`);
        for (const m of pending) await api("POST", `/cash-register/${reg.id}/approve/`, { movement: m.id, reason: "gerente conferiu" });
      }
      assert.equal(await closeCash(PDV[2], exp3), false, "admin: sem divergência");
      assert.equal(await closeCash(PDV[1], exp2 - 100), true, "Maria: divergência de R$ 1,00");
      for (const p of [PDV[1], PDV[2]]) if ((p.movements ?? 0) && p.unapprovedWarn !== p.movements) note(`caixa ${p.station}: o fechamento avisou ${p.unapprovedWarn} movimento(s) esperando o gerente, feitos ${p.movements}`);
      await Promise.all([drained(PDV[1]), drained(PDV[2])]);
      for (const [p, counted] of [[PDV[1], exp2 - 100], [PDV[2], exp3]]) {
        const st = (await all(`/cash-stations/?restaurant=${STORE}`)).find((x) => x.name === p.station);
        const last = st.recent_sessions?.[0];
        if (!last || !String(last.status).startsWith("closed") && !String(last.status).startsWith("pending")) note(`caixa ${p.station}: no StarChef ${last?.status ?? "sem turno"}`);
        if (last && Math.round(Number(last.actual_amount) * 100) !== counted) note(`caixa ${p.station}: contado no StarChef ${last.actual_amount}, informado ${brl(counted)}`);
        // a diferença do StarChef usa as vendas, os suprimentos e as sangrias que ele recebeu: a mesma conta do PDV
        const diff = last ? Math.round(Number(last.difference_amount) * 100) : null, want = counted - (p.openingCents + (p.cashIn ?? 0));
        if (diff !== null && diff !== want) note(`caixa ${p.station}: diferença no StarChef ${brl(diff ?? 0)}, devia ser ${brl(want)} (vendas em dinheiro, suprimento e sangria)`);
        console.log(`   ${p.station} no StarChef: ${last?.status}, contado ${last?.actual_amount}, diferença ${last?.difference_amount}`);
      }
    });
    console.log(`   StarChef: ${brl(sum)} em ${Object.values(plan).reduce((a, x) => a + x.charges.length, 0)} vendas de comanda e ${counter.filter((c) => !c.cancelled).length} de balcão; plano ${brl(want)}`);
    assert.equal(sum, want, "total do StarChef igual ao plano");
  });
} catch (e) {
  failed = e;
} finally {
  if (restoreCancel) await api("PATCH", `/restaurants/${STORE}/`, { cancel_without_password: false }).catch((e) => console.error(`(não voltou o cancelar sem senha: ${e.message})`));
  if (failed) {
    console.error(`\nFALHOU: ${failed.stack ?? failed}`);
    for (const p of PDV) if (p.app) { try { await p.app.shot(join(base, `pdv${p.n}-falha.png`)); console.error(`PDV ${p.n}: ${await ui(p.app).screens()} | ${await p.app.footer().catch(() => "")} | ${await ui(p.app).alert()}`); } catch { /* fechado */ } }
  }
  if (!process.env.MANTER) for (const p of PDV) { await p.app?.kill().catch(() => {}); p.net?.close(); }
  // o fechamento com diferença fica esperando o gerente: o caixa não pode ficar ocupado para os próximos testes
  if (!process.env.MANTER) await releaseOpen("fim do teste").catch((e) => console.error(`(caixas não liberados: ${e.message})`));
  scale.close();
  console.log(`\n${log.length} passos ok${R.found.length ? `; achados: ${R.found.length}\n - ${R.found.join("\n - ")}` : ""}`);
  process.exitCode = failed ? 1 : 0;
}
