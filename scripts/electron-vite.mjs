/**
 * Roda o electron-vite sem `ELECTRON_RUN_AS_NODE` herdado (o VS Code e outros apps Electron o
 * passam para os processos filhos; com ele o Electron sobe como Node puro e `app` fica undefined).
 *
 * Chama o próprio arquivo do electron-vite com este Node, sem shell: os argumentos vão como estão
 * (o `shell: true` só os concatenava, e o Node 24 avisa disso com o DEP0190).
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

delete process.env.ELECTRON_RUN_AS_NODE;
const require = createRequire(import.meta.url);
const pkg = require.resolve("electron-vite/package.json");
const bin = join(dirname(pkg), require(pkg).bin["electron-vite"]);
const child = spawn(process.execPath, [bin, ...process.argv.slice(2)], { stdio: "inherit", env: process.env });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => child.kill(s));
