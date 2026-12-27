/**
 * Sincronização e operação sem internet, pela TELA, com os 3 PDVs da loja de teste (loja.mjs) contra o StarChef do
 * Docker. Procura o que se perde, duplica ou trava quando a internet falha de jeitos menos óbvios:
 *
 *   1. resposta perdida: o StarChef grava e a resposta não volta (o PDV reenvia) — nada pode entrar duas vezes;
 *   2. internet piscando enquanto o caixa lança e cobra;
 *   3. PDV reiniciado sem internet com o lançamento ainda na fila;
 *   4. item cancelado sem internet num caixa e a comanda cobrada pela rede em outro;
 *   5. garçom lança pelo StarChef enquanto o caixa está sem internet: o caixa cobra o que conhece e o novo fica em aberto;
 *   6. preço mudou no StarChef com o caixa sem internet (vendido pelo preço antigo);
 *   7. cupom de uso único usado em dois caixas com o servidor fora do ar; fechamento de caixa sem internet.
 *
 *   backend: dev/backend-3pdv.compose.yml (porta 18090; docs/07-testes-manuais.md, seção 12)
 *   npm run test:e2e:sync
 */
import assert from "node:assert/strict";
import { join } from "node:path";

import { launch, sleep } from "./harness.mjs";
import {
  api, all, step, R, note, STORE, PRODUCTS, NUMBERS, CARDS, base, scale, PDV, env, ui, bridge, counts, login, openCash,
  plan, brl, planned, expected, openQuickScale, plate, openCommand, drink, charge, closeCash, internet, drained, copies, lanPeers, releaseOpen,
} from "./loja.mjs";

// cupom de uso único desta rodada (criado antes de os PDVs abrirem: eles o baixam com o catálogo)
const UNICO = `UNICO${Date.now() % 100000}`;
await api("POST", "/promotions/coupons/", { restaurant: STORE, code: UNICO, name: "Uso único", discount_kind: "percent", discount_value: "10.00", usage_limit: 1, is_enabled: true });
const AGUA = PRODUCTS["BP-AGUA"];
const setWaterPrice = (v) => api("PATCH", `/menu/products/${AGUA.id}/`, { sale_price: v });

const waitPeers = async (p, min = 2) => { for (let i = 0; i < 240 && (await lanPeers(p)) < min; i++) await sleep(500); };
/** Cancela, na comanda aberta, o primeiro item com esta descrição (motivo da lista). */
async function voidItem(p, description) {
  const app = p.app;
  await app.js(`document.querySelector('[aria-label="Cancelar ${description}"]:not([disabled])').click()`);
  await app.until("!!document.querySelector('[data-approval]')", `PDV ${p.n}: cancelar ${description}`);
  await app.js("document.querySelector('[data-approval] [data-reason]').click()");
  await app.js("[...document.querySelectorAll('[data-dialog]')].at(-1).querySelector('footer [data-variant=danger]').click()");
  await app.until("!document.querySelector('[data-approval]')", `PDV ${p.n}: ${description} cancelado (${await ui(app).alert()})`);
}
const open = async (n) => (await api("GET", `/commands/${CARDS[n].id}/items/`)).items;
const notCancelled = (i) => !["cancelled", "canceled"].includes(String(i.status)) && !i.is_cancelled;

