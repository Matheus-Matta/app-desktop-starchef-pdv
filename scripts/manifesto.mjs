/**
 * Gera o latest.json da release (lido pela atualização automática). Roda no workflow Build, depois de juntar os pacotes.
 *   node scripts/manifesto.mjs <pasta dos pacotes> <tag> <dono/repositório>
 * A tag precisa ser v + a versão do package.json. Com UPDATE_PRIVATE_KEY (PEM Ed25519) no ambiente, sai assinado.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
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
// O app desta versão (e os anteriores com chave) recusa manifesto sem assinatura: sem o segredo, ou com outra chave, a release
// sairia e nenhum terminal portátil ou Linux conseguiria atualizar. Falha aqui, antes de publicar.
const pub = /const PUBLIC_KEY = "([^"]*)"/.exec(readFileSync(new URL("../src/main/update/index.ts", import.meta.url), "utf8"))?.[1] ?? "";
if (pub && !key) {
  console.error("O app exige manifesto assinado (PUBLIC_KEY em src/main/update/index.ts), mas o segredo UPDATE_PRIVATE_KEY está vazio.");
  process.exit(1);
}
const signature = key ? sign(null, Buffer.from(payload), createPrivateKey(key)).toString("base64") : "";
if (pub && !verify(null, Buffer.from(payload), createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" }), Buffer.from(signature, "base64"))) {
  console.error("O segredo UPDATE_PRIVATE_KEY não é o par da PUBLIC_KEY do app: os terminais recusariam esta atualização.");
  process.exit(1);
}
const out = key ? JSON.stringify({ payload, signature }) : payload;
writeFileSync(join(dir, "latest.json"), out);
console.log(`latest.json: versão ${version}${key ? ", assinado" : ""}`);
