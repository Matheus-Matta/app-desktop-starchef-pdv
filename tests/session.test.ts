import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { test } from "node:test";

import { ApiClient, ApiError, apiUrlProblem, OfflineError } from "../src/main/backend/api.ts";
import { decimalToCents, findProduct, searchProducts } from "../src/main/backend/catalog.ts";
import { EMPTY_VAULT, type Identity, OFFLINE_DAYS, SessionService, type VaultData } from "../src/main/backend/session.ts";
import { open } from "../src/main/database/index.ts";

const DAY = 86_400_000;
const ACC = "aaaaaaaa-0000-4000-8000-000000000001", R1 = "bbbbbbbb-0000-4000-8000-000000000001", R2 = "bbbbbbbb-0000-4000-8000-000000000002";
const prod = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `Produto ${id}`, internal_code: id, ean: "", current_price: "6.50", pricing_unit: "unit",
  is_active: true, restaurants: [R1], available_for_counter: true, requires_variation: false, category_name: "Geral", ...over });

/** Backend de mentira com os contratos da release/v3.0.0. */
function backend() {
  const b = { down: false, code: 0, expireAccess: false, refuseRefresh: false, inactive: false, userOff: false, admin: false, refreshes: 0, countLie: 0,
    products: [prod("1", { ean: "7891000100103" }), prod("301", { pricing_unit: "kg", current_price: "69.90" })] as Record<string, unknown>[],
    pdv: {} as Record<string, unknown>, /** Cadastro da loja (`/restaurants/<id>/`). */ store: {} as Record<string, unknown>, permissions: null as string[] | null, headers: [] as Record<string, string>[], password: "certa",
    /** Hash da senha do restaurante; "" = loja sem senha; null = sem permissão de ler. */ cashHash: "" as string | null };
  let access = "a1", refresh = "r1", n = 1;
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
  // formato real de erro da v3 (capturado do backend de teste)
  const refuse = (code: string, message: unknown) => json(401, { success: false, status_code: 401, error: { code, message } });
  const f = (async (url: string, init: RequestInit) => {
    if (b.down) throw new TypeError("fetch failed");
    if (b.code) return json(b.code, {});
    const u = new URL(url), path = u.pathname.replace("/api/v1", ""), body = init.body ? JSON.parse(String(init.body)) : {};
    const h = init.headers as Record<string, string>;
    b.headers.push(h);
    if (path === "/auth/login/") {
      if (b.inactive) return refuse("authentication_failed", { detail: "Perfil inativo.", code: "profile_inactive" });
      // desativado e senha errada são indistinguíveis na v3
      if (b.userOff || body.password !== b.password) return refuse("authentication_failed", { detail: "No active account found with the given credentials" });
      return json(200, { access, refresh, user: { id: body.username === "bia" ? "u2" : "u1", username: body.username, email: "ana@x.com", name: "Ana", account_id: ACC, account_name: "Conta",
        restaurant_id: b.admin ? null : R1, restaurant_name: b.admin ? null : "Loja 1", ...(b.permissions ? { permissions: b.permissions } : {}) } });
    }
    if (path === "/pdv/config/") return json(200, b.pdv);
    if (path === "/auth/refresh/") {
      b.refreshes++;
      if (b.refuseRefresh || body.refresh !== refresh) return refuse("token_not_valid", { detail: "O token é inválido ou expirou.", code: "token_not_valid" });
      n++;
      access = `a${n}`;
      refresh = `r${n}`;
      b.expireAccess = false;
      return json(200, { access, refresh });
    }
    if (b.expireAccess || h.Authorization !== `Bearer ${access}`) return refuse("token_not_valid", { detail: "expirado", code: "token_not_valid" });
    if (path === `/restaurants/${R1}/cash-auth/`) return b.cashHash === null ? json(403, {}) : json(200, b.cashHash ? { algorithm: "pbkdf2_sha256", has_password: true, password_hash: b.cashHash } : { algorithm: null, has_password: false, password_hash: null });
    if (path === `/restaurants/${R1}/`) return json(200, b.store);
    if (["/cash-stations/", "/payments/methods/", "/printers/", "/scales/"].includes(path)) return json(200, { count: 0, next: null, results: [] });
    if (path === "/restaurants/") return json(200, { count: 2, next: null, results: [{ id: R1, trade_name: "Loja 1" }, { id: R2, trade_name: "Loja 2" }] });
    if (path === "/menu/products/") {
      const page = Number(u.searchParams.get("page")), size = 2, all = b.products;
      return json(200, { count: all.length + b.countLie, next: page * size < all.length ? "x" : null, results: all.slice((page - 1) * size, page * size) });
    }
    return json(404, {});
  }) as unknown as typeof fetch;
  return { b, f };
}

