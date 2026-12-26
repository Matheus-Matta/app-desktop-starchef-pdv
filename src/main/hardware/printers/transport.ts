/** Entrega os bytes à impressora: fila do Windows em RAW, TCP (9100) ou serial. Nunca bloqueia o processo. */
import { connect } from "node:net";

import koffi from "koffi";
import { loadSerialPort } from "../serialport.ts";

import type { PrinterSettings } from "../../../shared/printer.ts";

export class PrinterError extends Error {}
const TIMEOUT_MS = 10_000;

export function send(p: PrinterSettings, bytes: Uint8Array): Promise<void> {
  if (p.connection === "network") return tcp(p.target, p.port, bytes);
  if (p.connection === "serial") return serial(p.target, p.baudRate, bytes);
  return spool(p.target, bytes);
}

function tcp(host: string, port: number, bytes: Uint8Array): Promise<void> {
  return new Promise((ok, no) => {
    let done = false;
    const s = connect({ host, port });
    s.resume(); // o que a impressora responde é lido e ignorado: fechar com resposta não lida derruba o fim da impressão
    const finish = (e?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      if (e) no(new PrinterError(e));
      else ok();
    };
    const timer = setTimeout(() => finish(`A impressora ${host}:${port} não respondeu.`), TIMEOUT_MS);
    s.once("error", () => finish(`Não foi possível falar com a impressora ${host}:${port}.`));
    s.once("connect", () => s.end(bytes)); // end espera esvaziar antes de fechar
    s.once("finish", () => setTimeout(() => finish(), 50));
  });
}

async function serial(path: string, baudRate: number, bytes: Uint8Array): Promise<void> {
  const SerialPort = await loadSerialPort();
  return new Promise((ok, no) => {
    const port = new SerialPort({ path, baudRate, dataBits: 8, parity: "none", stopBits: 1, autoOpen: false });
    const timer = setTimeout(() => finish(`A impressora em ${path} não respondeu.`), TIMEOUT_MS);
    let done = false;
    const finish = (e?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const end = () => (e ? no(new PrinterError(e)) : ok());
      if (port.isOpen) port.close(end);
      else end();
    };
    port.on("error", () => finish(`Falha na impressora em ${path}.`));
    port.open((e) => {
      if (e) return finish(`Não foi possível abrir ${path}. Confira se outro programa está usando a porta.`);
      port.write(Buffer.from(bytes), (w) => (w ? finish(`Falha ao imprimir em ${path}.`) : port.drain((d) => finish(d ? `Falha ao imprimir em ${path}.` : undefined))));
    });
  });
}

type Fn = { async: (...args: unknown[]) => void };
let winspool: Record<"open" | "close" | "startDoc" | "endDoc" | "startPage" | "endPage" | "write", Fn> | null = null;
function lib() {
  if (process.platform !== "win32") throw new PrinterError("Fila do Windows só existe no Windows.");
  if (winspool) return winspool;
  const l = koffi.load("winspool.drv");
  koffi.struct("DOC_INFO_1W", { pDocName: "str16", pOutputFile: "str16", pDatatype: "str16" });
  winspool = {
    open: l.func("int __stdcall OpenPrinterW(str16 name, _Out_ void **handle, void *defaults)") as unknown as Fn,
    close: l.func("int __stdcall ClosePrinter(void *h)") as unknown as Fn,
    startDoc: l.func("uint32_t __stdcall StartDocPrinterW(void *h, uint32_t level, DOC_INFO_1W *info)") as unknown as Fn,
    endDoc: l.func("int __stdcall EndDocPrinter(void *h)") as unknown as Fn,
    startPage: l.func("int __stdcall StartPagePrinter(void *h)") as unknown as Fn,
    endPage: l.func("int __stdcall EndPagePrinter(void *h)") as unknown as Fn,
    write: l.func("int __stdcall WritePrinter(void *h, const uint8_t *buf, uint32_t n, _Out_ uint32_t *written)") as unknown as Fn,
  };
  return winspool;
}
/** Chamada fora da thread principal: spooler travado não congela o caixa. */
const call = (f: Fn, ...args: unknown[]) => new Promise<number>((ok, no) => f.async(...args, (e: Error | null, r: number) => (e ? no(e) : ok(r))));

async function spool(name: string, bytes: Uint8Array): Promise<void> {
  const w = lib(), out: unknown[] = [null];
  if (!(await call(w.open, name, out, null))) throw new PrinterError(`A impressora "${name}" não existe ou não está acessível no Windows.`);
  const h = out[0];
  try {
    if (!(await call(w.startDoc, h, 1, { pDocName: "StarChef Cupom", pOutputFile: null, pDatatype: "RAW" }))) throw new PrinterError(`A fila "${name}" recusou a impressão.`);
    try {
      await call(w.startPage, h);
      const written = [0];
      const okWrite = await call(w.write, h, Buffer.from(bytes), bytes.length, written);
      await call(w.endPage, h);
      if (!okWrite || written[0] !== bytes.length) throw new PrinterError(`A fila "${name}" não aceitou o cupom inteiro.`);
    } finally {
      await call(w.endDoc, h);
    }
  } finally {
    await call(w.close, h);
  }
}
