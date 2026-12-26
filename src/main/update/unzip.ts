/**
 * Descompacta o zip portátil gerado pelo electron-builder (deflate ou sem compressão, sem zip64), sem biblioteca.
 * Nome com "..", caminho absoluto, atalho simbólico ou tamanho diferente do anunciado: recusa o zip inteiro.
 * Rodando no Electron, chame com `process.noAsar = true`: senão o `app.asar` seria lido como pasta.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

const EOCD = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;

export type Entry = { name: string; method: number; compressed: number; size: number; offset: number; mode: number; dir: boolean };

export function entries(zip: Buffer): Entry[] {
  let e = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) if (zip.readUInt32LE(i) === EOCD) { e = i; break; }
  if (e < 0) throw new Error("O arquivo da atualização não é um zip.");
  const count = zip.readUInt16LE(e + 10), offset = zip.readUInt32LE(e + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Error("Zip grande demais (zip64) não é aceito.");
  const list: Entry[] = [];
  let o = offset;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(o) !== CENTRAL) throw new Error("Zip corrompido.");
    const flags = zip.readUInt16LE(o + 8), method = zip.readUInt16LE(o + 10), compressed = zip.readUInt32LE(o + 20), size = zip.readUInt32LE(o + 24);
    const nl = zip.readUInt16LE(o + 28), xl = zip.readUInt16LE(o + 30), cl = zip.readUInt16LE(o + 32), host = zip.readUInt16LE(o + 4) >> 8, ext = zip.readUInt32LE(o + 38), local = zip.readUInt32LE(o + 42);
    const name = zip.toString("utf8", o + 46, o + 46 + nl).replace(/\\/g, "/");
    o += 46 + nl + xl + cl;
    if (flags & 1) throw new Error("Zip com senha não é aceito.");
    if (method !== 0 && method !== 8) throw new Error("Zip com compressão desconhecida.");
    if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new Error("Zip grande demais (zip64) não é aceito.");
    if (!name || name.startsWith("/") || /^[a-z]:/i.test(name) || name.split("/").includes("..")) throw new Error(`Caminho inválido no zip: ${name}`);
    const unix = host === 3 ? ext >>> 16 : 0;
    if ((unix & 0o170000) === 0o120000) throw new Error(`Atalho no zip não é aceito: ${name}`);
    list.push({ name, method, compressed, size, offset: local, mode: unix & 0o777, dir: name.endsWith("/") || (unix & 0o170000) === 0o040000 });
  }
  return list;
}

/** Extrai em `dest` (que deve estar vazia ou não existir). Devolve quantos arquivos escreveu. */
export function extract(zip: Buffer, dest: string): number {
  const root = resolve(dest);
  let files = 0;
  for (const e of entries(zip)) {
    const target = resolve(root, e.name);
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`Caminho inválido no zip: ${e.name}`);
    if (e.dir) { mkdirSync(target, { recursive: true }); continue; }
    if (zip.readUInt32LE(e.offset) !== LOCAL) throw new Error("Zip corrompido.");
    const start = e.offset + 30 + zip.readUInt16LE(e.offset + 26) + zip.readUInt16LE(e.offset + 28);
    const raw = zip.subarray(start, start + e.compressed);
    let data: Buffer;
    try {
      // nunca mais do que o anunciado: um arquivo que infla além disso é recusado antes de ocupar a memória
      data = e.method === 8 ? inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size) }) : raw;
    } catch { throw new Error(`Arquivo incompleto no zip: ${e.name}`); }
    if (data.length !== e.size) throw new Error(`Arquivo incompleto no zip: ${e.name}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    if (e.mode && process.platform !== "win32") chmodSync(target, e.mode);
    files++;
  }
  return files;
}
