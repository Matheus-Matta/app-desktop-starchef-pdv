/**
 * Assinatura da venda: cada instalação tem uma chave Ed25519 (a privada fica cifrada pelo Windows, junto dos outros
 * segredos deste PC) e assina a venda que concluiu. O StarChef grava a chave pública na primeira venda assinada e,
 * com a assinatura conferida, aceita a venda como o caixa a fechou: desconto liberado aqui, cupom que lá já não vale,
 * total que mudou no caminho (ficam registrados na auditoria do pedido). Ver `venda_assinada.py` no StarChef.
 *
 * O texto assinado é o JSON canônico (chaves em ordem, sem espaços) dos campos de `SIGNED`: o mesmo que o servidor
 * remonta com `json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";

export const SIGNED = ["id", "restaurant", "order_type", "customer", "table", "guests", "commands", "command_items",
  "items", "close", "expected_total", "payments", "precos_do_terminal"] as const;

const KEY = "terminal.signing";

export type Signature = { chave: string; valor: string };
type Store = { get(id: string): Promise<string | null>; set(id: string, secret: string): Promise<void> };

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x === undefined ? null : x)).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export const signedPart = (body: Record<string, unknown>) =>
  Object.fromEntries(SIGNED.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));

/** Chave pública crua (32 bytes) em base64, como o StarChef guarda. */
const rawPublic = (pem: string) => (createPublicKey(createPrivateKey(pem)).export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");

/** Quem assina as vendas deste PC. Sem cofre do Windows, não assina (a venda segue as regras de sempre lá). */
export function makeSigner(store: Store) {
  let pem: Promise<string | null> | null = null;
  const key = () => (pem ??= (async () => {
    const saved = await store.get(KEY);
    if (saved) return saved;
    const made = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    await store.set(KEY, made);
    return made;
  })().catch(() => { pem = null; return null; }));
  return async (body: Record<string, unknown>): Promise<Signature | null> => {
    const k = await key();
    if (!k) return null;
    const valor = sign(null, Buffer.from(canonical(signedPart(body)), "utf8"), createPrivateKey(k)).toString("base64");
    return { chave: rawPublic(k), valor };
  };
}
