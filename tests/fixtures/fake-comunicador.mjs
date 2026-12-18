// Comunicador Fiscal de mentira para os testes do embutido (`src/main/fiscal/managed.ts`): lê o .env da pasta de
// dados como o de verdade, responde /health na porta dele e confere o token. `cair.txt` na pasta: sai N vezes antes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const dir = process.env.ACBR_DATA_DIR;
const env = Object.fromEntries(readFileSync(join(dir, ".env"), "utf8").split(/\r?\n/).filter((l) => l.includes("=") && !l.startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const crash = join(dir, "cair.txt");
if (existsSync(crash)) {
  const n = Number(readFileSync(crash, "utf8"));
  if (n > 0) { writeFileSync(crash, String(n - 1)); process.exit(3); }
}
const herdou = Object.keys(process.env).filter((k) => /^ACBR/i.test(k) && k !== "ACBR_DATA_DIR");
createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, modo: env.ACBR_MODO, motor: "simulador", host: env.ACBR_HOST, herdou, token: req.headers.authorization === `Bearer ${env.ACBRLIB_TOKEN}` ? "ok" : "invalido" }));
}).listen(Number(env.ACBR_PORT), "127.0.0.1");