function rig() {
  const { b, f } = backend();
  const clock = { now: 1_000_000_000_000 };
  const disk: { v: VaultData } = { v: EMPTY_VAULT };
  const opened: string[] = [];
  const stores = new Map<string, ReturnType<typeof open>>();
  const make = () => new SessionService({ apiUrl: () => "https://api.teste/api/v1", installationId: "inst-1", fetch: f, now: () => clock.now, onChange: () => {}, syncEveryMs: 1e9,
    vault: { load: async () => structuredClone(disk.v), save: async (v) => { disk.v = structuredClone(v); } },
    openStore: (id: Identity) => { opened.push(id.restaurantId); const h = open(":memory:"); stores.set(id.restaurantId, h); return h; } });
  return { b, clock, disk, opened, make };
}
const ok = async (s: SessionService, user = "ana", pass = "certa") => {
  const r = await s.login(user, pass);
  assert.equal(r.status, "ok");
  return s;
};

test("endereço do servidor: https, ou http só na rede local", () => {
  for (const good of ["https://api.starchef.com.br/api/v1", "http://127.0.0.1:8000/api/v1", "http://192.168.0.10/api/v1", "http://172.16.1.1"]) assert.equal(apiUrlProblem(good), null, good);
  for (const bad of ["http://api.starchef.com.br", "http://172.32.0.1", "http://192.168.0.10.evil.com", "ftp://x", "lixo", "https://u:p@x.com", "file:///c:/x"]) assert.ok(apiUrlProblem(bad), bad);
});

test("decimal do DRF → centavos exatos", () => {
  assert.deepEqual(["69.90", "0.1", "7", "1.005", "1.004", "-1", "x", null].map(decimalToCents), [6990, 10, 700, 101, 100, null, null, null]);
});

test("login online abre o banco da loja, baixa o catálogo e manda X-Terminal-Id", async () => {
  const r = rig(), s = await ok(r.make());
  assert.deepEqual([s.info()!.mode, s.info()!.catalog.products, s.info()!.restaurantName, s.operatorId], ["online", 2, "Loja 1", "u1"]);
  assert.ok(r.b.headers.every((h) => h["X-Terminal-Id"] === "inst-1"));
  assert.ok(!JSON.stringify(r.disk.v).includes("certa"), "a senha não é guardada");
});

test("sem sessão não há banco", () => assert.throws(() => rig().make().handle(), /Entre no sistema/));

test("busca: ean exato, depois código interno; nunca por pedaço do nome", async () => {
  const r = rig();
  r.b.products.push(prod("500", { name: "Suco 7891000100103" }), prod("x", { internal_code: "", ean: "301" }));
  const s = await ok(r.make()), h = s.handle();
  assert.equal(findProduct(h, "7891000100103")!.id, "1");
  assert.equal(findProduct(h, " 301 ")!.id, "x", "ean vence código interno");
  assert.equal(findProduct(h, "Suco"), null);
  assert.equal(findProduct(h, "0301"), null, "zero à esquerda é outro código");
  assert.deepEqual(searchProducts(h, "SUCO 789").map((p) => p.id), ["500"]);
  assert.equal(searchProducts(h, "100%").length, 0, "curinga do LIKE não vaza");
});

test("catálogo: só o vendável nesta loja e no balcão; código repetido é recusado", async () => {
  const r = rig();
  r.b.products.push(prod("outra", { restaurants: [R2] }), prod("mesa", { available_for_counter: false }), prod("ruim", { current_price: null }), prod("a", { internal_code: "77" }), prod("b", { internal_code: "77" }));
  const s = await ok(r.make()), h = s.handle();
  assert.deepEqual([findProduct(h, "outra"), findProduct(h, "mesa"), findProduct(h, "ruim")], [null, null, null]);
  assert.throws(() => findProduct(h, "77"), /mais de um produto/);
});

test("catálogo: variações (inclusive negativas) e adicionais ativos", async () => {
  const r = rig();
  r.b.products.push(prod("pz", { requires_variation: true, allows_notes: true, variations: [{ id: "g", name: "Grande", price_delta: "15.00", is_active: true }, { id: "b", name: "Broto", price_delta: "-20.50", is_active: true }, { id: "z", name: "Velha", price_delta: "1", is_active: false }], addons: [{ id: "x", name: "Borda", price: "8.00", is_active: true }] }),
    prod("s", { allows_addons: false, addons: [{ id: "x", name: "Borda", price: "8.00", is_active: true }] }));
  const s = await ok(r.make()), p = findProduct(s.handle(), "pz")!;
  assert.deepEqual([p.variations.map((v) => [v.id, v.deltaCents]), p.addons.map((a) => a.priceCents), p.allowsNotes], [[["g", 1500], ["b", -2050]], [800], true]);
  assert.deepEqual(findProduct(s.handle(), "s")!.addons, []);
});

