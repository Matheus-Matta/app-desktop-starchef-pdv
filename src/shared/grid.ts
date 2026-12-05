/**
 * O produto em destaque na grade da venda (layout restaurante), andado pelas setas — a mesma regra do `pdv_desktop` do
 * StarChef (`destaque_da_grade.dart`). ← → andam um, ↑ ↓ uma linha inteira. As bordas seguram: no fim da grade o
 * destaque fica no último, em vez de pular para o primeiro sem o caixa ver.
 */
export type GridArrow = "left" | "right" | "up" | "down";

/** O índice do próximo destaque; `null` com a grade vazia. Sem destaque ainda, qualquer seta começa no primeiro. */
export function moveHighlight(current: number | null, total: number, columns: number, arrow: GridArrow): number | null {
  if (total <= 0) return null;
  if (current === null || current < 0 || current >= total) return 0;
  const cols = Math.max(1, Math.floor(columns));
  const step = arrow === "left" ? -1 : arrow === "right" ? 1 : arrow === "up" ? -cols : cols;
  const next = current + step;
  if (next < 0 || next >= total) return arrow === "up" || arrow === "down" ? current : Math.min(total - 1, Math.max(0, next));
  return next;
}

export const ARROWS: Record<string, GridArrow> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
