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

test("editar produto: nome e preço vão ao StarChef; a cópia local fica com o que ele devolveu (promoção continua valendo)", async () => {
  const { updateProduct } = await import("../src/main/backend/catalog.ts");
  const h = open(":memory:");
  h.raw.prepare("INSERT INTO products (id,code,ean,name,search,unit,unit_cents,category,requires_variation,counter,synced_at,options,sector_id,sector_name) VALUES ('p','10','789','Cenoura','cenoura 10 789','KG',500,'',0,1,'t','{\"variations\":[],\"addons\":[],\"notes\":true}',NULL,'')").run();
  const sent: { m: string; path: string; body: unknown }[] = [];
  const api = { request: async (m: string, path: string, body: unknown) => { sent.push({ m, path, body }); return { name: "Cenoura orgânica", current_price: "6.49" }; } } as unknown as import("../src/main/backend/api.ts").ApiClient;
  const p = await updateProduct(api, h, "p", { name: "  Cenoura   orgânica ", priceCents: 699 });
  assert.deepEqual(sent, [{ m: "PATCH", path: "/menu/products/p/", body: { name: "Cenoura orgânica", sale_price: "6.99" } }]);
  assert.deepEqual([p.description, p.unitCents], ["Cenoura orgânica", 649], "com promoção, o preço da venda é o que o StarChef diz");
  assert.deepEqual(searchProducts(h, "organica").map((x) => x.id), ["p"], "a busca acha pelo nome novo");
  await assert.rejects(updateProduct(api, h, "p", { name: "x", priceCents: 100 }), /nome/);
  await assert.rejects(updateProduct(api, h, "p", { name: "Cenoura", priceCents: -1 }), /Preço/);
  await assert.rejects(updateProduct(api, h, "nao-existe", { name: "Cenoura", priceCents: 100 }), /não encontrado/);
  assert.equal(sent.length, 1, "nada inválido sai daqui");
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