test("catálogo incompleto não substitui o anterior; preço novo e exclusão entram", async () => {
  const r = rig(), s = await ok(r.make());
  r.b.countLie = 1;
  r.b.products[0]!.current_price = "9.99";
  await assert.rejects(s.refreshCatalog(), /mudou durante/);
  assert.equal(findProduct(s.handle(), "1")!.unitCents, 650);
  r.b.countLie = 0;
  r.b.products.pop();
  await s.refreshCatalog();
  assert.deepEqual([findProduct(s.handle(), "1")!.unitCents, findProduct(s.handle(), "301")], [999, null]);
});

test("servidor da loja: só sugestão, e só para a loja desta sessão", async () => {
  const r = rig(), seen: string[] = [];
  const make = () => new SessionService({ ...(r.make() as unknown as { d: ConstructorParameters<typeof SessionService>[0] }).d, onLocalServer: (u) => seen.push(u) });
  r.b.pdv = { restaurant: R2, ip_server_local: "http://192.168.0.9/api/v1" };
  await make().login("ana", "certa");
  assert.deepEqual(seen, []);
  r.b.pdv = { restaurant: R1, ip_server_local: "http://192.168.0.9/api/v1" };
  await make().login("ana", "certa");
  assert.deepEqual(seen, ["http://192.168.0.9/api/v1"]);
});

test("cancelar sem senha: vem da loja no StarChef; StarChef antigo (sem o campo) continua pedindo", async () => {
  const r = rig();
  r.b.pdv = { restaurant: R1, cancel_without_password: true };
  const s = r.make();
  assert.equal((await ok(s)).cancelFree, true);
  r.b.pdv = { restaurant: R1 };
  await s.refreshCatalog();
  assert.equal(s.info()!.cancelFree, false);
});

test("layout do PDV: vem do cadastro da loja; restaurante é o padrão; sem rede vale o guardado", async () => {
  const r = rig();
  const s = r.make();
  assert.equal((await ok(s)).info()!.layout, "restaurant", "StarChef sem o campo: restaurante");
  r.b.store = { pdv_layout: "market" };
  await s.refreshCatalog();
  assert.equal(s.info()!.layout, "market");
  r.b.down = true;
  await s.refreshCatalog().catch(() => undefined);
  assert.equal(s.info()!.layout, "market", "sem rede: o último que veio");
  r.b.down = false;
  r.b.store = { pdv_layout: "restaurant" };
  await s.refreshCatalog();
  assert.equal(s.info()!.layout, "restaurant");
});

test("trocou de servidor: o token do anterior nunca é enviado ao novo", async () => {
  const r = rig();
  await ok(r.make());
  r.b.down = true;
  const d = (r.make() as unknown as { d: ConstructorParameters<typeof SessionService>[0] }).d;
  const other = new SessionService({ ...d, apiUrl: () => "https://outro.teste/api/v1" });
  await other.restore();
  assert.equal((other as unknown as { api: ApiClient }).api.tokens, null);
  await other.login("ana", "certa");
  assert.equal((other as unknown as { api: ApiClient }).api.tokens, null);
});

test("permissões do StarChef: valem online e offline; login antigo sem lista não é travado", async () => {
  const r = rig();
  assert.equal((await ok(r.make())).can("cash.open"), true);
  r.b.permissions = ["cash.open"];
  const s = await ok(r.make());
  assert.deepEqual([s.can("cash.open"), s.can("cash.withdrawal"), s.can("cash.withdrawal", "cash.open")], [true, false, true]);
  assert.throws(() => s.need("fazer sangria", "cash.withdrawal"), /sangria/);
  r.b.down = true;
  const off = r.make();
  await off.restore();
  await off.login("ana", "certa");
  assert.equal(off.can("cash.withdrawal"), false);
  r.b.down = false;
  r.b.permissions = ["*"];
  assert.equal((await ok(r.make())).can("qualquer"), true);
});

