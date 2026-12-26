/**
 * Cola entre a tela, o domínio (`shared/sale.ts`) e o processo principal. Sem regra de negócio aqui.
 * Toda mudança na venda ou nas suspensas é gravada em disco (rascunho) pelo processo principal.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { BARCODE_DEFAULTS, ChannelDedup, gramsFromPrice, parseCode } from "../../../shared/barcode.ts";
import type { CashSummary, Product } from "../../../shared/ipc.ts";
import { brl, parseQty } from "../../../shared/money.ts";
import * as S from "../../../shared/sale.ts";
import { itemUndo, type MakeUndo, popUndo, type Undo } from "../../../shared/undo.ts";

const uid = () => crypto.randomUUID();

export type Feedback = { tone: "info" | "success" | "warning" | "danger"; text: string };
type State = { sale: S.Sale; parked: S.Sale[] };

export function usePdv(canDiscount: boolean) {
  const [state, setState] = useState<State>(() => ({ sale: S.newSale(uid()), parked: [] }));
  const ref = useRef(state); // leitura síncrona: duas bipagens no mesmo frame não se perdem
  const [ready, setReady] = useState(false);
  const [cash, setCash] = useState<CashSummary | null>(null);
  const [pending, setPending] = useState({ pending: 0, blocked: 0 });
  /** Turnos (aberto ou já fechado) com a abertura esperando autorização: o PDV fica bloqueado até autorizar. */
  const [openings, setOpenings] = useState<{ id: string; openedAt: string; current: boolean; kind: "opening" | "closing"; differenceCents: number | null }[]>([]);
  const [feedback, setFeedback] = useState<Feedback>({ tone: "info", text: "Carregando…" });
  const [selected, setSelected] = useState<string | null>(null);
  const finishing = useRef<Promise<string | null> | null>(null);
  const barcode = useRef(BARCODE_DEFAULTS);
  const dedup = useRef(new ChannelDedup());
  /** Esc desfaz: as inversas das últimas ações desta venda (shared/undo.ts). */
  const undos = useRef<Undo[]>([]);

  const say = useCallback((tone: Feedback["tone"], text: string) => setFeedback({ tone, text }), []);

  const refresh = useCallback(async () => {
    const [c, p, d] = await Promise.all([window.starchef.cash.current(), window.starchef.sync.counts(), window.starchef.cash.detail()]);
    if (c.ok) setCash(c.data);
    if (p.ok) setPending(p.data);
    if (d.ok) setOpenings(d.data.history.filter((s) => s.openingPending || s.closingPending).reverse().map((s) => ({ id: s.id, openedAt: s.openedAt, current: s.status === "open", kind: s.closingPending ? "closing" as const : "opening" as const, differenceCents: (s.closingPending ? s.differenceCents : s.openingDifferenceCents) ?? null })));
  }, []);

  /** Troca o estado e grava o rascunho. Falha de gravação é avisada: a venda não pode viver só na memória. */
  const commit = useCallback((next: State) => {
    ref.current = next;
    setState(next);
    void window.starchef.sales.saveDrafts({ current: next.sale, suspended: next.parked }).then(
      (r) => { if (!r.ok) say("danger", `Venda NÃO salva em disco: ${r.error}`); },
      () => say("danger", "Venda NÃO salva em disco: processo principal sem resposta."),
    );
  }, [say]);

  useEffect(() => window.starchef.sync.onChange(() => void refresh()), [refresh]);
  useEffect(() => window.starchef.printer.onError((m) => say("danger", `${m} Ctrl + P reimprime.`)), [say]);

  // Recuperação ao abrir: venda em andamento e suspensas voltam do disco.
  useEffect(() => {
    let alive = true;
    void (async () => {
      const r = await window.starchef.sales.loadDrafts();
      if (!alive) return;
      if (r.ok) {
        const next = { sale: r.data.current ?? S.newSale(uid()), parked: r.data.suspended };
        ref.current = next;
        setState(next);
        say(r.data.current ? "warning" : "info", r.data.current ? "Venda em andamento recuperada." : "Leia um código de barras ou digite para buscar.");
      } else say("danger", r.error);
      const hw = await window.starchef.hardware.settings();
      if (hw.ok) barcode.current = hw.data.barcode;
      await refresh();
      if (alive) setReady(true);
    })();
    return () => { alive = false; };
  }, [refresh, say]);

  /** Executa uma mutação do domínio. Devolve o texto do erro de regra, ou null se aplicou. */
  const apply = useCallback((fn: (s: S.Sale) => S.Sale, ok?: string, undo?: MakeUndo): string | null => {
    try {
      const before = ref.current.sale, after = fn(before);
      commit({ ...ref.current, sale: after });
      const u = undo?.(before, after);
      if (u) undos.current = [...undos.current.slice(-49), u];
      if (ok) say("success", ok);
      return null;
    } catch (e) {
      const error = e instanceof Error ? e.message : "Operação inválida.";
      say("danger", error);
      return error;
    }
  }, [commit, say]);

  /** `options` já escolhidas (ou nenhuma): produto com variação obrigatória passa antes pelo diálogo. */
  const add = useCallback((base: Product, qtyMilli?: number, adjustCents = 0, options: S.ItemOptions | null = null) => {
    const product = options ? { ...base, ...S.configure(base, options) } : base;
    const id = uid();
    const error = apply((s) => {
      const next = S.addItem(s, { productId: product.id, code: product.code || "-", description: product.description, unit: product.unit, unitCents: product.unitCents, qtyMilli, options }, id);
      return adjustCents > 0 ? S.setSurcharge(next, id, adjustCents) : adjustCents < 0 && canDiscount ? S.setDiscount(next, id, -adjustCents) : next;
    },
      `${product.description} adicionado.`, itemUndo);
    if (!error) setSelected(ref.current.sale.lastItemId ?? id); // somou numa linha que já existia: ela fica selecionada
  }, [apply, canDiscount]);

  const find = useCallback(async (code: string): Promise<Product | null | undefined> => {
    const r = await window.starchef.catalog.find(code).catch(() => null);
    if (r?.ok) return r.data;
    say("danger", r ? r.error : "Processo principal sem resposta.");
    return undefined; // erro já avisado
  }, [say]);

  /** Entrada do campo de leitura: `código` ou `qtd*código`. Devolve o produto por peso que precisa de pesagem. */
  const submitCode = useCallback(async (raw: string, channel: "keyboard" | "clipboard" | "serial" = "keyboard"): Promise<{ needsWeight?: Product; needsOptions?: { product: Product; qtyMilli?: number } }> => {
    const text = raw.trim();
    if (!text || !dedup.current.accept(text, channel, performance.now())) return {};
    const parsed = parseCode(text, barcode.current.labels);
    if (parsed.type === "invalid") {
      say("danger", parsed.reason);
      return {};
    }
    if (parsed.type === "label") {
      // O cadastro pode guardar o código com ou sem os zeros que a etiqueta imprime.
      const item = (await find(parsed.productCode)) ?? (await find(parsed.productCode.replace(/^0+(?=\d)/, "")));
      if (!item || item.unit !== "KG") {
        say("warning", item ? `Etiqueta de peso para produto por unidade: ${item.description}` : `Produto da etiqueta não encontrado: ${parsed.productCode}`);
        return {};
      }
      if (item.requiresVariation) {
        say("warning", `${item.description} exige variação: lance pela busca.`);
        return {};
      }
      const byPrice = parsed.priceCents === null ? null : gramsFromPrice(parsed.priceCents, item.unitCents);
      if (parsed.grams !== null) add(item, parsed.grams);
      else if (byPrice) add(item, byPrice.grams, byPrice.adjustCents);
      else say("warning", `Etiqueta de ${item.description} não lançada: o produto está sem preço por quilo no cadastro.`);
      return {};
    }
    const m = /^(\d+(?:[.,]\d{1,3})?)\*(.+)$/.exec(text);
    const product = await find(m ? m[2]! : text);
    if (product === undefined) return {};
    if (!product) {
      say("warning", `Produto não encontrado: ${text}`);
      return {};
    }
    if (product.requiresVariation) return { needsOptions: { product, qtyMilli: m ? parseQty(m[1]!) ?? undefined : undefined } };
    if (product.unit === "KG") return { needsWeight: product };
    const qty = m ? parseQty(m[1]!) : 1000;
    if (qty === null) {
      say("warning", "Quantidade inválida.");
      return {};
    }
    add(product, qty);
    return {};
  }, [add, find, say]);

  /** Esc: desfaz a última ação do escopo. false = nada a desfazer (aí o Esc volta). */
  const undo = useCallback((scope: Undo["scope"]): boolean => {
    try {
      const r = popUndo(undos.current, ref.current.sale, scope);
      if (!r) return false;
      commit({ ...ref.current, sale: r.sale });
      setSelected(r.sale.lastItemId);
      say("info", `${r.label} Esc desfaz o anterior.`);
    } catch (e) {
      say("warning", e instanceof Error ? e.message : "Não deu para desfazer.");
    }
    return true;
  }, [commit, say]);

  /** Guarda a venda (rascunho no F2) e libera o caixa para a próxima. `message`: o aviso no lugar do padrão. */
  /** `id`: só guarda se a venda da tela ainda for esta (o envio aos setores demora; ela pode ter sido concluída). */
  const park = useCallback((message?: string, id?: string) => {
    const { sale, parked } = ref.current;
    if (id && sale.id !== id) return;
    if (sale.items.length === 0) return say("warning", "Não há venda para guardar.");
    if (sale.table) return say("warning", `É a conta da mesa ${sale.table.number}: use Voltar à mesa.`);
    // O rascunho em disco aceita 100: a 101ª faria TODA gravação falhar, e uma queda perderia a venda da vez.
    if (parked.length >= 100) return say("danger", "Já são 100 vendas guardadas neste terminal: conclua ou descarte alguma no F2 antes de guardar outra.");
    commit({ sale: S.newSale(uid()), parked: [...parked, { ...sale, parkedAt: new Date().toISOString() }] });
    setSelected(null);
    say("success", message ?? "Venda guardada. Ctrl + Shift + G retoma.");
  }, [commit, say]);

  const recover = useCallback((id: string) => {
    const { sale, parked } = ref.current;
    if (sale.items.length > 0) return say("warning", "Suspenda ou finalize a venda atual antes de recuperar outra.");
    const found = parked.find((p) => p.id === id);
    if (!found) return;
    const { parkedAt: _, ...back } = found;
    commit({ sale: back, parked: parked.filter((x) => x.id !== id) });
    say("success", "Venda recuperada.");
  }, [commit, say]);

  /** A conta da mesa vem para a venda (pagamento). Só com a venda atual vazia. */
  const adopt = useCallback((s: S.Sale) => {
    if (ref.current.sale.items.length > 0 && ref.current.sale.id !== s.id) return false;
    commit({ ...ref.current, sale: s });
    setSelected(null);
    return true;
  }, [commit]);

  /** Desistiu de cobrar a mesa agora: a venda (com o que mudou aqui) volta para a mesa e o caixa fica livre. */
  const backToTable = useCallback(async () => {
    const s = ref.current.sale;
    if (!s.table) return;
    const r = await window.starchef.tables.giveBack(s).catch(() => ({ ok: false as const, error: "Processo principal sem resposta." }));
    if (!r.ok) return say("warning", r.error);
    commit({ ...ref.current, sale: S.newSale(uid()) });
    setSelected(null);
    say("success", `Mesa ${s.table.number} de volta: continua nas mesas (F3).`);
  }, [commit, say]);

  const discard = useCallback(() => {
    if (ref.current.sale.payments.some((p) => p.tefId)) return say("warning", "Remova antes o pagamento TEF (na tela de pagamento): ele precisa ser desfeito.");
    commit({ ...ref.current, sale: S.newSale(uid()) });
    setSelected(null);
    say("success", "Venda cancelada.");
  }, [commit, say]);

  /** Grava a venda. Em erro a venda continua na tela, intacta. Devolve o erro ou null. */
  /** Enter repetido espera a MESMA resposta: devolver "deu certo" antes dela trocava de tela com a venda ainda aberta. */
  const finish = useCallback((): Promise<string | null> => (finishing.current ??= (async () => {
    try {
      const r = await window.starchef.sales.complete(ref.current.sale);
      if (!r.ok) {
        say("danger", r.error);
        return r.error;
      }
      commit({ ...ref.current, sale: S.newSale(uid()) });
      setSelected(null);
      say("success", `Venda nº ${r.data.number} concluída: ${brl(r.data.totalCents)}${r.data.changeCents ? ` · troco ${brl(r.data.changeCents)}` : ""}.`);
      void refresh();
      return null;
    } catch {
      const error = "Processo principal sem resposta; a venda continua aberta.";
      say("danger", error);
      return error;
    }
  })().finally(() => { finishing.current = null; })), [commit, refresh, say]);

  const setBarcode = useCallback((b: typeof BARCODE_DEFAULTS) => { barcode.current = b; }, []);

  /**
   * Cadastro relido (canal ao vivo, botão, relógio): a venda aberta pega o preço de agora e o operador é avisado do que
   * mudou. Sem isso o StarChef recusava a venda depois ("O total mudou", "não aceita peso").
   */
  const reprice = useCallback(async () => {
    const ids = [...new Set(ref.current.sale.items.filter((i) => !i.cancelled && !i.command && i.productId).map((i) => i.productId!))];
    if (!ids.length) return;
    const found = new Map<string, S.CatalogEntry>();
    for (const id of ids) {
      const r = await window.starchef.catalog.get(id).catch(() => null);
      if (r?.ok) found.set(id, r.data);
    }
    const { sale, changes } = S.reprice(ref.current.sale, (id) => found.get(id));
    if (!changes.length) return;
    if (sale !== ref.current.sale) commit({ ...ref.current, sale });
    say("warning", `Cadastro mudou no StarChef: ${changes.join(" ")}`.slice(0, 400));
  }, [commit, say]);

  /** Reabre as escolhas de um item lançado. */
  const productOf = useCallback(async (item: S.SaleItem): Promise<Product | null> => {
    const r = item.productId ? await window.starchef.catalog.get(item.productId).catch(() => null) : null;
    if (!r?.ok || !r.data) say("warning", "Produto não está mais no catálogo.");
    return r?.ok ? r.data : null;
  }, [say]);

  return { reprice, productOf, setBarcode, sale: state.sale, parked: state.parked, ready, cash, pending, openings, feedback, selected, setSelected, say, refresh, apply, undo, add, submitCode, park, recover, discard, finish, adopt, backToTable };
}
