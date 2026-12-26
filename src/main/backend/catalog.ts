/**
 * Catálogo local: cópia de GET /menu/products/?restaurant=&is_active=true.
 * Busca igual à do PDV Flutter v3 (`code_lookup_service.dart`): `ean` exato e, na falta, `internal_code` exato.
 * É sempre a lista inteira: o preço muda sozinho com tabela de desconto, sem mexer em `updated_at`.
 */
import type { CatalogState, Product, ProductEdit, ProductPage } from "../../shared/ipc.ts";
import type { Handle } from "../database/index.ts";
import { DomainError, nowIso } from "../services/common.ts";
import type { ApiClient } from "./api.ts";

/** Decimal do DRF ("69.90") → centavos, sem ponto flutuante. null se inválido. */
export function decimalToCents(value: unknown): number | null {
  const m = /^(\d{1,10})(?:\.(\d+))?$/.exec(typeof value === "number" ? String(value) : typeof value === "string" ? value : "");
  if (!m) return null;
  const frac = `${m[2] ?? ""}000`;
  return Number(m[1]) * 100 + Number(frac.slice(0, 2)) + (frac[2]! >= "5" ? 1 : 0);
}

type Row = { id: string; code: string; ean: string; name: string; unit: "UN" | "KG"; cents: number; category: string; variation: number; counter: number; profile: string | null; options: string; sector: string | null; sectorName: string };

const list = (v: unknown) => (Array.isArray(v) ? v : []) as Record<string, unknown>[];
/** "-2.50" → -250 (variação pode baratear). */
function signedCents(v: unknown): number | null {
  const t = String(v ?? "").trim(), c = decimalToCents(t.replace(/^-/, ""));
  return c === null ? null : t.startsWith("-") ? -c : c;
}
function optionsOf(p: Record<string, unknown>) {
  const pick = (rows: Record<string, unknown>[], price: string) => rows.filter((x) => x.is_active !== false && typeof x.id === "string" && signedCents(x[price]) !== null)
    .map((x) => ({ id: x.id as string, name: String(x.name ?? "").slice(0, 60), cents: signedCents(x[price])! }));
  return { variations: pick(list(p.variations), "price_delta"), addons: p.allows_addons === false ? [] : pick(list(p.addons), "price"), notes: p.allows_notes === true };
}

function toRow(raw: unknown, restaurantId: string): Row | null {
  const p = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const cents = decimalToCents(p.current_price);
  if (typeof p.id !== "string" || typeof p.name !== "string" || !p.name.trim() || cents === null || p.is_active === false) return null;
  // Só o que é DESTA loja (a do usuário logado, a mesma do caixa): servidor que ignore o filtro `restaurant` não traz
  // o cardápio de outra loja da conta. Sem a lista de lojas, vale a loja dona do cadastro.
  const stores = Array.isArray(p.restaurants) ? p.restaurants.map(String) : [];
  if (stores.length > 0 ? !stores.includes(restaurantId) : String(p.restaurant ?? "") !== restaurantId) return null;
  return { id: p.id, code: String(p.internal_code ?? "").trim(), ean: String(p.ean ?? "").trim(), name: p.name.trim().slice(0, 180),
    unit: p.pricing_unit === "kg" ? "KG" : "UN", cents, category: typeof p.category_name === "string" ? p.category_name : "",
    variation: p.requires_variation === true ? 1 : 0, counter: p.available_for_counter === false ? 0 : 1, profile: typeof p.fiscal_profile === "string" ? p.fiscal_profile : null, options: JSON.stringify(optionsOf(p)),
    sector: typeof p.sector === "string" ? p.sector : null, sectorName: typeof p.sector_name === "string" ? p.sector_name.slice(0, 60) : "" };
}

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

async function download(api: ApiClient, restaurantId: string, left = 2): Promise<unknown[]> {
  const all = new Map<string, unknown>();
  let expected = 0;
  for (let page = 1; page <= 500; page++) {
    const q = new URLSearchParams({ restaurant: restaurantId, is_active: "true", page_size: "100", ordering: "created_at,name", page: String(page) });
    const d = (await api.request("GET", `/menu/products/?${q}`)) as Record<string, unknown>;
    if (!Array.isArray(d.results) || typeof d.count !== "number") throw new DomainError("Resposta inesperada do catálogo.");
    expected = d.count;
    for (const p of d.results as Record<string, unknown>[]) all.set(String(p?.id), p);
    if (!d.next) break;
  }
  // Paginação por posição: se o cadastro mudou no meio, uma linha pode ter escapado. Não aplica lista incompleta.
  if (all.size !== expected) {
    if (left > 0) return download(api, restaurantId, left - 1);
    throw new DomainError("O catálogo mudou durante a leitura. Sincronize de novo em instantes (Ctrl + R).");
  }
  return [...all.values()];
}

