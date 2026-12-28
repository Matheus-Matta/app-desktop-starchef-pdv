/**
 * "Linhas da comanda" editadas pelo PDV, como no PDV antigo (`features/commands/.../linhas_da_comanda_dialog.dart`):
 * o que a comanda da pesagem da Balança Rápida imprime abaixo do peso para o atendente marcar à mão. A lista é do
 * RESTAURANTE (`Restaurant.linhas_da_comanda`), não do terminal: todas as balanças da casa imprimem o mesmo papel. Por
 * isso salvar precisa do StarChef; imprimir continua sem internet, com a cópia guardada aqui (`Reference.commandLines`).
 */
import type { CommandLine } from "../../shared/ipc.ts";
import { commandLinesOf } from "../backend/reference.ts";
import { type Ctx, online } from "./commands.ts";
import { DomainError } from "./common.ts";

/** Os mesmos tetos do StarChef (`MAXIMO_DE_LINHAS`, `MAXIMO_DO_TITULO`). */
export const MAX_LINES = 20;
export const MAX_TITLE = 40;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** As em branco saem SEMPRE no fim do papel; a tela mostra igual. */
export const printOrder = (lines: CommandLine[]): CommandLine[] => [...lines.filter((l) => l.kind !== "blank"), ...lines.filter((l) => l.kind === "blank")];

/** Confere aqui o que o StarChef recusaria (400), para o erro sair em português antes da rede. */
export function commandLinesBody(raw: unknown): { linhas_da_comanda: Record<string, string>[] } {
  if (!Array.isArray(raw)) throw new DomainError("Lista de linhas inválida.");
  if (raw.length > MAX_LINES) throw new DomainError(`A comanda aceita no máximo ${MAX_LINES} linhas.`);
  const lines: CommandLine[] = raw.map((l: unknown) => {
    const x = (l ?? {}) as Record<string, unknown>;
    if (x.kind === "blank") return { kind: "blank" };
    if (x.kind === "text") {
      const name = typeof x.name === "string" ? x.name.replace(/\s+/g, " ").trim() : "";
      if (!name || name.length > MAX_TITLE) throw new DomainError(`O título da linha precisa ter de 1 a ${MAX_TITLE} caracteres.`);
      return { kind: "text", name };
    }
    if (x.kind === "product" && typeof x.productId === "string" && UUID.test(x.productId)) return { kind: "product", productId: x.productId.toLowerCase() };
    throw new DomainError("Cada linha é um produto, um título ou uma linha em branco.");
  });
  return {
    linhas_da_comanda: printOrder(lines).map((l): Record<string, string> => (l.kind === "blank" ? { tipo: "branco" } : l.kind === "text" ? { tipo: "texto", nome: l.name } : { tipo: "produto", produto: l.productId })),
  };
}

/** A lista de agora, do StarChef (outro PDV ou o painel pode ter mudado), e os produtos do catálogo para escolher. */
export async function loadCommandLines(c: Ctx): Promise<{ lines: CommandLine[]; products: { id: string; name: string }[] }> {
  const store = (await online(c.api.request("GET", `/restaurants/${c.restaurantId}/`))) as Record<string, unknown>;
  const products = c.h.raw.prepare("SELECT id, name FROM products ORDER BY name COLLATE NOCASE LIMIT 2000").all() as { id: string; name: string }[];
  return { lines: printOrder(commandLinesOf(store.linhas_da_comanda)), products };
}

/** Grava no restaurante e devolve como o StarChef guardou (ele normaliza). Quem chama atualiza a cópia daqui. */
export async function saveCommandLines(c: Ctx, raw: unknown): Promise<CommandLine[]> {
  const body = commandLinesBody(raw);
  const saved = (await online(c.api.request("PATCH", `/restaurants/${c.restaurantId}/`, body))) as Record<string, unknown> | null;
  return printOrder(commandLinesOf(saved?.linhas_da_comanda ?? body.linhas_da_comanda));
}
