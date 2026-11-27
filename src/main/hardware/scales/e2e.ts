/** Transporte do teste E2E: fala com uma balança de teste num socket local. Nunca usado no app empacotado. */
import { connect, type Socket } from "node:net";

import type { TransportFactory } from "./manager.ts";

export const e2eTransport = (port: number): TransportFactory => () => {
  let socket: Socket | null = null;
  return {
    open: (onData, onClose) => new Promise<void>((resolve, reject) => {
      const s = connect(port, "127.0.0.1", resolve);
      socket = s;
      s.on("data", onData);
      s.on("error", reject);
      s.on("close", () => onClose("Balança desconectada."));
    }),
    write: async (bytes) => socket?.write(Buffer.from(bytes)) ?? false,
    close: async () => {
      socket?.removeAllListeners("close");
      socket?.destroy();
    },
  };
};
