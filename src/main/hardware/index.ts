/** Liga os serviços de hardware (balança e clipboard) ao IPC. Configuração fica no SQLite (`settings`). */
import { eq } from "drizzle-orm";
import { clipboard, app, type BrowserWindow } from "electron";

import { type BarcodeSettings, parseBarcodeSettings } from "../../shared/barcode.ts";
import type { HardwareSettings } from "../../shared/ipc.ts";
import { parsePrinterSettings, type PrinterSettings } from "../../shared/printer.ts";
import { parseScaleSettings, type ScaleSettings } from "../../shared/scale.ts";
import { effectivePrinter, effectiveScale } from "../../shared/devices.ts";
import { loadReference, payable } from "../backend/reference.ts";
import type { Handle } from "../database/index.ts";
import * as t from "../database/schema.ts";
import { type Register, resultAsync } from "../ipc.ts";
import { audit, DomainError, nowIso } from "../services/common.ts";
import { ClipboardService } from "./clipboard/service.ts";
import { windowsClipboard } from "./clipboard/windows.ts";
import { KitchenService, kitchenSettings, reachable, saveKitchen } from "../services/kitchen.ts";
import { parseSale } from "../../shared/sale.ts";
import { ticket } from "./printers/escpos.ts";
import { parseDisplay } from "../../shared/display.ts";
import { CustomerDisplay } from "./display.ts";
import { SerialReader } from "./reader.ts";
import { PrintService } from "./printers/service.ts";
import { send as sendToPrinter } from "./printers/transport.ts";
import { e2eTransport } from "./scales/e2e.ts";
import { ScaleManager } from "./scales/manager.ts";
import { listPorts, readerPort, serialTransport } from "./scales/serial.ts";

function read<T>(h: Handle, key: string, parse: (v: unknown) => T, fallback: T): T {
  const row = h.db.select().from(t.settings).where(eq(t.settings.key, key)).get();
  if (!row) return fallback;
  try {
    return parse(JSON.parse(row.value));
  } catch {
    audit(h.db, "settings.invalid", "settings", key, "configuração ilegível: usando padrão");
    return fallback;
  }
}

