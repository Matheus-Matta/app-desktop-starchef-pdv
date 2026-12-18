// electron-builder. O Comunicador Fiscal vai junto: antes de empacotar, scripts/comunicador.mjs põe o AcbrFiscal do
// sistema em resources/comunicador/<win|linux> (baixa do Release do app-fiscal-acbr se ainda não estiver lá).
//   node scripts/instalador.mjs           → plataforma deste PC
//   node scripts/instalador.mjs --linux   → Linux (.deb e zip)
//   node scripts/instalador.mjs --win     → Windows (instalador e zip)
import { spawnSync } from "node:child_process";

const asked = process.argv.slice(2).filter((a) => a === "--win" || a === "--linux");
const targets = asked.length ? asked : [process.platform === "win32" ? "--win" : "--linux"];
const c = spawnSync(process.execPath, ["scripts/comunicador.mjs", ...targets], { stdio: "inherit" });
if (c.status !== 0) process.exit(c.status ?? 1);
const r = spawnSync(process.execPath, ["node_modules/electron-builder/cli.js", ...targets, "--publish", "never"], { stdio: "inherit" });
process.exit(r.status ?? 1);
