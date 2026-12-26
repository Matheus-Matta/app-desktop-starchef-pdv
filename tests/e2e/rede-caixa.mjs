// Um caixa da loja num processo só dele (usado por rede-processos.e2e.mjs): banco em disco, rede TCP e fechamento de verdade.
import { open } from "../../src/main/database/index.ts";
import { identityFrom } from "../../src/main/lan/channel.ts";
import * as C from "../../src/main/lan/closing.ts";
import { StoreGroup } from "../../src/main/lan/group.ts";
import { LanNode } from "../../src/main/lan/node.ts";
import { enqueue } from "../../src/main/services/common.ts";

const { id, pem, db, port, peers } = JSON.parse(process.argv[2]);
const h = open(db), me = identityFrom(id, pem);
const node = new LanNode({ me, h, peers: () => peers, port, loopbackOnly: true });
await node.start();
const group = new StoreGroup(node, h);
const setting = (k) => h.raw.prepare("SELECT value v FROM settings WHERE key=?").get(k)?.v;

const run = {
  status: () => node.status().filter((p) => p.connected).length,
  launch: ({ cmd, item }) => {
    enqueue(h.db, { eventType: "command.items", entityType: "command", entityId: cmd, operatorId: "o", payload: { item: { id: item, productId: "p", description: item, unit: "UN", qtyMilli: 1000, unitCents: 100, note: "" } } });
    node.capture();
  },
  acked: ({ item }) => h.raw.prepare("SELECT acked a FROM lan_events WHERE item=? AND type='items'").get(item)?.a === 1,
  reserve: async ({ cmd }) => { const r = await group.reserve(cmd); return r.ok ? { slot: r.slot, items: r.items.map((e) => e.item) } : { refused: r.reason }; },
  // o já vendido aqui não entra noutra venda daqui (no programa: chargedHere, em services/commands.ts);
  // a venda gravada e o "paga" anotado na mesma transação, como services/sales.ts; o grupo fica sabendo depois (retryPaid)
  pay: ({ cmd, slot, sale, items: asked }) => h.raw.transaction(() => {
    const sold = new Set(run.sales().flatMap((s) => s.items)), items = asked.filter((i) => !sold.has(i));
    if (!items.length) return;
    h.raw.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,'')").run(`venda:${sale}`, JSON.stringify(items));
    C.rememberPaying(h, { command: cmd, slot, sale, items, at: new Date().toISOString() });
  })(),
  paid: () => void group.settle(),
  release: ({ cmd }) => group.release(cmd, id, false),
  sales: () => h.raw.prepare("SELECT key k, value v FROM settings WHERE key LIKE 'venda:%'").all().map((r) => ({ sale: r.k.slice(6), items: JSON.parse(r.v) })),
  state: () => ({ decided: h.raw.prepare("SELECT key k, decided d FROM lan_paxos WHERE decided IS NOT NULL").all(), conflicts: Number(setting("lan.conflicts") ?? 0), paying: JSON.parse(setting("lan.paying") ?? "[]").length }),
};
process.on("message", async ({ n, op, arg }) => {
  try { process.send({ n, r: (await run[op](arg ?? {})) ?? null }); } catch (e) { process.send({ n, e: e.message }); }
});
process.on("disconnect", () => process.exit(0));
process.send({ ready: true });
