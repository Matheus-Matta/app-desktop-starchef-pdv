/**
 * Gera o latest.json da release (lido pela atualização automática). Roda no workflow Build, depois de juntar os pacotes.
 *   node scripts/manifesto.mjs <pasta dos pacotes> <tag> <dono/repositório>
 * A tag precisa ser v + a versão do package.json. Com UPDATE_PRIVATE_KEY (PEM Ed25519) no ambiente, sai assinado.
 */
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, tag, repo] = process.argv.slice(2);
if (!dir || !tag || !repo) {
  console.error("Uso no cabeçalho deste arquivo.");
  process.exit(1);
}
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (tag !== `v${version}`) {
  console.error(`A tag ${tag} não bate com a versão do package.json (${version}). Suba a versão e crie a tag v${version}.`);
  process.exit(1);
}
const names = {
  "win-setup": `StarChef-Desktop-Setup-${version}.exe`,
  "win-zip": `StarChef-Desktop-${version}-win-x64-portatil.zip`,
  "linux-zip": `StarChef-Desktop-${version}-linux-x64-portatil.zip`,
  "linux-deb": `StarChef-Desktop-${version}-linux-amd64.deb`,
};
const files = {};
for (const [kind, name] of Object.entries(names)) {
  const path = join(dir, name);
  const bytes = readFileSync(path); // falta um pacote: falha aqui, e a release não sai pela metade
  files[kind] = { name, url: `https://github.com/${repo}/releases/download/${tag}/${name}`, sha256: createHash("sha256").update(bytes).digest("hex"), size: statSync(path).size };
}
const payload = JSON.stringify({ schema: 1, version, tag, files });
const key = process.env.UPDATE_PRIVATE_KEY?.trim();
const out = key ? JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), createPrivateKey(key)).toString("base64") }) : payload;
writeFileSync(join(dir, "latest.json"), out);
console.log(`latest.json: versão ${version}${key ? ", assinado" : ""}`);
