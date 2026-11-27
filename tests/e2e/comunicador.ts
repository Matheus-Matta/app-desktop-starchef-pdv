/**
 * Só para os testes: abre um Comunicador Fiscal à parte, como o operador abre o dele no PC, numa porta livre, com token e
 * pasta de dados próprios (nada do comunicador instalado é tocado). O app conversa com ele pelo endereço.
 * O AcbrFiscal.exe vem de STARCHEF_FISCAL_EXE ou de %LOCALAPPDATA%\StarChef-testes\comunicador (cópia só para testes,
 * fora do projeto; gere outra com server\windows\gerar.ps1 -SoExe no projeto do comunicador).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";

import { type Connection, ExternalCommunicator } from "../../src/main/fiscal/communicator.ts";

export const EXE = resolve(process.env.STARCHEF_FISCAL_EXE ?? join(process.env.LOCALAPPDATA ?? "", "StarChef-testes", "comunicador", "AcbrFiscal.exe"));

const freePort = () => new Promise<number>((ok, no) => {
  const s = createServer();
  s.once("error", no);
  s.listen(0, "127.0.0.1", () => {
    const a = s.address();
    s.close(() => (a && typeof a === "object" ? ok(a.port) : no(new Error("sem porta"))));
  });
});

export type Running = { connection: Connection; vaultKey: string; transport: ExternalCommunicator; call: ExternalCommunicator["call"]; health: ExternalCommunicator["health"]; stop(): void; env: Record<string, string> };

export async function openCommunicator(dataDir: string, o: { simulator: boolean }): Promise<Running> {
  mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const connection = { url: `http://127.0.0.1:${port}`, token: randomBytes(32).toString("base64url") };
  const vaultKey = randomBytes(32).toString("base64");
  writeFileSync(join(dataDir, ".env"), "ACBR_MODO=local\n");
  const child: ChildProcess = spawn(EXE, [], { windowsHide: true, stdio: "ignore", cwd: dataDir,
    env: { SystemRoot: process.env.SystemRoot, windir: process.env.windir, PATH: [join(dirname(EXE), "lib"), process.env.PATH].join(delimiter), TEMP: process.env.TEMP, TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA, PROGRAMDATA: process.env.PROGRAMDATA,
      ACBR_MODO: "local", ACBR_DATA_DIR: dataDir, ACBR_HOST: "127.0.0.1", ACBR_PORT: String(port), ACBRLIB_TOKEN: connection.token,
      ACBR_CHAVE_COFRE: vaultKey, ACBR_SIMULADOR: o.simulator ? "1" : "0", ACBR_ALLOWED_ORIGINS: "" } });
  const transport = new ExternalCommunicator(() => connection);
  for (let i = 0; i < 120; i++) {
    if ((await transport.health()).ok) break;
    if (child.exitCode !== null) throw new Error("o comunicador de teste saiu");
    await new Promise((r) => setTimeout(r, 250));
  }
  return { connection, vaultKey, transport, call: (p, b) => transport.call(p, b), health: () => transport.health(), stop: () => { child.kill(); }, env: { STARCHEF_E2E_FISCAL_URL: connection.url, STARCHEF_E2E_FISCAL_TOKEN: connection.token } };
}