/** Troca o catálogo inteiro numa transação: ou entra tudo, ou fica o anterior. */
export async function syncCatalog(api: ApiClient, h: Handle, restaurantId: string): Promise<CatalogState> {
  const raw = await download(api, restaurantId);
  const rows = raw.map((p) => toRow(p, restaurantId)).filter((r) => r !== null);
  const at = nowIso();
  h.raw.transaction(() => {
    h.raw.prepare("DELETE FROM products").run();
    const ins = h.raw.prepare("INSERT INTO products (id, code, ean, name, search, unit, unit_cents, category, requires_variation, counter, fiscal_profile_id, options, sector_id, sector_name, synced_at) VALUES (@id,@code,@ean,@name,@search,@unit,@cents,@category,@variation,@counter,@profile,@options,@sector,@sectorName,@at)");
    for (const r of rows) ins.run({ ...r, search: fold(`${r.name} ${r.code} ${r.ean}`), at });
    h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('catalog.synced_at',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(at, at);
  })();
  return catalogState(h);
}

export function catalogState(h: Handle): CatalogState {
  const at = h.raw.prepare("SELECT value FROM settings WHERE key='catalog.synced_at'").get() as { value: string } | undefined;
  return { products: (h.raw.prepare("SELECT count(*) n FROM products").get() as { n: number }).n, at: at?.value ?? null };
}

type DbRow = { id: string; code: string; ean: string; name: string; unit: "UN" | "KG"; unit_cents: number; category: string; requires_variation: number; options: string; sector_name?: string | null };
type StoredOptions = { variations: { id: string; name: string; cents: number }[]; addons: { id: string; name: string; cents: number }[]; notes: boolean };
const extras = (r: DbRow) => {
  const o = JSON.parse(r.options) as StoredOptions;
  return { variations: o.variations.map((v) => ({ id: v.id, name: v.name, deltaCents: v.cents })), addons: o.addons.map((a) => ({ id: a.id, name: a.name, priceCents: a.cents })), allowsNotes: o.notes };
};
const toProduct = (r: DbRow): Product => ({ ...extras(r), id: r.id, code: r.code || r.ean, ean: r.ean, description: r.name, unit: r.unit, unitCents: r.unit_cents,
  category: r.category, requiresVariation: r.requires_variation === 1, ...(r.sector_name ? { sector: r.sector_name } : {}) });

/** Produto vendável no balcão com este código. Código repetido é recusado: o caixa não escolhe em silêncio. */
export function findProduct(h: Handle, code: string): Product | null {
  const text = String(code).trim().slice(0, 64);
  if (!text) return null;
  for (const field of ["ean", "code"] as const) {
    // `<> ''` repetido: os índices de EAN e de código são só dos preenchidos, e com o valor num parâmetro o SQLite não
    // sabe que ele não é vazio — sem isso, cada leitura do leitor percorria o cadastro inteiro.
    const rows = h.raw.prepare(`SELECT * FROM products WHERE ${field} = ? AND ${field} <> '' AND counter = 1 LIMIT 2`).all(text) as DbRow[];
    if (rows.length > 1) throw new DomainError(`Código ${text} está em mais de um produto. Corrija o cadastro.`);
    if (rows[0]) return toProduct(rows[0]);
  }
  return null;
}

/** `counterOnly`: o caixa só lança o que é vendido no balcão; a comanda (mesa) ainda acha os outros. */
export function getProduct(h: Handle, id: string, counterOnly = false): Product | null {
  const r = h.raw.prepare(`SELECT * FROM products WHERE id = ?${counterOnly ? " AND counter = 1" : ""}`).get(String(id)) as DbRow | undefined;
  return r ? toProduct(r) : null;
}

function matching(text: unknown): { where: string; args: string[] } {
  const words = fold(String(text ?? "").slice(0, 80)).split(/\s+/).filter(Boolean).slice(0, 6);
  return { where: words.map(() => "search LIKE ? ESCAPE '\\'").join(" AND ") || "1", args: words.map((w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`) };
}

/** Código digitado ("1", "99"): o código exato vem primeiro, depois os que começam com ele, depois o resto pelo nome. */
export function searchProducts(h: Handle, text: string): Product[] {
  const { where, args } = matching(text);
  const term = String(text ?? "").trim().slice(0, 64), prefix = `${term.replace(/[\\%_]/g, "\\$&")}%`;
  return (h.raw.prepare(`SELECT * FROM products WHERE ${where} AND counter = 1
    ORDER BY CASE WHEN code = ? OR ean = ? THEN 0 WHEN code LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END, length(code), code, name LIMIT 50`)
    .all(...args, term, term, prefix) as DbRow[]).map(toProduct);
}

/** Lista de produtos por página, só os vendáveis no balcão (os outros ficam sincronizados, mas não aparecem), com as categorias. */
export function listProducts(h: Handle, q: { text?: unknown; category?: unknown; offset?: unknown; limit?: unknown }): ProductPage {
  const m = matching(q.text), args: string[] = [...m.args];
  let where = `${m.where} AND counter = 1`;
  if (typeof q.category === "string") { where += " AND category = ?"; args.push(q.category); }
  const offset = Number.isSafeInteger(q.offset) && (q.offset as number) > 0 ? (q.offset as number) : 0;
  const limit = Number.isSafeInteger(q.limit) ? Math.min(200, Math.max(1, q.limit as number)) : 60;
  return {
    items: (h.raw.prepare(`SELECT * FROM products WHERE ${where} ORDER BY search, id LIMIT ? OFFSET ?`).all(...args, limit, offset) as (DbRow & { counter: number })[]).map((r) => ({ ...toProduct(r), counter: r.counter === 1 })),
    total: (h.raw.prepare(`SELECT count(*) n FROM products WHERE ${where}`).get(...args) as { n: number }).n,
    categories: (h.raw.prepare("SELECT DISTINCT category c FROM products WHERE category <> '' AND counter = 1 ORDER BY category").all() as { c: string }[]).map((r) => r.c),
  };
}


/** Lê o cadastro de agora no StarChef (não a cópia local: nela o preço já vem com a promoção aplicada). Sem rede: erro. */
export async function loadProductEdit(api: ApiClient, id: string): Promise<ProductEdit> {
  const d = (await api.request("GET", `/menu/products/${encodeURIComponent(String(id))}/`)) as Record<string, unknown>;
  const price = decimalToCents(d.sale_price);
  if (typeof d.name !== "string" || price === null) throw new DomainError("Resposta inesperada do StarChef.");
  return { name: d.name, priceCents: price, promoCents: d.promotional_price == null ? null : decimalToCents(d.promotional_price),
    code: String(d.internal_code ?? ""), ean: String(d.ean ?? ""), counter: d.available_for_counter !== false, active: d.is_active !== false };
}

/**
 * Edição simples no PDV, para quem tem "Gerenciar cardápio" (`menu.manage`): nome, preço, preço promocional, códigos,
 * balcão e ativo. Vai direto ao StarChef (PATCH /menu/products/{id}/) e só depois troca a cópia local, com o que ele
 * devolveu (o preço que vale é o que ele calcula). Desativado ou fora do balcão some da lista daqui.
 */
export async function updateProduct(api: ApiClient, h: Handle, restaurantId: string, id: string, input: Partial<Record<keyof ProductEdit, unknown>>): Promise<Product | null> {
  const name = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
  const money = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 99_999_999;
  if (name.length < 2 || name.length > 180) throw new DomainError("Informe o nome do produto (2 a 180 letras).");
  if (!money(input.priceCents)) throw new DomainError("Preço inválido.");
  const price = input.priceCents as number, promo = input.promoCents ?? null;
  if (promo !== null && (!money(promo) || (promo as number) <= 0)) throw new DomainError("Preço promocional inválido.");
  if (promo !== null && (promo as number) >= price) throw new DomainError("O preço promocional precisa ser menor que o preço de venda.");
  const code = typeof input.code === "string" ? input.code.trim().slice(0, 64) : "", ean = typeof input.ean === "string" ? input.ean.replace(/\s+/g, "") : "";
  // A regra fina (dígito verificador, repetido) é do StarChef: a recusa dele volta como mensagem no diálogo.
  if (ean && !/^\d{1,32}$/.test(ean)) throw new DomainError("Código de barras: só números (até 32).");
  if (!h.raw.prepare("SELECT 1 FROM products WHERE id=?").get(String(id))) throw new DomainError("Produto não encontrado neste terminal.");
  const reais = (c: number) => (c / 100).toFixed(2);
  const d = await api.request("PATCH", `/menu/products/${encodeURIComponent(String(id))}/`, { name, sale_price: reais(price), promotional_price: promo === null ? null : reais(promo as number),
    internal_code: code, ean, available_for_counter: input.counter !== false, is_active: input.active !== false }, undefined);
  const row = toRow(d, restaurantId), at = nowIso();
  h.raw.transaction(() => {
    h.raw.prepare("DELETE FROM products WHERE id=?").run(String(id));
    if (row) h.raw.prepare("INSERT INTO products (id, code, ean, name, search, unit, unit_cents, category, requires_variation, counter, fiscal_profile_id, options, sector_id, sector_name, synced_at) VALUES (@id,@code,@ean,@name,@search,@unit,@cents,@category,@variation,@counter,@profile,@options,@sector,@sectorName,@at)")
      .run({ ...row, search: fold(`${row.name} ${row.code} ${row.ean}`), at });
  })();
  return row ? getProduct(h, row.id) : null;
}