test("token vencido renova uma vez só e grava o refresh rotacionado", async () => {
  const r = rig(), s = await ok(r.make());
  r.b.expireAccess = true;
  await Promise.all([s.refreshCatalog(), s.refreshCatalog()]);
  assert.equal(r.b.refreshes, 1);
  assert.equal(r.disk.v.tokens!.refresh, "r2");
});

test("refresh simultâneo de várias requisições rotaciona uma vez", async () => {
  const { b, f } = backend();
  const api = new ApiClient({ baseUrl: () => "https://x/api/v1", installationId: "i", onTokens: () => {}, fetch: f });
  api.tokens = (await api.login("ana", "certa")).tokens;
  b.expireAccess = true;
  await Promise.all([1, 2, 3].map(() => api.request("GET", "/restaurants/")));
  assert.equal(b.refreshes, 1);
});

test("offline: 1º acesso não entra; depois entra com a senha certa; errada não entra e bloqueia após 5", async () => {
  const r = rig();
  r.b.down = true;
  await assert.rejects(r.make().login("ana", "certa"), /primeiro acesso/);
  r.b.down = false;
  await (await ok(r.make())).logout();
  r.b.down = true;
  const s = r.make();
  await s.restore();
  for (let i = 0; i < 5; i++) await assert.rejects(s.login("ana", "errada"), /incorretos/);
  await assert.rejects(s.login("ana", "certa"), /Aguarde/);
  r.clock.now += 61_000;
  await ok(s, "ANA@x.com");
  assert.equal(s.info()!.mode, "offline");
});

