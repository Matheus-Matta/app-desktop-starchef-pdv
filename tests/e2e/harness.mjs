/** Abre o Electron real e o controla pelo DevTools Protocol, sem dependência extra. Encerra SÓ o processo que abriu. */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const electron = createRequire(import.meta.url)("electron");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * Login direto no StarChef de teste. O servidor limita logins por minuto (429): espera o que ele pedir e tenta de novo,
 * em vez de devolver um token vazio (as chamadas seguintes dariam 401 e a lista viria vazia, sem dizer por quê).
 */
export async function login(api, username, password = "admin12345") {
  for (let i = 0; ; i++) {
    const r = await fetch(`${api}/auth/login/`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password, no_cookie: true }) });
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.access) return body.access;
    if (r.status !== 429 || i >= 12) throw new Error(`login de ${username}: ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
    await sleep((Number(/(\d+) s/.exec(JSON.stringify(body))?.[1]) || 5) * 1000 + 500);
  }
}
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

export async function launch(profile, extraEnv = {}, exe = null) {
  const port = await freePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Nunca o Comunicador Fiscal de verdade deste PC (porta 8030): sem um de teste, um endereço onde ninguém escuta.
  env.STARCHEF_E2E_FISCAL_URL = "http://127.0.0.1:9";
  Object.assign(env, extraEnv);
  const child = spawn(exe ?? electron, [...(exe ? [] : [root]), `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "", exit = null;
  child.once("exit", (code, signal) => { exit = { code, signal, at: new Date().toISOString() }; });
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(250);
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page" && !t.url.startsWith("data:") && t.url !== "about:blank"); } catch { /* subindo */ }
  }
  if (!page) { child.kill(); throw new Error(`O app não abriu.\n${log}`); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const waiting = new Map();
  const errors = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") errors.push(d.params.args.map((a) => a.value ?? a.description).join(" ")); waiting.get(d.id)?.(d); waiting.delete(d.id); };
  const send = (method, params = {}) => new Promise((r, j) => { if (ws.readyState !== 1) return j(new Error(`app fechado: ${JSON.stringify(exit)}
${log.slice(-1500)}`)); const n = ++id; waiting.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => (${expression}))()`, returnByValue: true, awaitPromise: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
    return r.result.result.value;
  };
  let closing = false;
  ws.onclose = () => { for (const f of waiting.values()) f({ result: { exceptionDetails: { text: `conexão com o app perdida${closing ? "" : ` (processo: ${child.exitCode ?? child.signalCode ?? "vivo"})
${log.slice(-1500)}`}` } } }); waiting.clear(); };
  await send("Runtime.enable");
  const VK = { Enter: 13, Escape: 27, F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123, Tab: 9, Delete: 46 };
  const key = async (k, modifiers = 0, vk = VK[k] ?? k.charCodeAt(0)) => {
    // Enter leva o "\r", como no teclado real: sem ele formulários e botões não reagem
    const down = k === "Enter" ? { type: "keyDown", text: "\r" } : { type: "rawKeyDown" };
    for (const e of [down, { type: "keyUp" }]) await send("Input.dispatchKeyEvent", { ...e, key: k, code: k, windowsVirtualKeyCode: vk, modifiers });
    await sleep(120);
  };
  const type = async (text) => { for (const c of text) await send("Input.dispatchKeyEvent", { type: "char", text: c }); };
  /** Rajada de leitor: keydown reais, sem esperar resposta entre as teclas. */
  const burst = async (text, end = "Enter") => {
    const all = [...text].map((c) => send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c, windowsVirtualKeyCode: c.charCodeAt(0) }));
    all.push(send("Input.dispatchKeyEvent", { ...(end === "Enter" ? { type: "keyDown", text: "\r" } : { type: "rawKeyDown" }), key: end, code: end, windowsVirtualKeyCode: end === "Tab" ? 9 : 13 }));
    await Promise.all(all);
    await sleep(150);
  };
  /** Espera a condição (em vez de dormir um tempo fixo). */
  const until = async (expr, what, ms = 20_000) => {
    for (let i = 0; i < ms / 100; i++) { if (await js(expr)) return; await sleep(100); }
    throw new Error(`Tempo esgotado: ${what}. Rodapé: ${await js("document.querySelector('[role=status]')?.textContent")}\n${log}`);
  };
  const origin = await js("performance.timeOrigin");
  const app = {
    /** Por uma conexão NOVA: o processo e a tela são os mesmos de antes? */
    diagnose: async () => {
      try {
        const p = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page" && !t.url.startsWith("data:") && t.url !== "about:blank");
        const w = new WebSocket(p.webSocketDebuggerUrl);
        await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
        const value = await new Promise((r) => { w.onmessage = (m) => r(JSON.parse(m.data).result?.result?.value); w.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "performance.timeOrigin", returnByValue: true } })); });
        w.close();
        return { processo: exit ?? "vivo", telaRecarregou: value !== origin, log: log.split("\n").filter((l) => l.includes("[tela]")), fim: log.slice(-1500) };
      } catch (e) { return { processo: exit ?? "vivo", semResposta: String(e), log: log.slice(-800) }; }
    },
    /** Avalia por uma conexão nova (depois de a tela recarregar). */
    fresh: async (expression) => {
      const p = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page" && !t.url.startsWith("data:") && t.url !== "about:blank"), w = new WebSocket(p.webSocketDebuggerUrl);
      await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
      // espera promessa; a página que fecha (a janela fechada) responde undefined em vez de travar
      const value = await new Promise((r) => { w.onmessage = (m) => r(JSON.parse(m.data).result?.result?.value); w.onclose = () => r(undefined); w.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } })); });
      w.close();
      return value;
    },
    crash: () => { ws.send(JSON.stringify({ id: ++id, method: "Page.crash" })); },
    /** O processo principal do app (para mandar a ele o que o sistema mandaria, como o "x" da janela). */
    pid: child.pid,
    /** Porta da depuração remota (para ver as janelas abertas). */
    port,
    js, key, type, until, burst, errors: () => errors, size: (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }), shot: async (file) => writeFileSync(file, Buffer.from((await send("Page.captureScreenshot")).result.data, "base64")),
    scan: async (code) => { await type(code); await key("Enter"); await sleep(80); },
    total: () => js("document.querySelector('[aria-live=polite]').textContent.replace(/\\u00a0/g, ' ')"),
    footer: () => js("document.querySelector('[role=status]').textContent.replace(/\\u00a0/g, ' ')"),
    dialog: () => js("document.querySelector('[data-dialog] h2')?.textContent ?? null"),
    focus: () => js("document.activeElement?.getAttribute('aria-label') ?? null"),
    kill: async () => { closing = true; ws.close(); if (child.exitCode !== null || child.signalCode !== null) return; const done = new Promise((r) => child.once("exit", r)); child.kill("SIGKILL"); await done; await sleep(700); },
  };
  await until("!!document.querySelector('[data-login]') || (!!document.querySelector('[role=status]') && !document.querySelector('[role=status]').textContent.includes('Carregando'))", "app carregar", 45_000); // a primeira carga, com o PC ocupado, passou de 20 s
  return app;
}

export const SCAN = "Código de barras, código ou quantidade*código";
