/**
 * Assina o instalador para a atualização automática.
 *   node scripts/assinar-versao.mjs chave <pasta>                      cria o par (guarde a privada FORA do projeto)
 *   node scripts/assinar-versao.mjs <chave-privada.pem> <exe> <url>    grava dist/latest.json
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "chave" && a) {
  const file = join(a, "starchef-atualizacao.pem");
  if (existsSync(file)) throw new Error(`${file} já existe: trocar a chave impede os terminais instalados de atualizar.`);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  console.log(`Privada: ${file}\nPUBLIC_KEY (src/main/update/index.ts): ${publicKey.export({ type: "spki", format: "der" }).toString("base64")}`);
} else if (cmd && a && b?.startsWith("https://")) {
  const exe = readFileSync(a), { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const payload = JSON.stringify({ version, url: b, sha256: createHash("sha256").update(exe).digest("hex"), size: exe.length });
  const signature = sign(null, Buffer.from(payload), createPrivateKey(readFileSync(cmd))).toString("base64");
  writeFileSync(new URL("../dist/latest.json", import.meta.url), JSON.stringify({ payload, signature }));
  console.log(`dist/latest.json: versão ${version}`);
} else {
  console.error("Uso no cabeçalho deste arquivo.");
  process.exitCode = 1;
}
