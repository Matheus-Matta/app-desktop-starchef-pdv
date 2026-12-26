/** Porta serial real (serialport, N-API). 8N1, sem controle de fluxo, com DTR e RTS ligados (v3 do Flutter). */
import { loadSerialPort, type SerialPort } from "../serialport.ts";

import type { ReaderPort, ReaderSettings } from "../reader.ts";
import { type ScaleTransport, type TransportFactory, TransportError } from "./manager.ts";

export const serialTransport: TransportFactory = (settings, protocol): ScaleTransport => {
  let port: SerialPort | null = null;
  return {
    open: (onData, onClose) => loadSerialPort().then((SerialPort) => new Promise<void>((resolve, reject) => {
      const p = new SerialPort({ path: settings.port, baudRate: settings.baudRate, ...protocol.serial, rtscts: false, xon: false, xoff: false, autoOpen: false });
      port = p;
      p.on("data", (b: Buffer) => onData(b));
      p.on("close", () => onClose(`A porta ${settings.port} fechou.`));
      p.on("error", (e) => onClose(e.message));
      p.open((e) => {
        // Muitas balanças e conversores USB tiram daí a energia ou o sinal de escuta: sem isto ficam mudas.
        if (!e) return p.set({ dtr: true, rts: true }, () => resolve());
        const busy = /access denied|access is denied|acesso negado|busy|in use/i.test(e.message);
        reject(new TransportError(busy ? `${settings.port} está em uso por outro programa.` : `Não foi possível abrir ${settings.port}: ${e.message}`, busy));
      });
    })),
    write: (bytes) => new Promise((resolve) => {
      if (!port?.isOpen) return resolve(false);
      port.write(Buffer.from(bytes), (e) => resolve(!e));
    }),
    close: () => new Promise((resolve) => {
      const p = port;
      port = null;
      if (!p) return resolve();
      p.removeAllListeners("close");
      p.removeAllListeners("data");
      if (!p.isOpen) return resolve();
      p.close(() => resolve());
    }),
  };
};

/** Leitor de código: 8N1, só leitura. */
export const readerPort = (s: ReaderSettings): ReaderPort => {
  let port: SerialPort | null = null;
  return {
    open: (onData, onClose) => loadSerialPort().then((SerialPort) => new Promise<void>((resolve, reject) => {
      const p = new SerialPort({ path: s.port, baudRate: s.baudRate, autoOpen: false });
      port = p;
      p.on("data", (b: Buffer) => onData(b));
      p.on("close", () => onClose());
      p.on("error", () => onClose());
      p.open((e) => (e ? reject(e) : p.set({ dtr: true, rts: true }, () => resolve())));
    })),
    close: () => new Promise((resolve) => {
      const p = port;
      port = null;
      if (!p) return resolve();
      p.removeAllListeners("close");
      p.removeAllListeners("data");
      if (!p.isOpen) return resolve();
      p.close(() => resolve());
    }),
  };
};

export async function listPorts() {
  return (await (await loadSerialPort()).list()).map((p) => ({ path: p.path, label: [p.path, p.manufacturer].filter(Boolean).join(" — ") }));
}
