import type { StarchefBridge } from "../shared/ipc.ts";

declare global {
  interface Window {
    starchef: StarchefBridge;
  }
}
