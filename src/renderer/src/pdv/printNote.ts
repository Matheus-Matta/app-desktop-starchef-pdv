/**
 * Botão "Nota fiscal (NFC-e)" dos pedidos: sempre disponível na venda deste terminal. Venda sem nota nenhuma (a loja
 * emite ao confirmar a impressão, ou nunca sozinha): emite agora, normal. Com nota que não dá para imprimir (bloqueada,
 * recusada, na fila), a NFC-e sai em contingência na hora e o DANFE é impresso em seguida.
 */
import type { Result, SaleSummary } from "../../../shared/ipc.ts";

const gone = () => ({ ok: false as const, error: "Processo principal sem resposta." });

export const hasPrintableNote = (sale: SaleSummary | undefined) => sale?.note === "authorized" || sale?.note === "contingency";

/** Dica do botão: o que ele vai fazer com esta venda. */
export function noteTitle(sale: SaleSummary | undefined): string | undefined {
  if (!sale) return "Venda de outro terminal: imprima pelo StarChef";
  if (sale.cancelled) return "Venda cancelada";
  if (sale.note === null) return "Sem NFC-e: emite agora e imprime quando ficar pronta";
  return hasPrintableNote(sale) ? undefined : "Sem NFC-e para imprimir: emite em contingência e imprime";
}

export async function printNote(sale: SaleSummary): Promise<Result<string>> {
  // Venda que nasceu sem nota (loja que emite ao confirmar a impressão, ou nunca sozinha): emissão normal, não
  // contingência; o DANFE sai sozinho quando a nota ficar pronta.
  if (sale.note === null) {
    const d = await window.starchef.fiscal.issue(sale.id).catch(gone);
    if (!d.ok) return d;
    const p = await window.starchef.printer.askedNote(d.data).catch(gone);
    if (!p.ok) return { ok: false, error: `NFC-e emitida, mas não vai imprimir: ${p.error}` };
    return { ok: true, data: p.data ? "NFC-e enviada à impressora." : "NFC-e emitida: sai na impressora assim que ficar pronta." };
  }
  const issue = !hasPrintableNote(sale);
  if (issue) {
    const r = await window.starchef.fiscal.contingency(sale.id).catch(gone);
    if (!r.ok) return r;
  }
  const p = await window.starchef.printer.note(sale.id).catch(gone);
  if (!p.ok) return issue ? { ok: false, error: `NFC-e emitida em contingência, mas não imprimiu: ${p.error}` } : p;
  return { ok: true, data: issue ? "NFC-e emitida em contingência e enviada à impressora." : "NFC-e enviada à impressora." };
}
