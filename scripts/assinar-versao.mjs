/**
 * Cria o par de chaves para ASSINAR o latest.json (opcional; ver docs/05-atualizacao.md).
 *   node scripts/assinar-versao.mjs chave <pasta fora do projeto>
 * A privada vai no segredo UPDATE_PRIVATE_KEY do GitHub; a pública em PUBLIC_KEY (src/main/update/index.ts).
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [cmd, a] = process.argv.slice(2);
if (cmd === "chave" && a) {
  const file = join(a, "starchef-atualizacao.pem");
  if (existsSync(file)) throw new Error(`${file} já existe: trocar a chave impede os terminais instalados de atualizar.`);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  console.log(`Privada: ${file}\nPUBLIC_KEY (src/main/update/index.ts): ${publicKey.export({ type: "spki", format: "der" }).toString("base64")}`);
} else {
  console.error("Uso no cabeçalho deste arquivo.");
  process.exitCode = 1;
}
