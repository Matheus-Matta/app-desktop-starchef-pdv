/**
 * Contrato de um TEF (cartão, voucher e PIX integrados). Nenhum fornecedor está instalado: `installed` é null e o PDV
 * segue com lançamento manual. Para integrar um, crie um arquivo que implemente `TefProvider` e devolva-o em `installed`.
 *
 * Regras que o provedor precisa respeitar:
 * - `id` é nosso e único por cobrança: repetir a mesma cobrança com o mesmo id nunca cobra duas vezes;
 * - "não sei" é `unknown`, nunca `declined`: o serviço consulta antes de decidir;
 * - `confirm` e `undo` são idempotentes e lançam erro se não houver certeza de que foram aceitos.
 */
export type TefMethod = "pix" | "credit" | "debit" | "voucher";
export type TefCharge = { id: string; method: TefMethod; amountCents: number };
export type TefApproval = { nsu: string; authorization: string; /** Bandeira, código tBand da nota. */ brand: string; /** CNPJ da credenciadora (só dígitos). */ acquirerCnpj: string; receipt: string };
export type TefResult = { status: "approved"; approval: TefApproval } | { status: "declined"; message: string } | { status: "unknown"; message: string };

export interface TefProvider {
  readonly name: string;
  readonly methods: readonly TefMethod[];
  /** Cobra. `message` é o texto do pinpad para a tela; `signal` é o operador desistindo. */
  charge(c: TefCharge, message: (text: string) => void, signal: AbortSignal): Promise<TefResult>;
  /** Situação de uma cobrança cuja resposta se perdeu. `declined` = comprovadamente não foi cobrada. */
  query(c: TefCharge): Promise<TefResult>;
  /** A venda foi gravada: efetiva a cobrança. */
  confirm(c: TefCharge): Promise<void>;
  /** A venda não aconteceu: desfaz a cobrança. */
  undo(c: TefCharge): Promise<void>;
}

/** O fornecedor deste terminal. */
export const installed = (): TefProvider | null => null;
