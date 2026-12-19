// Coloca o Comunicador Fiscal (AcbrFiscal, a pasta do PyInstaller com a ACBrLib) em resources/comunicador/<win|linux>,
// de onde o electron-builder leva para dentro do instalador (electron-builder.yml, extraResources). O PDV abre e
// configura esse comunicador sozinho (src/main/fiscal/managed.ts).
//
//   node scripts/comunicador.mjs                 → o deste sistema, na versão de package.json (comunicadorFiscal)
//   node scripts/comunicador.mjs --win --linux   → os dois
//   node scripts/comunicador.mjs --versao 1.4.0  → outra versão publicada (ou "latest")
//   node scripts/comunicador.mjs --win --de D:\projetos\fiscal_acbr\server\windows\saida\AcbrFiscal
//                                                → copia uma pasta gerada aqui (teste local; versão "local")
//
// Baixa do Release do app-fiscal-acbr o AcbrFiscal-<versão>-windows-x64.zip / -linux-x64.tar.gz, confere o SHA-256
// contra o SHA256SUMS.txt do mesmo Release e só então descompacta. Já estando lá a mesma versão, não baixa de novo.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// a mesma conferência da atualização sozinha do comunicador (Node 24 lê o .ts direto)
import { signedBy } from "../src/main/update/communicator.ts";

const REPO = "Matheus-Matta/app-fiscal-acbr";
const ROOT = resolve(import.meta.dirname, "..");
const SYSTEMS = {
  win: { asset: "windows-x64.zip", exe: "AcbrFiscal.exe" },
  linux: { asset: "linux-x64.tar.gz", exe: "AcbrFiscal" },
};

class Failure extends Error {}

// lança em vez de process.exit: sair com um download aberto derruba o Node no Windows (libuv)
function fail(msg) {
  throw new Failure(msg);
}

function args() {
  const a = process.argv.slice(2);
  const value = (flag) => {
    const i = a.indexOf(flag);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const systems = ["win", "linux"].filter((s) => a.includes(`--${s}`));
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  return {
    systems: systems.length ? systems : [process.platform === "win32" ? "win" : "linux"],
    version: value("--versao") ?? process.env.COMUNICADOR_VERSAO ?? pkg.comunicadorFiscal?.versao ?? "latest",
    from: value("--de"),
    pinned: value("--versao") !== undefined,
  };
}

async function get(url, as) {
  const headers = {
    "User-Agent": "starchef-desktop-build",
    Accept: as === "json" ? "application/vnd.github+json" : "application/octet-stream",
  };
  // no CI o GITHUB_TOKEN evita o limite de chamadas sem login da API
  if (process.env.GITHUB_TOKEN && url.startsWith("https://api.github.com/")) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const r = await fetch(url, { headers, redirect: "follow" });
  if (!r.ok) fail(`${url} respondeu ${r.status}`);
  if (as === "json") return r.json();
  if (as === "text") return r.text();
  return Buffer.from(await r.arrayBuffer());
}

function run(cmd, argv) {
  const r = spawnSync(cmd, argv, { stdio: "inherit" });
  if (r.status !== 0) fail(`${cmd} ${argv.join(" ")} falhou (${r.error?.message ?? r.status})`);
}

/** Descompacta o arquivo em `into` (a pasta AcbrFiscal fica na raiz dele). */
function extract(file, into) {
  mkdirSync(into, { recursive: true });
  if (process.platform === "win32") {
    // o tar do Windows (bsdtar) abre zip e tar.gz; o do Git Bash, que pode vir antes no PATH, não abre zip
    run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", file, "-C", into]);
  } else if (file.endsWith(".zip")) {
    run("unzip", ["-q", "-o", file, "-d", into]);
  } else {
    run("tar", ["-xzf", file, "-C", into]);
  }
}

function installed(dest) {
  try {
    return readFileSync(join(dest, "versao.txt"), "utf8").trim();
  } catch {
    return null;
  }
}

/** Troca a pasta de uma vez: um build no meio nunca fica com metade de um comunicador. */
function place(folder, dest, version, exe) {
  if (!existsSync(join(folder, exe))) fail(`${folder} não tem ${exe}`);
  writeFileSync(join(folder, "versao.txt"), `${version}\n`);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(join(dest, ".."), { recursive: true });
  renameSync(folder, dest);
  console.log(`comunicador: ${dest} (${version})`);
}

async function release(version) {
  const url =
    version === "latest"
      ? `https://api.github.com/repos/${REPO}/releases/latest`
      : `https://api.github.com/repos/${REPO}/releases/tags/v${version.replace(/^v/, "")}`;
  return get(url, "json");
}

async function main() {
  const o = args();
  const tmp = join(ROOT, ".tmp-comunicador");
  let rel = null;
  for (const sys of o.systems) {
    const { asset, exe } = SYSTEMS[sys];
    const dest = join(ROOT, "resources", "comunicador", sys);
    const work = join(tmp, sys);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });

    if (o.from) {
      const folder = join(work, "AcbrFiscal");
      cpSync(o.from, folder, { recursive: true });
      place(folder, dest, "local", exe);
      continue;
    }

    // uma cópia posta com --de fica até alguém pedir uma versão publicada (--versao): teste local do instalador
    if (installed(dest) === "local" && !o.pinned && existsSync(join(dest, exe))) {
      console.log(`comunicador: ${sys} com a cópia local (--versao para trocar pela publicada)`);
      continue;
    }
    rel ??= await release(o.version);
    const version = rel.tag_name.replace(/^v/, "");
    if (installed(dest) === version && existsSync(join(dest, exe))) {
      console.log(`comunicador: ${sys} já está na ${version}`);
      continue;
    }
    const name = `AcbrFiscal-${version}-${asset}`;
    const file = rel.assets.find((a) => a.name === name);
    if (!file) fail(`o Release ${rel.tag_name} não tem ${name} (o comunicador avulso sai a partir da versão que o publica)`);
    const sums = rel.assets.find((a) => a.name === "SHA256SUMS.txt");
    if (!sums) fail(`o Release ${rel.tag_name} não tem SHA256SUMS.txt`);

    const list = await get(sums.browser_download_url, "bin");
    // Release assinado (segredo ASSINATURA_RELEASE no app-fiscal-acbr): a lista de somas tem de conferir com a chave do
    // projeto. Sem assinatura ainda (versões de antes dela), vale o SHA-256 da lista, com aviso.
    const sig = rel.assets.find((a) => a.name === "SHA256SUMS.txt.sig");
    if (sig) {
      if (!signedBy(list, await get(sig.browser_download_url, "text"))) fail(`a assinatura de SHA256SUMS.txt do Release ${rel.tag_name} não confere com a chave do projeto`);
      console.log("comunicador: lista de somas assinada, conferida");
    } else console.warn(`comunicador: o Release ${rel.tag_name} não está assinado (só o SHA-256 conferido)`);
    const expected = list.toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+\*?/))
      .find(([, n]) => n === name)?.[0];
    if (!expected) fail(`SHA256SUMS.txt não lista ${name}`);
    console.log(`comunicador: baixando ${name}`);
    const bytes = await get(file.browser_download_url, "bin");
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== expected.toLowerCase()) fail(`${name}: SHA-256 ${sha} não bate com o publicado (${expected})`);

    const archive = join(work, name);
    writeFileSync(archive, bytes);
    extract(archive, join(work, "x"));
    place(join(work, "x", "AcbrFiscal"), dest, version, exe);
  }
  rmSync(tmp, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(`comunicador: ${e instanceof Failure ? e.message : (e?.stack ?? e)}`);
  process.exitCode = 1;
});