export function startHardware(handle: Register, store: () => Handle, who: () => { name: string; operator: string }, window: () => BrowserWindow | null, /** gerente ou administrador */ canManage?: () => boolean) {
  const send = (channel: string, data: unknown) => {
    const w = window();
    if (w && !w.isDestroyed()) w.webContents.send(channel, data);
  };

  // O que foi escolhido aqui (equipamento do StarChef ou personalizado) e o que está EM USO (cadastro do StarChef aplicado).
  let savedScale: ScaleSettings | null = null, scale: ScaleSettings | null = null;
  let barcode: BarcodeSettings = { clipboard: false, labels: [] };
  let savedPrinter: PrinterSettings | null = null, printer: PrinterSettings | null = null;
  const print = new PrintService({ send: sendToPrinter, store: who, onError: (m) => send("printer:error", m), ask: (q) => send("printer:ask-note", q) });

  // Balança fake por socket local, só para o E2E: exige app não empacotado E variável de ambiente.
  const e2e = !app.isPackaged ? process.env.STARCHEF_E2E_SCALE_PORT : undefined;
  const manager = new ScaleManager(e2e ? e2eTransport(Number(e2e)) : serialTransport, (link) => send("scale:link", link));

  let context = false; // o renderer diz quando a tela de venda pode receber leitura
  const source = windowsClipboard();
  const clip = source && new ClipboardService(source, () => context && window()?.isFocused() === true, (code) => send("barcode:clipboard", code));
  const ready = () => context && window()?.isFocused() === true;
  const reader = new SerialReader({ make: readerPort, allowed: ready, onCode: (c) => send("barcode:serial", c), onBlocked: (c) => send("barcode:blocked", c) });
  const applyClipboard = () => {
    if (barcode.clipboard) clip?.start();
    else clip?.stop();
  };

  /** Aplica o cadastro do StarChef guardado (vale sem rede). Reconfigura só o que mudou. */
  const apply = async (h: Handle, force = false) => {
    const ref = loadReference(h);
    const nextScale = effectiveScale(savedScale, ref), nextPrinter = effectivePrinter(savedPrinter, ref);
    printer = nextPrinter;
    print.configure(printer);
    if (force || JSON.stringify(nextScale) !== JSON.stringify(scale)) {
      scale = nextScale;
      await manager.configure(scale);
    }
  };
  const settings = (): HardwareSettings => ({ scale: savedScale, barcode, printer: savedPrinter, clipboardSupported: source !== null, readerConnected: barcode.reader ? reader.connected : null });

  handle("hardware:settings", () => resultAsync(async () => { store(); return settings(); }));
  handle("hardware:save", (input: { scale: unknown; barcode: unknown; printer: unknown }) => resultAsync(async () => {
    const nextScale = parseScaleSettings(input?.scale);
    const nextBarcode = parseBarcodeSettings(input?.barcode);
    const nextPrinter = parsePrinterSettings(input?.printer);
    if (nextScale && nextPrinter?.connection === "serial" && nextPrinter.target === nextScale.port) throw new DomainError("Balança e impressora não podem usar a mesma porta.");
    if (nextBarcode.reader && (nextBarcode.reader.port === nextScale?.port || (nextPrinter?.connection === "serial" && nextBarcode.reader.port === nextPrinter.target))) throw new DomainError("O leitor não pode usar a porta da balança ou da impressora.");
    store().db.transaction((tx) => {
      for (const [key, value] of [["hardware.scale", nextScale], ["hardware.barcode", nextBarcode], ["hardware.printer", nextPrinter]] as const) {
        const row = { key, value: JSON.stringify(value), updatedAt: nowIso() };
        tx.insert(t.settings).values(row).onConflictDoUpdate({ target: t.settings.key, set: row }).run();
      }
      audit(tx, "settings.hardware", "settings", null);
    });
    const readerChanged = JSON.stringify(barcode.reader) !== JSON.stringify(nextBarcode.reader);
    savedScale = nextScale;
    barcode = nextBarcode;
    savedPrinter = nextPrinter;
    applyClipboard();
    if (readerChanged) await reader.configure(null); // solta a porta antes de a balança pedir a dela
    await apply(store());
    if (readerChanged) await reader.configure(barcode.reader ?? null);
    return settings();
  }));
  handle("hardware:ports", () => resultAsync(listPorts));
  handle("scale:status", () => resultAsync(async () => ({ link: manager.status(), lastFrame: manager.diagnostics() })));
  handle("scale:start", (owner: unknown) => resultAsync(async () => {
    const h = store();
    // Balança Rápida: o peso tem de ficar parado pelo tempo da loja (`quick_scale_stability_seconds`), igual em todas as estações.
    const quick = owner === "quick-scale" ? (loadReference(h).quickScale?.stabilityS ?? 3) * 1000 : undefined;
    return manager.start(owner === "quick-scale" ? "Balança Rápida" : owner === "test" ? "Teste de equipamento" : "PDV", (e) => send("scale:weigh", e), 0, quick);
  }));
  handle("scale:request", (id: string) => resultAsync(() => manager.request(String(id))));
  handle("scale:confirm", (id: string) => resultAsync(async () => manager.confirm(String(id))));
  handle("scale:cancel", (id: string) => resultAsync(async () => { manager.cancel(String(id)); return null; }));
  handle("hardware:reference", () => resultAsync(async () => { const r = loadReference(store()); return { ...r, payable: payable(r) }; }));
  handle("printer:queues", () => resultAsync(async () => ((await window()?.webContents.getPrintersAsync()) ?? []).map((p) => p.name)));
  const own = (input: unknown) => {
    store();
    const p = parsePrinterSettings(input);
    if (!p) throw new DomainError("Escolha a impressora.");
    return p;
  };
  handle("printer:test", (input: unknown) => resultAsync(async () => { await print.test(own(input)); return null; }));
  handle("printer:drawer", (input: unknown) => resultAsync(async () => {
    // Gaveta aberta sem venda é dinheiro à mão sem registro de quem pediu: só quem cuida dos equipamentos.
    if (canManage && !canManage()) throw new DomainError("Abrir a gaveta sem venda é com o gerente ou o administrador.");
    const p = own(input);
    audit(store().db, "drawer.test", "settings", null); // abrir a gaveta sem venda fica registrado
    await print.drawer(p);
    return null;
  }));
  handle("printer:receipt", (saleId: unknown) => resultAsync(async () => { await print.receipt(store(), String(saleId ?? "")); return null; }));
  handle("printer:note", (saleId: unknown) => resultAsync(async () => { await print.note(store(), String(saleId ?? "")); return null; }));
  handle("printer:asked-note", (docId: unknown, saleId: unknown) => resultAsync(() => print.asked(store(), String(docId ?? ""), typeof saleId === "string" ? saleId : "")));
  handle("printer:declined-note", (docId: unknown, saleId: unknown) => resultAsync(async () => { print.declined(store(), String(docId ?? ""), typeof saleId === "string" ? saleId : ""); return null; }));
  handle("printer:reprint", (saleId?: string) => resultAsync(async () => { await print.reprint(store(), typeof saleId === "string" ? saleId : undefined); return null; }));
  handle("barcode:read-clipboard", () => resultAsync(async () => {
    store();
    const text = (await clipboard.readText()).trim();
    return text.length > 64 || /\s/.test(text) ? "" : text;
  }));
  handle("barcode:context", (active: unknown) => { context = active === true; });

  const display = new CustomerDisplay(window);
  handle("display:info", () => resultAsync(async () => ({ enabled: read(store(), "display", (v) => v === true, false), monitors: display.monitors() })));
  handle("display:save", (on: unknown) => resultAsync(async () => {
    const row = { key: "display", value: JSON.stringify(on === true), updatedAt: nowIso() };
    store().db.insert(t.settings).values(row).onConflictDoUpdate({ target: t.settings.key, set: row }).run();
    display.configure(on === true);
    return null;
  }));
  handle("display:show", (s: unknown) => resultAsync(async () => { store(); display.show(parseDisplay(s)); return null; }));
  let queues: string[] = [];
  setInterval(() => loadQueues(), 5 * 60_000).unref();
  const loadQueues = () => void window()?.webContents.getPrintersAsync().then((l) => { queues = l.map((p) => p.name); }, () => undefined);
  const kitchen = new KitchenService({ send: (p, text) => print.raw(p, ticket(text, p)), queues: () => queues, operator: () => who().operator, onError: (m) => send("printer:error", m) });
  handle("kitchen:info", () => resultAsync(async () => {
    const h = store();
    loadQueues();
    return { settings: kitchenSettings(h), jobs: kitchen.jobs(h), printers: loadReference(h).printers.filter((p) => p.sectorId).map((p) => ({ name: p.name, reachable: reachable(p, queues) !== null })) };
  }));
  handle("kitchen:save", (s: unknown) => resultAsync(async () => { saveKitchen(store(), s); audit(store().db, "settings.kitchen", "settings", null); return null; }));
  handle("kitchen:reprint", (id: unknown) => resultAsync(async () => { kitchen.reprint(store(), String(id)); return null; }));
  // "Enviar para os setores": a venda aberta vai às impressoras dos setores antes do pagamento (também sem internet).
  handle("kitchen:send-sale", (raw: unknown) => resultAsync(async () => {
    const h = store();
    loadQueues();
    const queued = h.raw.transaction(() => kitchen.sendSale(h, parseSale(raw)))();
    if (queued > 0) audit(h.db, "kitchen.sale.sent", "sale", (raw as { id?: unknown })?.id as string ?? null, `${queued} cupom(ns)`);
    return { queued };
  }));

  return {
    print, kitchen,
    /** A balança deste PC no cadastro do StarChef (null = personalizada ou nenhuma): a Balança Rápida registra nela. */
    scaleId: () => scale?.source ?? null,
    /** Entrou numa loja: carrega os equipamentos dela. */
    load(h: Handle) {
      savedScale = read(h, "hardware.scale", parseScaleSettings, null);
      barcode = read(h, "hardware.barcode", parseBarcodeSettings, { clipboard: false, labels: [] });
      savedPrinter = read(h, "hardware.printer", parsePrinterSettings, null);
      applyClipboard();
      loadQueues();
      display.configure(read(h, "display", (v) => v === true, false));
      kitchen.recover(h);
      void apply(h, true).catch(() => undefined); // a falha da porta aparece no estado da balança, não derruba a entrada
      void reader.configure(barcode.reader ?? null).catch(() => undefined);
    },
    /** O cadastro do StarChef foi baixado de novo: equipamento escolhido de lá segue o que mudou. */
    refreshSources(h: Handle) { void apply(h).catch(() => undefined); },
    /** Saiu: solta a porta e para a captura. */
    unload() {
      display.close();
      context = false;
      scale = savedScale = null;
      printer = savedPrinter = null;
      print.configure(null);
      barcode = { clipboard: false, labels: [] };
      applyClipboard();
      void reader.configure(null).catch(() => undefined);
      void manager.configure(null).catch(() => undefined);
    },
    /** Com a janela pronta: antes disso o Windows não lista as filas, e a cozinha local ficaria "fora do alcance". */
    refreshQueues: loadQueues,
    closeDisplay() { display.close(); },
    /** Tela recarregada ou morta: encerra a pesagem e suspende a captura. */
    resetContext() {
      context = false;
      manager.cancelAll();
    },
    async stop() {
      display.close();
      clip?.stop();
      await reader.configure(null);
      await manager.configure(null);
    },
  };
}
