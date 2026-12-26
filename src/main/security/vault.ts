/** Cofre: token de sessão e credenciais offline, cifrados com a chave do Windows (DPAPI, via safeStorage). */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { app, safeStorage } from "electron";

import { EMPTY_VAULT, type VaultData } from "../backend/session.ts";
import { DomainError } from "../services/common.ts";

const file = () => join(app.getPath("userData"), "vault.bin");
let queue: Promise<unknown> = Promise.resolve();

/**
 * Cria a chave já na abertura: o Chromium só a grava em disco (`Local State`) uns 10 s depois. Uma queda de energia
 * antes disso, numa instalação nova, torna o cofre ilegível e exige login online (vendas não se perdem: estão no SQLite).
 */
export const warmVault = () => safeStorage.encryptStringAsync("x").then(() => undefined, () => undefined);

export const vault = {
  async load(): Promise<VaultData> {
    if (!existsSync(file())) return EMPTY_VAULT;
    try {
      const { result } = await safeStorage.decryptStringAsync(readFileSync(file()));
      const v = JSON.parse(result) as VaultData;
      return Array.isArray(v.offline) ? v : EMPTY_VAULT;
    } catch {
      return EMPTY_VAULT; // outro usuário do Windows ou arquivo adulterado: exige login online
    }
  },
  /** Em ordem e atômico. Sem cofre do sistema NADA é gravado: segredo em texto puro não é alternativa. */
  save(v: VaultData): Promise<void> {
    const run = queue.then(async () => {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new DomainError("O cofre do sistema não está disponível neste usuário.");
      const data = await safeStorage.encryptStringAsync(JSON.stringify(v));
      mkdirSync(dirname(file()), { recursive: true });
      writeFileSync(`${file()}.tmp`, data);
      renameSync(`${file()}.tmp`, file());
    });
    queue = run.catch(() => undefined);
    return run;
  },
};

/**
 * Segredos pequenos deste PC, cifrados pelo Windows:
 * - a senha do restaurante que aprovou o desconto de uma venda AINDA NÃO ENVIADA: o StarChef confere de novo no envio
 *   (`cash_password`), e o envio pode esperar a rede; apagada assim que a venda é aceita;
 * - `fiscal.communicator`: endereço e token do Comunicador Fiscal aberto neste PC.
 */
const sealedFile = () => join(app.getPath("userData"), "approvals.bin");
let sealedQueue: Promise<unknown> = Promise.resolve();
/**
 * null: o arquivo existe e o cofre não o abre (outro usuário, arquivo estragado). Cofre do sistema ainda indisponível
 * (Linux: o chaveiro destrava depois de o PDV abrir com o sistema) lança: responder "não tem" faria a assinatura das
 * vendas e a rede da loja criarem chaves novas por cima das verdadeiras.
 */
async function readSealed(): Promise<Record<string, string> | null> {
  if (!existsSync(sealedFile())) return {};
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new DomainError("O cofre do sistema ainda não está disponível. Tente de novo em instantes.");
  try { return JSON.parse((await safeStorage.decryptStringAsync(readFileSync(sealedFile()))).result) as Record<string, string>; } catch { return null; }
}
function changeSealed(fn: (all: Record<string, string>) => void): Promise<void> {
  const run = sealedQueue.then(async () => {
    const saved = await readSealed(), all = saved ?? {};
    // Ilegível agora: gravar por cima apagaria todos os segredos deste PC (assinatura das vendas, rede da loja). O
    // arquivo fica guardado ao lado (continua cifrado) antes de começar outro.
    fn(all);
    if (saved === null) {
      if (Object.keys(all).length === 0) return; // só retirar um segredo: sem ler o arquivo, não há o que mudar nele
      copyFileSync(sealedFile(), `${sealedFile()}.ilegivel-${Date.now()}`); // cada uma com seu nome: não apaga a anterior
    }
    if (Object.keys(all).length === 0) return rmSync(sealedFile(), { force: true });
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new DomainError("O cofre do sistema não está disponível neste usuário.");
    writeFileSync(`${sealedFile()}.tmp`, await safeStorage.encryptStringAsync(JSON.stringify(all)));
    renameSync(`${sealedFile()}.tmp`, sealedFile());
  });
  sealedQueue = run.catch(() => undefined);
  return run;
}
export const sealed = {
  get: async (id: string) => (await readSealed())?.[id] ?? null,
  set: (id: string, secret: string) => changeSealed((all) => { all[id] = secret; }),
  drop: (id: string) => changeSealed((all) => { delete all[id]; }),
};
