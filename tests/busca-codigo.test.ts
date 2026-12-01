import assert from "node:assert/strict";
import { test } from "node:test";

import { searchProducts } from "../src/main/backend/catalog.ts";
import { open } from "../src/main/database/index.ts";

test("código digitado: o exato primeiro, depois os que começam com ele, depois o resto", () => {
  const h = open(":memory:");
  const ins = h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES (?,?,?,?,?,'UN',100,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')");
  for (const [id, code, ean, name] of [["a", "21", "", "Água"], ["b", "1", "", "Cola"], ["c", "12", "", "Batata"], ["d", "99", "7891000000017", "Suco"], ["e", "5", "", "Pão 1kg"]]) ins.run(id, code, ean, name, `${name.toLowerCase()} ${code} ${ean}`);
  assert.deepEqual(searchProducts(h, "1").map((p) => p.code), ["1", "12", "5", "21", "99"]);
  assert.deepEqual(searchProducts(h, "99").map((p) => p.code), ["99"]);
  assert.deepEqual(searchProducts(h, "2").map((p) => p.code)[0], "21");
});

test("editar produto: lê o cadastro no StarChef, salva lá e a cópia local fica com o que ele devolveu", async () => {
  const { loadProductEdit, updateProduct } = await import("../src/main/backend/catalog.ts");
  const h = open(":memory:");
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','10','789','Cenoura','cenoura 10 789','KG',449,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')").run();
  const sent: { m: string; path: string; body: unknown }[] = [];
  const back = (over: Record<string, unknown> = {}) => ({ id: "p", name: "Cenoura orgânica", restaurant: "R", restaurants: ["R"], internal_code: "11", ean: "7891000000017", current_price: "5.99", sale_price: "6.99", promotional_price: "5.99", is_active: true, available_for_counter: true, ...over });
  let reply = back();
  const api = { request: async (m: string, path: string, body: unknown) => { sent.push({ m, path, body }); return m === "GET" ? back({ name: "Cenoura", sale_price: "6.99", promotional_price: "4.49", internal_code: "10", ean: "789" }) : reply; } } as unknown as import("../src/main/backend/api.ts").ApiClient;

  assert.deepEqual(await loadProductEdit(api, "p"), { name: "Cenoura", priceCents: 699, promoCents: 449, code: "10", ean: "789", counter: true, active: true },
    "o preço de venda vem do cadastro, não o da venda (que já tem a promoção)");
  const edit = { name: "  Cenoura   orgânica ", priceCents: 699, promoCents: 599, code: " 11 ", ean: "7891000000017", counter: true, active: true };
  const p = await updateProduct(api, h, "R", "p", edit);
  assert.deepEqual(sent.at(-1), { m: "PATCH", path: "/menu/products/p/", body: { name: "Cenoura orgânica", sale_price: "6.99", promotional_price: "5.99", internal_code: "11", ean: "7891000000017", available_for_counter: true, is_active: true } });
  assert.deepEqual([p!.description, p!.unitCents, p!.code, p!.ean], ["Cenoura orgânica", 599, "11", "7891000000017"]);
  assert.deepEqual(searchProducts(h, "organica").map((x) => x.id), ["p"], "a busca acha pelo nome novo");

  await updateProduct(api, h, "R", "p", { ...edit, promoCents: null });
  assert.equal((sent.at(-1)!.body as { promotional_price: unknown }).promotional_price, null, "vazio tira a promoção");

  reply = back({ is_active: false });
  assert.equal(await updateProduct(api, h, "R", "p", { ...edit, active: false }), null, "desativado sai daqui");
  assert.deepEqual(searchProducts(h, "cenoura"), []);

  const before = sent.length;
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('q','1','','X','x','UN',100,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')").run();
  await assert.rejects(updateProduct(api, h, "R", "q", { ...edit, name: "x" }), /nome/);
  await assert.rejects(updateProduct(api, h, "R", "q", { ...edit, priceCents: -1 }), /Preço/);
  await assert.rejects(updateProduct(api, h, "R", "q", { ...edit, promoCents: 699 }), /menor que o preço/);
  await assert.rejects(updateProduct(api, h, "R", "q", { ...edit, ean: "12ab" }), /barras/);
  await assert.rejects(updateProduct(api, h, "R", "nao-existe", edit), /não encontrado/);
  assert.equal(sent.length, before, "nada inválido sai daqui");
});

test("produto fora do balcão: fica sincronizado, mas não aparece na lista nem entra na venda", async () => {
  const { getProduct, listProducts } = await import("../src/main/backend/catalog.ts");
  const h = open(":memory:");
  const ins = h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES (?,?,'',?,?,'UN',100,?,0,?,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')");
  ins.run("v", "1", "Cola", "cola 1", "Bebidas", 1);
  ins.run("x", "2", "Prato da mesa", "prato da mesa 2", "Mesa", 0);
  const page = listProducts(h, {});
  assert.deepEqual([page.items.map((p) => p.id), page.total, page.categories], [["v"], 1, ["Bebidas"]]);
  assert.deepEqual(searchProducts(h, "prato"), []);
  assert.equal(getProduct(h, "x", true), null, "o caixa não lança");
  assert.equal(getProduct(h, "x")?.id, "x", "a comanda da mesa ainda acha");
});
