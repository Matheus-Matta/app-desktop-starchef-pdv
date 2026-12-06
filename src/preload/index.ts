/** Ponte segura: só estas funções ficam visíveis em `window.starchef`. */
import { contextBridge, ipcRenderer } from "electron";

import type { StarchefBridge } from "../shared/ipc.ts";

function on<T>(channel: string, fn: (data: T) => void): () => void {
  const listener = (_e: unknown, data: T) => fn(data);
  ipcRenderer.on(channel, listener);
  return () => void ipcRenderer.removeListener(channel, listener);
}

const bridge: StarchefBridge = {
  app: {
    version: () => ipcRenderer.invoke("app:version"),
    toggleFullscreen: () => ipcRenderer.invoke("app:fullscreen"),
    quit: () => ipcRenderer.invoke("app:quit"),
  },
  config: {
    get: () => ipcRenderer.invoke("config:get"),
    set: (patch) => ipcRenderer.invoke("config:set", patch),
  },
  session: {
    current: () => ipcRenderer.invoke("session:current"),
    login: (username, password) => ipcRenderer.invoke("session:login", username, password),
    choose: (id) => ipcRenderer.invoke("session:choose", id),
    logout: () => ipcRenderer.invoke("session:logout"),
    onChange: (fn) => on("session:change", fn),
  },
  catalog: {
    find: (code) => ipcRenderer.invoke("catalog:find", code),
    get: (id) => ipcRenderer.invoke("catalog:get", id),
    search: (text) => ipcRenderer.invoke("catalog:search", text),
    list: (q) => ipcRenderer.invoke("catalog:list", q),
    sync: () => ipcRenderer.invoke("catalog:sync"),
    syncAll: () => ipcRenderer.invoke("terminal:sync"),
    editLoad: (id) => ipcRenderer.invoke("catalog:edit-load", id),
    update: (id, input) => ipcRenderer.invoke("catalog:update", id, input),
  },
  sales: {
    loadDrafts: () => ipcRenderer.invoke("sales:load-drafts"),
    saveDrafts: (drafts) => ipcRenderer.invoke("sales:save-drafts", drafts),
    complete: (sale) => ipcRenderer.invoke("sales:complete", sale),
    recent: () => ipcRenderer.invoke("sales:recent"),
    detail: (id) => ipcRenderer.invoke("sales:detail", id),
    cancel: (input) => ipcRenderer.invoke("sales:cancel", input),
    discarded: (saleId, reason, grant) => ipcRenderer.invoke("sales:discarded", saleId, reason, grant),
    itemCancel: (grant) => ipcRenderer.invoke("sales:item-cancel", grant),
  },
  approval: {
    verify: (password, purpose, detail) => ipcRenderer.invoke("approval:verify", password, purpose, detail),
  },
  cash: {
    current: () => ipcRenderer.invoke("cash:current"),
    detail: () => ipcRenderer.invoke("cash:detail"),
    stations: () => ipcRenderer.invoke("cash:stations"),
    open: (openingCents, stationId) => ipcRenderer.invoke("cash:open", openingCents, stationId),
    movement: (kind, amountCents, reason) => ipcRenderer.invoke("cash:movement", kind, amountCents, reason),
    close: (countedCents) => ipcRenderer.invoke("cash:close", countedCents),
    movementApproved: (kind, amountCents, reason, approval) => ipcRenderer.invoke("cash:movement", kind, amountCents, reason, approval),
    approve: (kind, sessionId, grant, justification) => ipcRenderer.invoke("cash:approve", kind, sessionId, grant, justification),
    print: (doc, id) => ipcRenderer.invoke("cash:print", doc, id),
  },
  commands: {
    list: (input) => ipcRenderer.invoke("commands:list", input),
    find: (code) => ipcRenderer.invoke("commands:find", code),
    items: (id) => ipcRenderer.invoke("commands:items", id),
    launch: (id, input) => ipcRenderer.invoke("commands:launch", id, input),
    kitchen: (id) => ipcRenderer.invoke("commands:kitchen", id),
    voidItem: (id, itemId, input) => ipcRenderer.invoke("commands:void", id, itemId, input),
    editNote: (id, itemId, note) => ipcRenderer.invoke("commands:note", id, itemId, note),
    tables: () => ipcRenderer.invoke("commands:tables"),
    linkTable: (id, tableId) => ipcRenderer.invoke("commands:link-table", id, tableId),
    transferTable: (from, to) => ipcRenderer.invoke("commands:transfer-table", from, to),
  },
  tables: {
    open: (id) => ipcRenderer.invoke("tables:open", id),
    launch: (id, input) => ipcRenderer.invoke("tables:launch", id, input),
    guests: (id, n) => ipcRenderer.invoke("tables:guests", id, n),
    note: (id, itemId, note) => ipcRenderer.invoke("tables:note", id, itemId, note),
    voidItem: (id, itemId, input) => ipcRenderer.invoke("tables:void", id, itemId, input),
    kitchen: (id) => ipcRenderer.invoke("tables:kitchen", id),
    take: (id) => ipcRenderer.invoke("tables:take", id),
    giveBack: (sale) => ipcRenderer.invoke("tables:give-back", sale),
    release: (id) => ipcRenderer.invoke("tables:release", id),
  },
  customers: {
    list: (input) => ipcRenderer.invoke("customers:list", input),
    create: (input) => ipcRenderer.invoke("customers:create", input),
    get: (id) => ipcRenderer.invoke("customers:get", id),
    update: (id, input) => ipcRenderer.invoke("customers:update", id, input),
  },
  coupons: {
    suggest: (text) => ipcRenderer.invoke("coupons:suggest", text),
    check: (code, sale) => ipcRenderer.invoke("coupons:check", code, sale),
  },
  kitchen: {
    info: () => ipcRenderer.invoke("kitchen:info"),
    save: (s) => ipcRenderer.invoke("kitchen:save", s),
    reprint: (id) => ipcRenderer.invoke("kitchen:reprint", id),
    sendSale: (sale) => ipcRenderer.invoke("kitchen:send-sale", sale),
  },
  orders: {
    list: (input) => ipcRenderer.invoke("orders:list", input),
    get: (id) => ipcRenderer.invoke("orders:get", id),
    onChange: (fn) => on("orders:change", fn),
  },
  display: {
    info: () => ipcRenderer.invoke("display:info"),
    save: (enabled) => ipcRenderer.invoke("display:save", enabled),
    show: (s) => ipcRenderer.invoke("display:show", s),
  },
  update: {
    state: () => ipcRenderer.invoke("update:state"),
    install: () => ipcRenderer.invoke("update:install"),
    check: () => ipcRenderer.invoke("update:check"),
    skip: () => ipcRenderer.invoke("update:skip"),
    onChange: (fn) => on("update:change", fn),
  },
  reports: { get: (input) => ipcRenderer.invoke("reports:get", input) },
  tef: {
    info: () => ipcRenderer.invoke("tef:info"),
    charge: (input) => ipcRenderer.invoke("tef:charge", input),
    abort: () => ipcRenderer.invoke("tef:abort"),
    undo: (id) => ipcRenderer.invoke("tef:undo", id),
    onMessage: (fn) => on("tef:message", fn),
  },
  fiscal: {
    info: (deep) => ipcRenderer.invoke("fiscal:info", deep === true),
    contingency: (saleId) => ipcRenderer.invoke("fiscal:contingency", saleId),
    pickCertificate: () => ipcRenderer.invoke("fiscal:pick"),
    save: (setup) => ipcRenderer.invoke("fiscal:save", setup),
    connect: (input) => ipcRenderer.invoke("fiscal:connect", input),
    xmlFolder: (input) => ipcRenderer.invoke("fiscal:xml-folder", input ?? {}),
    retry: (id) => ipcRenderer.invoke("fiscal:retry", id),
    voids: () => ipcRenderer.invoke("fiscal:voids"),
    voidNumbers: (input) => ipcRenderer.invoke("fiscal:void", input),
    exportXml: (month) => ipcRenderer.invoke("fiscal:export", month),
    onChange: (fn) => on("fiscal:change", fn),
  },
  hardware: {
    settings: () => ipcRenderer.invoke("hardware:settings"),
    save: (s) => ipcRenderer.invoke("hardware:save", s),
    ports: () => ipcRenderer.invoke("hardware:ports"),
    reference: () => ipcRenderer.invoke("hardware:reference"),
  },
  printer: {
    queues: () => ipcRenderer.invoke("printer:queues"),
    cloud: () => ipcRenderer.invoke("printer:cloud"),
    saveCloud: (p) => ipcRenderer.invoke("printer:save-cloud", p),
    test: (p) => ipcRenderer.invoke("printer:test", p),
    drawer: (p) => ipcRenderer.invoke("printer:drawer", p),
    reprint: (saleId) => ipcRenderer.invoke("printer:reprint", saleId),
    receipt: (saleId) => ipcRenderer.invoke("printer:receipt", saleId),
    note: (saleId) => ipcRenderer.invoke("printer:note", saleId),
    askedNote: (docId) => ipcRenderer.invoke("printer:asked-note", docId),
    declinedNote: (docId) => ipcRenderer.invoke("printer:declined-note", docId),
    onAskNote: (fn) => on("printer:ask-note", fn),
    onError: (fn) => on("printer:error", fn),
  },
  scale: {
    status: () => ipcRenderer.invoke("scale:status"),
    start: (owner) => ipcRenderer.invoke("scale:start", owner),
    request: (id) => ipcRenderer.invoke("scale:request", id),
    confirm: (id) => ipcRenderer.invoke("scale:confirm", id),
    cancel: (id) => ipcRenderer.invoke("scale:cancel", id),
    onWeigh: (fn) => on("scale:weigh", fn),
    onLink: (fn) => on("scale:link", fn),
  },
  barcode: {
    setContext: (active) => ipcRenderer.invoke("barcode:context", active),
    readClipboard: () => ipcRenderer.invoke("barcode:read-clipboard"),
    onClipboard: (fn) => on("barcode:clipboard", fn),
    onSerial: (fn) => on("barcode:serial", fn),
    onBlocked: (fn) => on("barcode:blocked", fn),
  },
  sync: {
    counts: () => ipcRenderer.invoke("sync:counts"),
    list: () => ipcRenderer.invoke("sync:list"),
    retry: (id) => ipcRenderer.invoke("sync:retry", id),
    prioritize: (id) => ipcRenderer.invoke("sync:prioritize", id),
    redo: (id) => ipcRenderer.invoke("sync:redo", id),
    discard: (id) => ipcRenderer.invoke("sync:discard", id),
    now: () => ipcRenderer.invoke("sync:now"),
    onChange: (fn) => on("sync:change", fn),
  },
};

contextBridge.exposeInMainWorld("starchef", bridge);
