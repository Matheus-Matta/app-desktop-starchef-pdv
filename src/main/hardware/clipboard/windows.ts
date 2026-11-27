/** Fonte real: número de sequência do clipboard (user32) + leitura de texto pelo Electron. */
import { clipboard } from "electron";
import koffi from "koffi";

import type { ClipboardSource } from "./service.ts";

/** null fora do Windows: sem o número de sequência não dá para distinguir cópias iguais com segurança. */
export function windowsClipboard(): ClipboardSource | null {
  if (process.platform !== "win32") return null;
  const sequence = koffi.load("user32.dll").func("uint32_t __stdcall GetClipboardSequenceNumber()") as () => number;
  return { sequence: () => sequence(), read: () => clipboard.readText() };
}
