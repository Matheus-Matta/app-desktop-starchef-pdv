/**
 * O serialport só carrega quando uma porta serial é usada de verdade (balança, leitor ou impressora serial): na abertura do
 * PDV são ~45 ms e ~5 MB a menos, e a maioria dos caixas nem tem equipamento serial.
 */
import type * as Serial from "serialport";

export type SerialPort = Serial.SerialPort;
let loading: Promise<typeof Serial.SerialPort> | null = null;
export const loadSerialPort = (): Promise<typeof Serial.SerialPort> =>
  (loading ??= import("serialport").then((m) => m.SerialPort, (e: unknown) => { loading = null; throw e; }));