let failed = null;
try {
  await step("abre os 3 PDVs, entram, abrem os caixas e se enxergam na rede; o PDV 1 vira Balança Rápida", async () => {
    for (const p of PDV) p.app = await launch(p.profile, env(p));
    for (const p of PDV) await login(p);
    await openCash(PDV[1]);
    await openCash(PDV[2]);
    for (const p of PDV) await waitPeers(p);
    const r = await PDV[0].app.js("window.starchef.hardware.save({ scale: { port: 'COM9', baudRate: 9600, protocol: 'filizola', mode: 'passive', autoConfirm: false, toleranceGrams: 2, settleMs: 600 }, barcode: { clipboard: false, labels: [] } })");
    assert.equal(r.ok, true, r.error);
    await openQuickScale();
  });
  const [N1, N2, N3, N4, N5, N6, N7, N8] = NUMBERS;
  await step(`pratos online nas comandas ${N1}–${N8}`, async () => {
    for (const [n, g] of [[N1, 410], [N2, 377], [N3, 521], [N4, 299], [N5, 605], [N6, 450], [N7, 512], [N8, 333]]) await plate(n, g);
    await Promise.all([PDV[1], PDV[2]].map((p) => copies(p, [N1, N2, N3, N4, N5, N6, N7, N8])));
  });

  await step(`1. resposta perdida (PDV 2): a Maria lança 2 refris no ${N1} e cobra no dinheiro; o StarChef grava e as respostas não voltam`, async () => {
    const m = PDV[1];
    m.net.mode("lossy");
    await drink(m, N1, "BP-REFRI", { times: 2 });
    await sleep(4000); // a fila tenta e perde as respostas
    await charge(m, N1, { pays: (t) => [["cash", Math.ceil(t / 1000) * 1000]] });
    await sleep(4000);
    const lost = m.net.lost;
    m.net.mode("ok");
    console.log(`   respostas perdidas: ${lost}`);
    if (!lost) note("cenário 1: nenhuma resposta perdida (o repassador não pegou o envio)");
    await drained(m);
  });

  await step(`2. internet piscando no PDV 3: o admin lança água e suco no ${N2} e cobra no PIX`, async () => {
    const a = PDV[2];
    let up = true;
    const flap = setInterval(() => { up = !up; a.net.set(up); }, 700);
    try {
      await drink(a, N2, "BP-AGUA");
      await drink(a, N2, "BP-SUCO");
      await charge(a, N2, { pays: (t) => [["pix", t]] });
    } finally { clearInterval(flap); a.net.set(true); }
    await drained(a);
  });

  await step(`3. a Maria sem internet lança refri no ${N3}, o PC reinicia ainda sem internet, ela cobra no débito`, async () => {
    const m = PDV[1];
    await internet([true, false, true], "PDV 2 sem internet");
    await drink(m, N3, "BP-REFRI");
    const queued = (await counts(m.app)).pending;
    await m.app.kill();
    console.log(`   PDV 2 reiniciado com ${queued} na fila`);
    m.app = await launch(m.profile, env(m));
    await m.app.until("document.body.textContent.includes('Burger Palace') && !document.querySelector('[data-login]')", "Maria de volta, sem entrar de novo");
    const after = (await counts(m.app)).pending;
    if (after < queued) note(`cenário 3: a fila tinha ${queued} antes do reinício e ${after} depois`);
    await waitPeers(m, 1);
    await charge(m, N3, { pays: (t) => [["debit", t]] });
    await internet([true, true, true], "PDV 2 de volta");
    await drained(m);
  });

  await step(`4. a Maria sem internet lança 2 sucos no ${N4} e cancela 1; o admin (online) cobra o ${N4} pela rede`, async () => {
    const m = PDV[1], a = PDV[2];
    await internet([true, false, true], "PDV 2 sem internet");
    await drink(m, N4, "BP-SUCO", { times: 2 });
    await voidItem(m, "Suco Natural");
    plan[N4].items.pop();
    await openCommand(a, N4);
    await a.app.until(`document.querySelectorAll('aside[aria-label="Itens da comanda"] [data-command-item]').length === ${plan[N4].items.length}`, `admin vê o ${N4} sem o suco cancelado (tela: ${await a.app.js("document.querySelectorAll('aside[aria-label=\"Itens da comanda\"] [data-command-item]').length")})`, 30_000);
    await charge(a, N4, { pays: (t) => [["credit", t]] });
    await internet([true, true, true], "PDV 2 de volta");
    await Promise.all([drained(m), drained(a)]);
    const left = (await open(N4)).filter(notCancelled).filter((i) => String(i.status) !== "paid");
    if (left.length) note(`cenário 4: ${N4} com item em aberto no StarChef: ${left.map((i) => `${i.product_name ?? i.id} ${i.status}`).join(", ")}`);
  });

  await step(`5. o garçom lança suco no ${N5} pelo StarChef com a Maria sem internet; ela cobra o que conhece; o suco fica em aberto e o admin o cobra`, async () => {
    const m = PDV[1], a = PDV[2];
    await internet([true, false, true], "PDV 2 sem internet");
    await api("POST", `/commands/${CARDS[N5].id}/items/`, { product: PRODUCTS["BP-SUCO"].id, quantity: 1 }, "garcom.joao");
    await charge(m, N5, { pays: (t) => [["cash", t]] });
    await internet([true, true, true], "PDV 2 de volta");
    await drained(m);
    const left = (await open(N5)).filter(notCancelled).filter((i) => String(i.status) !== "paid");
    console.log(`   no StarChef depois da venda sem internet: ${left.map((i) => `${i.product_name ?? i.id} ${i.status}`).join(", ") || "nada em aberto"}`);
    if (left.length !== 1) note(`cenário 5: esperado só o suco do garçom em aberto no ${N5}, há ${left.length}`);
    plan[N5].items = [];
    planned(N5, "BP-SUCO", 1000);
    // a tela de comandas lê a cópia local (canal ao vivo e cargas): mede quanto o lançamento do garçom leva para chegar
    const t0 = Date.now();
    let seen = false;
    for (; Date.now() - t0 < 90_000; await sleep(500)) {
      const c = await a.app.js(`window.starchef.commands.find('${N5}')`);
      const d = c.ok ? await a.app.js(`window.starchef.commands.items('${c.data.id}')`) : null;
      if (d?.ok && d.data.items.some((i) => i.description === PRODUCTS["BP-SUCO"].name)) { seen = true; break; }
    }
    const took = (Date.now() - t0) / 1000;
    console.log(`   o suco do garçom apareceu no admin em ${took.toFixed(1)} s`);
    if (!seen) throw new Error("o suco do garçom não chegou à cópia do admin em 90 s");
    if (took > 20) note(`cenário 5: o suco lançado pelo garçom no StarChef levou ${took.toFixed(0)} s para aparecer na comanda do admin (canal ao vivo atrasado)`);
    await charge(a, N5, { pays: (t) => [["debit", t]] });
    await drained(a);
  });

  await step(`6. a água sobe para R$ 6,00 no StarChef com o admin sem internet; ele lança e cobra o ${N6} pelo preço que tem (R$ 5,00)`, async () => {
    const a = PDV[2];
    await internet([true, true, false], "PDV 3 sem internet");
    await setWaterPrice("6.00");
    await drink(a, N6, "BP-AGUA"); // plano com o preço antigo: é o que o PDV sem internet conhece
    await charge(a, N6, { pays: (t) => [["pix", t]] });
    await internet([true, true, true], "PDV 3 de volta");
    await drained(a);
  });

  await step(`7. servidor fora do ar: a Maria cobra o ${N7} e o admin o ${N8}, os dois com o cupom de uso único ${UNICO}; a Maria fecha o caixa sem internet`, async () => {
    const m = PDV[1], a = PDV[2];
    await internet([false, false, false], "servidor fora do ar");
    await Promise.all([
      charge(m, N7, { coupon: UNICO, pays: (t) => [["pix", t]] }),
      charge(a, N8, { coupon: UNICO, pays: (t) => [["voucher", t]] }),
    ]);
    const exp2 = m.openingCents + (m.cashIn ?? 0);
    console.log(`   gaveta da Maria: ${brl(exp2)}`);
    await closeCash(m, exp2).catch((e) => note(`cenário 7: fechar o caixa sem internet falhou: ${e.message.split("\n")[0]}`));
    await internet([true, true, true], "todos online");
    await Promise.all([drained(m), drained(a)]);
  });

  await step("o admin fecha o caixa online; as filas dos 3 vazias, sem recusa", async () => {
    const a = PDV[2];
    await closeCash(a, a.openingCents + (a.cashIn ?? 0));
    await Promise.all(PDV.map((p) => drained(p)));
  });

  await step("StarChef: cada venda com o valor cobrado, cada comanda sem item em aberto e sem item duplicado; caixas fechados", async () => {
    let sum = 0, want = 0;
    for (const n of [N1, N2, N3, N4, N5, N6, N7, N8]) {
      // depois de paga, a comanda no StarChef mostra só o que ficou em aberto; os itens cobrados estão nos pedidos
      const left = (await open(n)).filter(notCancelled).filter((i) => String(i.status) !== "paid");
      if (left.length) note(`comanda ${n}: ${left.length} item(ns) em aberto no StarChef: ${left.map((i) => `${i.product_name ?? i.id} ${i.status}`).join(", ")}`);
      for (const ch of plan[n].charges) {
        const o = await api("GET", `/orders/${ch.sale}/`).catch((e) => { note(`comanda ${n}: venda ${ch.sale} não está no StarChef (${e.message.slice(0, 80)})`); return null; });
        if (!o) continue;
        const total = Math.round(Number(o.total) * 100), paid = (o.payments ?? []).reduce((x, p) => x + Math.round(Number(p.amount) * 100), 0);
        sum += total; want += ch.total;
        if (total !== ch.total) note(`comanda ${n}: venda no StarChef com ${brl(total)}, cobrado no caixa ${brl(ch.total)}`);
        if (paid < total) note(`comanda ${n}: pagamentos ${brl(paid)} abaixo do total ${brl(total)}`);
        if (o.payment_status !== "paid") note(`comanda ${n}: pedido ${o.payment_status}`);
        const lines = (o.items ?? []).filter((i) => !i.is_cancelled && i.status !== "cancelled");
        if (lines.length !== ch.items) note(`comanda ${n}: ${lines.length} itens no pedido do StarChef, cobrados ${ch.items} (duplicou ou perdeu)`);
        if (ch.coupon) console.log(`   ${n}: cupom ${o.coupon_code || "—"}, desconto ${o.discount ?? o.discount_amount ?? "—"}, total ${brl(total)}`);
      }
    }
    for (const p of [PDV[1], PDV[2]]) {
      const st = (await all(`/cash-stations/?restaurant=${STORE}`)).find((x) => x.name === p.station);
      const last = st.recent_sessions?.[0];
      console.log(`   ${p.station}: ${last?.status}, contado ${last?.actual_amount}, diferença ${last?.difference_amount}`);
      if (!last || !/^(closed|pending)/.test(String(last.status))) note(`caixa ${p.station}: no StarChef ${last?.status ?? "sem turno"}`);
    }
    console.log(`   StarChef: ${brl(sum)}; cobrado nos caixas ${brl(want)}`);
    if (sum !== want) note(`total do StarChef ${brl(sum)} diferente do cobrado ${brl(want)}`);
  });
} catch (e) {
  failed = e;
} finally {
  await setWaterPrice("5.00").catch(() => {});
  if (failed) {
    console.error(`\nFALHOU: ${failed.stack ?? failed}`);
    for (const p of PDV) if (p.app) { try { await p.app.shot(join(base, `pdv${p.n}-falha.png`)); console.error(`PDV ${p.n}: ${await ui(p.app).screens()} | ${await p.app.footer().catch(() => "")} | ${await ui(p.app).alert()}`); } catch { /* fechado */ } }
  }
  if (!process.env.MANTER) for (const p of PDV) { await p.app?.kill().catch(() => {}); p.net?.close(); }
  // o fechamento com diferença fica esperando o gerente: o caixa não pode ficar ocupado para os próximos testes
  if (!process.env.MANTER) await releaseOpen("fim do teste").catch((e) => console.error(`(caixas não liberados: ${e.message})`));
  scale.close();
  console.log(`\n${R.found.length ? `achados: ${R.found.length}\n - ${R.found.join("\n - ")}` : "nenhum achado"}`);
  process.exitCode = failed ? 1 : 0;
}
