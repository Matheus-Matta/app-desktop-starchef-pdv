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