test("5xx e portal de Wi-Fi valem como offline; recusa do servidor, não", async () => {
  const r = rig();
  await (await ok(r.make())).logout();
  const s = r.make();
  await s.restore();
  r.b.code = 503;
  await ok(s);
  await s.logout();
  r.b.code = 429;
  await assert.rejects(s.login("ana", "certa"));
  r.b.code = 0;
  r.b.password = "trocada";
  await assert.rejects(s.login("ana", "certa"), /incorretos/, "senha trocada no servidor: a antiga não entra");
  const api = new ApiClient({ baseUrl: () => "https://x", installationId: "i", onTokens: () => {}, fetch: (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch });
  await assert.rejects(api.login("a", "b"), OfflineError);
});

test("offline vence em 7 dias e relógio atrasado não estende", async () => {
  const r = rig();
  await (await ok(r.make())).logout();
  r.b.down = true;
  const s = r.make();
  await s.restore();
  r.clock.now += OFFLINE_DAYS * DAY + 1;
  await assert.rejects(s.login("ana", "certa"), /7 dias/);
  r.clock.now -= (OFFLINE_DAYS + 2) * DAY;
  await assert.rejects(s.login("ana", "certa"), /7 dias/);
});

test("usuário desativado no servidor perde também o acesso offline", async () => {
  const r = rig();
  await (await ok(r.make())).logout();
  const s = r.make();
  await s.restore();
  r.b.inactive = true;
  await assert.rejects(s.login("ana", "certa"), /inativo/i);
  r.b.down = true;
  await assert.rejects(s.login("ana", "certa"), /primeiro acesso/);
});

test("usuário desativado (resposta igual a senha errada) perde o offline; senha errada não corta ninguém", async () => {
  const r = rig();
  await (await ok(r.make())).logout();
  const s = r.make();
  await s.restore();
  await assert.rejects(s.login("ana", "chute"), /incorretos/);
  r.b.down = true;
  await ok(s);
  await s.logout();
  r.b.down = false;
  r.b.userOff = true;
  await assert.rejects(s.login("ana", "certa"), /incorretos/);
  r.b.down = true;
  await assert.rejects(s.login("ana", "certa"), /primeiro acesso/);
});

test("sessão revogada: a venda aberta continua, mas o acesso offline acaba", async () => {
  const r = rig(), s = await ok(r.make());
  r.b.expireAccess = r.b.refuseRefresh = true;
  await assert.rejects(s.refreshCatalog());
  assert.equal(s.info()!.mode, "expired");
  assert.ok(s.handle());
  await s.logout();
  r.b.down = true;
  await assert.rejects(s.login("ana", "certa"), /primeiro acesso/);
});

test("operador offline não usa o token de outro", async () => {
  const r = rig();
  await (await ok(r.make(), "bia")).logout();
  const s = r.make();
  await s.restore(); // como no app: o cofre é sempre lido ao abrir
  await ok(s);
  r.b.down = true;
  assert.ok(r.disk.v.tokens, "o cofre guarda o token da ana");
  await ok(s, "bia"); // bia entra offline no mesmo terminal
  assert.deepEqual([s.operatorId, r.disk.v.tokens], ["u2", null]);
  r.b.down = false;
  await assert.rejects(s.refreshCatalog(), /Entre novamente/);
  assert.equal(s.info()!.mode, "expired");
});

test("reabrir o app retoma a sessão sem rede e volta a ficar online", async () => {
  const r = rig();
  await ok(r.make());
  r.b.down = true;
  const s = r.make();
  assert.equal((await s.restore())!.mode, "offline");
  await s.refreshCatalog().catch(() => undefined);
  r.b.down = false;
  await s.refreshCatalog();
  assert.equal(s.info()!.mode, "online");
});

test("administrador escolhe a loja; loja fora da lista é recusada; cada loja tem seu banco", async () => {
  const r = rig();
  r.b.admin = true;
  const s = r.make();
  assert.equal((await s.login("ana", "certa")).status, "choose");
  assert.equal(s.info(), null);
  await assert.rejects(s.choose("cccccccc-0000-4000-8000-000000000009"), /não autorizada/);
  await s.choose(R2);
  const first = s.handle();
  await s.login("ana", "certa");
  await s.choose(R1);
  assert.deepEqual(r.opened, [R2, R1]);
  assert.notEqual(s.handle(), first);
  assert.equal(first.raw.open, false, "o banco da loja anterior foi fechado");
});

test("ApiError preserva o motivo do servidor", async () => {
  const { b, f } = backend();
  b.inactive = true;
  const api = new ApiClient({ baseUrl: () => "https://x/api/v1", installationId: "i", onTokens: () => {}, fetch: f });
  await assert.rejects(api.login("a", "b"), (e) => e instanceof ApiError && e.code === "profile_inactive");
});

test("senha do restaurante: baixa o hash no cofre, confere sem rede e trava após 5 erros; sem permissão fica o guardado", async () => {
  const r = rig();
  r.b.cashHash = `pbkdf2_sha256$1000$sal$${pbkdf2Sync("1234", "sal", 1000, 32, "sha256").toString("base64")}`;
  const s = r.make();
  await ok(s);
  assert.equal(r.disk.v.cashAuth?.[R1], r.b.cashHash, "só o hash vai ao cofre");
  assert.equal(JSON.stringify(r.disk.v).includes("1234"), false);
  r.b.down = true;
  const grant = await s.approve("1234", "discount");
  assert.equal(s.grants.take(grant, "discount"), "1234");
  for (let i = 0; i < 5; i++) await assert.rejects(s.approve("errada", "discount"), /incorreta/);
  await assert.rejects(s.approve("1234", "discount"), /Muitas tentativas/);
  r.clock.now += 61_000;
  await s.approve("1234", "cancel-item");
  r.b.down = false;
  r.b.cashHash = null; // perdeu a permissão de ler: continua valendo a guardada
  await s.refreshCashAuth();
  assert.ok(r.disk.v.cashAuth?.[R1]);
  r.b.cashHash = ""; // a loja tirou a senha
  await s.refreshCashAuth();
  assert.equal(r.disk.v.cashAuth?.[R1], undefined);
  await assert.rejects(s.approve("1234", "discount"), /não tem senha do restaurante/);
});

test("aviso do banco (beforeOpen): chamado antes de abrir a loja e encerrado depois; mesma loja já aberta, nem chamado", async () => {
  const r = rig(), log: string[] = [];
  const d = (r.make() as unknown as { d: ConstructorParameters<typeof SessionService>[0] }).d;
  const s = new SessionService({ ...d, openStore: (id) => { log.push("abre"); return d.openStore(id); }, beforeOpen: async (id) => { log.push(`aviso ${id.restaurantId}`); return () => log.push("fecha aviso"); } });
  await ok(s);
  assert.deepEqual(log, [`aviso ${R1}`, "abre", "fecha aviso"]);
  await ok(s); // mesmo operador de novo (sessão vencida): o banco já está aberto
  assert.deepEqual(log, [`aviso ${R1}`, "abre", "fecha aviso"]);
  // reinício com a sessão guardada: o aviso vem antes da abertura
  log.length = 0;
  const again = new SessionService({ ...d, openStore: (id) => { log.push("abre"); return d.openStore(id); }, beforeOpen: async () => () => log.push("fecha aviso") });
  assert.ok(await again.restore());
  assert.deepEqual(log, ["abre", "fecha aviso"]);
  // o aviso falhou (sem tela): a loja abre do mesmo jeito
  const broken = new SessionService({ ...d, beforeOpen: async () => { throw new Error("sem tela"); } });
  assert.ok(await broken.restore());
});
