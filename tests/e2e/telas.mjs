/**
 * Fotos de todas as telas com o backend de teste, e defeitos que se medem (texto cortado, rolagem lateral, erro no console).
 *   node tests/e2e/telas.mjs <pasta> [largura altura]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, sleep } from "./harness.mjs";

const out = process.argv[2] ?? tmpdir(), width = Number(process.argv[3] ?? 1366), height = Number(process.argv[4] ?? 768), profile = mkdtempSync(join(tmpdir(), "starchef-telas-"));
writeFileSync(join(profile, "config.json"), JSON.stringify({ apiUrl: "http://127.0.0.1:18080/api/v1" }));
const app = await launch(profile);
const problems = [];
const shot = async (name) => {
  await sleep(700);
  await app.shot(join(out, `${width}-${name}.png`));
  const p = await app.js(`(() => {
    const bad = [], root = [...document.querySelectorAll('[data-dialog]')].at(-1) ?? document.body;
    if (document.documentElement.scrollWidth > innerWidth) bad.push('rolagem lateral ' + document.documentElement.scrollWidth);
    for (const b of root.querySelectorAll('button')) { const r = b.getBoundingClientRect(); if (r.width && b.scrollWidth > b.clientWidth + 2) bad.push('botão cortado: ' + b.textContent.trim().slice(0, 30)); if (r.width && (r.right > innerWidth + 1 || r.left < -1)) bad.push('fora da tela: ' + (b.textContent.trim() || b.title)); }
    const d = root.querySelector('[role=dialog]'); if (d) { const r = d.getBoundingClientRect(); if (r.bottom > innerHeight || r.top < 0) bad.push('diálogo maior que a tela'); }
    const h = document.querySelector('header.app-drag'); if (h && h.scrollWidth > h.clientWidth + 1) bad.push('cabeçalho estoura ' + (h.scrollWidth - h.clientWidth) + 'px');
    if (h) for (const x of h.querySelectorAll('span, strong, button')) { const r = x.getBoundingClientRect(); if (r.width && r.height > 34) bad.push('cabeçalho quebra linha: ' + x.textContent.slice(0, 20)); if (r.width && r.right > innerWidth - parseFloat(getComputedStyle(h).paddingRight) + 1) bad.push('cabeçalho sob os botões: ' + (x.textContent.slice(0, 20) || x.title)); }
    for (const i of root.querySelectorAll('input:not([type=checkbox]):not([type=radio]), select')) if (!i.getAttribute('aria-label') && !i.closest('label') && !i.placeholder) bad.push('campo sem nome');
    return bad;
  })()`);
  if (p.length) problems.push([name, ...p]);
};
/** Esc até voltar à venda (um modal por cima de página fecha primeiro). */
const leave = async () => { for (let i = 0; i < 3 && (await app.js("!!document.querySelector('[data-dialog]')")); i++) { await app.key("Escape"); await sleep(200); } };
const open = async (name, key, shift = 0, vk) => { await app.key(key, shift, vk); await sleep(name === "pedidos" ? 5000 : 700); await shot(name); await leave(); };
try {
  await app.size(width, height);
  await shot("login");
  await app.js("document.querySelector('[aria-label=Usuário]').select()");
  await app.type("admin");
  await app.js("document.querySelector('[aria-label=Senha]').focus()");
  await app.type("admin12345");
  await app.key("Enter");
  await app.until("!!document.querySelector('[data-login=choose]') || document.body.textContent.includes('produtos ·')", "entrar");
  await app.js("[...document.querySelectorAll('[data-login=choose] button')].find((b) => b.textContent.includes('Burger Palace'))?.click()");
  await app.until("document.body.textContent.includes('produtos ·')", "loja");
  await app.until("!!document.querySelector('[data-lock]')", "bloqueio do caixa fechado");
  await shot("caixa-fechado");
  await app.key("Enter");
  await sleep(500);
  await shot("abrir-caixa");
  await app.type("100,00");
  await app.key("Enter");
  await app.until("!document.querySelector('[data-dialog]')", "caixa aberto");
  await open("caixa", "F6");
  await app.scan("BP-REFRI");
  await app.scan("BP-AGUA");
  await shot("venda");
  await app.type("refri");
  await app.until("!!document.querySelector('[data-hit]')", "lista de nomes");
  await shot("busca-nome");
  await app.key("Escape");
  await open("cancelar-item", "Delete");
  // Pior caso do cabeçalho: botões nativos (o emulador não os mostra) e todos os alertas juntos.
  await app.js(`(() => {
    const st = document.createElement('style'); st.textContent = '.app-drag{padding-right:152px !important}'; document.head.append(st);
    const tag = [...document.querySelectorAll('header span')].find((x) => x.textContent.trim() === 'Online');
    for (const t of ['SEFAZ: fora', 'Contingência: 5 h', 'Guardadas: 3']) { const c = tag.cloneNode(true); c.textContent = t; tag.after(c); }
  })()`);
  await shot("cabecalho-cheio");
  for (const [name, key, shift, vk] of [["pedidos", "F2", 0], ["mesas", "F3", 0], ["comandas", "F4", 0], ["cliente", "F5", 0], ["produtos", "F7", 0], ["mais", "F8", 0], ["envio", "F9", 0], ["ajuda", "F12", 0], ["busca", "f", 2, 70], ["desconto", "d", 2, 68], ["acrescimo", "D", 10, 68], ["quantidade", "q", 2, 81], ["cpf", "u", 2, 85], ["recuperar", "G", 10, 71], ["cancelar", "n", 2, 78]]) await open(name, key, shift, vk);
  await app.key("F5");
  await app.until("!!document.querySelector('[data-customer]')", "clientes");
  await app.js("document.querySelector('[data-customer]').click()");
  await app.until("!!document.querySelector('[data-customer-detail]')", "detalhe do cliente");
  await shot("cliente-detalhe");
  await app.js("[...document.querySelectorAll('header button')].find((b) => b.textContent.includes('Editar')).click()");
  await shot("cliente-editar");
  await leave();
  for (const name of ["Equipamentos", "Nota fiscal", "Cozinha", "Relatório"]) { await app.key("F8"); await app.js(`[...document.querySelectorAll("[data-dialog] button")].find((b) => b.textContent.includes("${name}")).click()`); await sleep(500); await shot(name); await app.key("F1"); }
  await app.key("F1");
  await app.js("document.querySelector('nav button')?.click()");
  await app.key("F1");
  await app.key("Enter");
  await sleep(700);
  await shot("pagamento");
  await app.key("u", 2, 85);
  await shot("pagamento-cpf");
  await leave();
  await app.key("F2");
  await app.until("!!document.querySelector('[data-order]')", "pedidos");
  await app.js("document.querySelector('[data-order]').click()");
  await app.until("!!document.querySelector('[data-order-detail]')", "pedido");
  await shot("pedido");
  await app.js("[...document.querySelectorAll('[role=toolbar] button')].find((b) => b.textContent.startsWith('Editar')).click()");
  await app.until("!!document.querySelector('[data-order-editor]')", "pedido na venda");
  await shot("pedido-editar");
  await app.key("Escape");
  await app.key("F1");
  await app.scan("BP-KILO");
  await sleep(500);
  await shot("pesagem");
  await app.key("Escape");
  await app.js("document.querySelector('button[title=\"Tema escuro\"]')?.click()");
  await open("mesas-escuro", "F3");
  await open("comandas-escuro", "F4");
  await shot("venda-escuro");
  await open("caixa-escuro", "F6");
  await app.js("document.querySelector('button[title=\"Tema claro\"]')?.click()");
  console.log(problems.length ? problems.map((p) => p.join(" | ")).join("\n") : "nenhum problema medido");
  const errors = app.errors();
  console.log(errors.length ? `console: ${errors.slice(0, 6).join("\n")}` : "console limpo");
} catch (e) {
  // Conexão de teste caiu: a tela continua a mesma (só a ferramenta) ou recarregou/morreu (defeito do app)?
  console.error("✖", String(e?.message ?? e).slice(0, 300));
  console.error("diagnóstico:", JSON.stringify(await app.diagnose()));
  process.exitCode = 1;
} finally {
  // O caixa aberto aqui fica preso a este perfil temporário: libera no backend de teste, senão o próximo teste não abre o dele.
  await (async () => {
    const API = "http://127.0.0.1:18080/api/v1";
    const t = (await (await fetch(`${API}/auth/login/`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "admin", password: "admin12345", no_cookie: true }) })).json()).access;
    const go = (m, p, b) => fetch(`${API}${p}`, { method: m, headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: b && JSON.stringify(b) }).then((r) => r.json());
    // Só o caixa DESTE perfil temporário (pelo terminal): nunca o de quem usa o backend de teste no dia a dia.
    const mine = JSON.parse(readFileSync(join(profile, "config.json"), "utf8")).installationId;
    for (const s of (await go("GET", "/cash-register/?ordering=-opened_at&page_size=20")).results ?? []) {
      if (mine && s.opened_terminal_installation_id === mine && !String(s.status).startsWith("closed")) await go("POST", `/cash-register/${s.id}/force-release/`, { reason: "fim das fotos de tela" });
    }
  })().catch(() => undefined);
  await app.kill();
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 }); } catch { /* o Windows ainda segura a pasta: é só limpeza */ }
}
