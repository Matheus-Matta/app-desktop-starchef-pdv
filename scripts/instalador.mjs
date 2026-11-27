// electron-builder. O Comunicador Fiscal NÃO vai junto: é instalado e aberto à parte neste PC (app-fiscal-acbr).
//   node scripts/instalador.mjs           → plataforma deste PC
//   node scripts/instalador.mjs --linux   → Linux (.deb e zip)
//   node scripts/instalador.mjs --win     → Windows (instalador e zip)
import { spawnSync } from "node:child_process";

const asked = process.argv.slice(2).filter((a) => a === "--win" || a === "--linux");
const targets = asked.length ? asked : [process.platform === "win32" ? "--win" : "--linux"];
const r = spawnSync(process.execPath, ["node_modules/electron-builder/cli.js", ...targets, "--publish", "never"], { stdio: "inherit" });
process.exit(r.status ?? 1);
