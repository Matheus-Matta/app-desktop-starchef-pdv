/**
 * Catálogo de atalhos (o mesmo formato do `pdv_desktop` do StarChef). Fonte única: a tecla que o roteador escuta, a etiqueta
 * do botão e a linha da ajuda saem do MESMO objeto.
 *
 * O MAPA: F1 a F8 levam às páginas, cada uma com a SUA tecla; F9 envio, F10 caixa, F11 tela cheia, F12 ajuda. Na venda, Enter
 * vai ao pagamento; + e − mudam a quantidade; Delete tira o item. Tab leva à busca. Ctrl é para gesto; Ctrl + Shift, para o
 * que não pode sair por engano. A "/" e as letras soltas NÃO são atalho: o leitor digita o código como teclas.
 */
export type Screen = "order" | "products" | "orders" | "commands" | "customers" | "payment" | "cash" | "settings";

export const SCREEN: Record<Screen, { label: string; codes: string }> = {
  order: { label: "Venda", codes: "Procura o produto pelo código de barras e depois pelo código interno, e lança na venda." },
  products: { label: "Produtos", codes: "Localiza o produto na lista, sem lançar." },
  orders: { label: "Pedidos", codes: "O leitor escreve na busca." },
  commands: { label: "Comandas e mesas", codes: "Abre o cartão lido; com a comanda aberta, lança o produto nela." },
  customers: { label: "Clientes", codes: "Códigos são ignorados." },
  payment: { label: "Pagamento", codes: "Códigos são ignorados." },
  cash: { label: "Caixa", codes: "Códigos são ignorados." },
  settings: { label: "Mais", codes: "Códigos são ignorados, menos no teste do leitor." },
};

export type ActionId =
  | "go-sale" | "go-orders" | "go-tables" | "go-commands" | "go-customers" | "go-cash" | "go-products" | "go-settings"
  | "notifications" | "cash-center" | "toggle-full-screen" | "help" | "back" | "focus-search" | "find-product" | "refresh"
  | "payment" | "send-to-kitchen" | "print-receipt" | "new-sale" | "pick-command" | "read-clipboard" | "confirm"
  | "discount" | "surcharge" | "sale-customer" | "quantity" | "item-options" | "document" | "park" | "recover"
  | "move-selection-up" | "move-selection-down" | "increase-quantity" | "decrease-quantity" | "remove-item"
  | "category-next" | "category-previous" | "payment-key-help" | "payment-direct" | "next-payment-method" | "previous-payment-method"
  | "coupon" | "service-fee" | "quick-value" | "grid-move" | "add-highlighted" | "command-pay";

export type Trigger = { key: string; control?: boolean; shift?: boolean; alt?: boolean; label?: string };
export type Shortcut = {
  id: ActionId; label: string; description: string; trigger: Trigger; group: string;
  /** Vazio = vale em todas. */
  screens?: Screen[];
  /** Exige item na venda. */
  requiresOrder?: boolean;
  /** Apaga, cobra ou imprime: não dispara duas vezes em 400 ms. */
  guardsRepeat?: boolean;
  /** Tratada fora do roteador; aparece na ajuda. */
  documentedOnly?: boolean;
  /** Vale com o cursor num campo. */
  insideTextField?: boolean;
};

const order: Screen[] = ["order"], payment: Screen[] = ["payment"];
const ctrl = (key: string, shift = false): Trigger => ({ key, control: true, shift, label: key.toUpperCase() });

export const SHORTCUTS: Shortcut[] = [
  { id: "go-sale", label: "Venda", description: "Abre a venda em andamento.", trigger: { key: "F1" }, group: "Páginas" },
  { id: "go-orders", label: "Pedidos", description: "Pedidos da loja e vendas deste terminal: ver, reimprimir e cancelar.", trigger: { key: "F2" }, group: "Páginas" },
  { id: "go-tables", label: "Mesas", description: "Abre as mesas da loja.", trigger: { key: "F3" }, group: "Páginas" },
  { id: "go-commands", label: "Comandas", description: "Abre as comandas: consultar, lançar e cobrar.", trigger: { key: "F4" }, group: "Páginas" },
  { id: "go-customers", label: "Clientes", description: "Lista de clientes da loja: buscar, ver detalhes e editar. No pagamento, escolhe o cliente da venda.", trigger: { key: "F5" }, group: "Páginas" },
  { id: "go-cash", label: "Caixa", description: "Página do caixa: turno, gaveta, sangria, suprimento e fechamento (Alt + 1, 2, 3).", trigger: { key: "F6" }, group: "Páginas" },
  { id: "go-products", label: "Produtos", description: "Lista de produtos, só para consulta.", trigger: { key: "F7" }, group: "Páginas" },
  { id: "go-settings", label: "Mais", description: "Equipamentos, nota fiscal, cozinha, envio e relatório.", trigger: { key: "F8" }, group: "Páginas" },

  { id: "notifications", label: "Envio e pendências", description: "Abre e fecha a lista do que falta enviar e do que foi recusado.", trigger: { key: "F9" }, group: "Sistema" },
  { id: "cash-center", label: "Central do caixa", description: "Abre sangria, suprimento, abertura e fechamento do caixa.", trigger: { key: "F10" }, group: "Sistema" },
  { id: "toggle-full-screen", label: "Tela cheia", description: "Alterna entre janela e tela cheia, em qualquer tela.", trigger: { key: "F11" }, documentedOnly: true, group: "Sistema" },
  { id: "help", label: "Ajuda e atalhos", description: "Abre esta página, com os atalhos da tela atual e do sistema.", trigger: { key: "F12" }, group: "Sistema" },
  { id: "back", label: "Voltar / fechar", description: "Fecha o diálogo aberto. No pagamento, desfaz o último lançamento (pagamento, cupom, CPF, desconto, taxa) e, sem nada a desfazer, volta para a venda. Na venda, limpa o campo e depois tira o último item passado.", trigger: { key: "Escape", label: "Esc" }, insideTextField: true, group: "Sistema" },
  { id: "focus-search", label: "Focar a busca", description: "Leva o cursor para a busca da página; já nela, tira o cursor.", trigger: { key: "Tab" }, insideTextField: true, group: "Sistema" },
  { id: "find-product", label: "Buscar produto", description: "Na venda, abre a busca por nome; nas outras telas, leva à busca da página.", trigger: ctrl("f"), group: "Sistema" },
  { id: "refresh", label: "Sincronizar terminal", description: "Envia o que está na fila e baixa de novo tudo o que o PDV usa com e sem internet: produtos, impressoras, balanças, comandas, mesas, pedidos e clientes. Também é o botão Sincronizar ao lado da leitura.", trigger: ctrl("r"), guardsRepeat: true, group: "Sistema" },

  { id: "payment", label: "Ir para pagamento", description: "Abre o fechamento da venda. Com um código digitado no campo, o Enter lança o produto.", trigger: { key: "Enter" }, screens: order, requiresOrder: true, guardsRepeat: true, group: "Venda" },
  { id: "send-to-kitchen", label: "Enviar para os setores", description: "Na venda, imprime nas impressoras de cada setor o que ainda não foi enviado. Na comanda aberta, confirma os itens lançados e manda para produção.", trigger: ctrl("e"), guardsRepeat: true, group: "Venda" },
  { id: "print-receipt", label: "Imprimir recibo", description: "Imprime o pedido aberto; nas outras telas, reimprime a última venda.", trigger: ctrl("p"), guardsRepeat: true, group: "Venda" },
  { id: "new-sale", label: "Nova venda", description: "Começa uma venda. Com itens lançados, pede confirmação para descartar.", trigger: ctrl("n"), guardsRepeat: true, group: "Venda" },
  { id: "pick-command", label: "Informar comanda", description: "Abre as comandas para digitar o número à mão.", trigger: ctrl("i"), group: "Venda" },
  { id: "surcharge", label: "Acréscimo no item", description: "Acréscimo em reais no item selecionado.", trigger: ctrl("d", true), screens: order, requiresOrder: true, group: "Venda" },
  { id: "discount", label: "Desconto no item", description: "Desconto em reais no item selecionado. Exige permissão. No pagamento, antes de lançar os recebimentos.", trigger: ctrl("d"), screens: ["order", "payment"], requiresOrder: true, group: "Venda" },
  { id: "sale-customer", label: "Cliente da venda", description: "Escolhe ou cadastra o cliente da venda (balcão, retirada ou entrega).", trigger: ctrl("k"), screens: ["order", "payment"], group: "Venda" },
  { id: "document", label: "CPF/CNPJ na nota", description: "Informa o documento do consumidor.", trigger: ctrl("u"), screens: ["order", "payment"], group: "Venda" },
  { id: "recover", label: "Retomar venda guardada", description: "Abre a lista das vendas guardadas neste terminal.", trigger: ctrl("g", true), screens: order, group: "Venda" },
  { id: "park", label: "Guardar venda", description: "Guarda a venda para terminar depois.", trigger: ctrl("g"), screens: order, requiresOrder: true, guardsRepeat: true, group: "Venda" },

  { id: "read-clipboard", label: "Ler área de transferência", description: "Interpreta o texto copiado como se viesse do leitor. Ctrl + V continua colando.", trigger: ctrl("v", true), screens: ["order", "products"], guardsRepeat: true, group: "Leitura de código" },

  { id: "move-selection-down", label: "Próximo item", description: "Seleciona o item seguinte da venda. No layout mercado vale também sem o Shift.", trigger: { key: "ArrowDown", shift: true, label: "Seta ↓" }, screens: order, requiresOrder: true, insideTextField: true, group: "Itens da venda" },
  { id: "move-selection-up", label: "Item anterior", description: "Seleciona o item anterior da venda. No layout mercado vale também sem o Shift.", trigger: { key: "ArrowUp", shift: true, label: "Seta ↑" }, screens: order, requiresOrder: true, insideTextField: true, group: "Itens da venda" },
  { id: "increase-quantity", label: "Aumentar quantidade", description: "Soma 1 ao item selecionado (também no teclado numérico).", trigger: { key: "+" }, screens: order, requiresOrder: true, group: "Itens da venda" },
  { id: "decrease-quantity", label: "Diminuir quantidade", description: "Subtrai 1 do item selecionado. Chegando a zero, pede para cancelar o item.", trigger: { key: "-" }, screens: order, requiresOrder: true, group: "Itens da venda" },
  { id: "quantity", label: "Digitar quantidade ou peso", description: "Abre a quantidade do item selecionado.", trigger: ctrl("q"), screens: order, requiresOrder: true, group: "Itens da venda" },
  { id: "item-options", label: "Variação, adicionais e observação", description: "Reabre as escolhas do item selecionado.", trigger: ctrl("o"), screens: order, requiresOrder: true, group: "Itens da venda" },
  { id: "remove-item", label: "Cancelar item", description: "Cancela o item selecionado da venda aberta: pede só o motivo, sem senha.", trigger: { key: "Delete" }, screens: order, requiresOrder: true, guardsRepeat: true, group: "Itens da venda" },

  // Layout restaurante (grade de produtos na venda): tratadas na própria tela, antes do roteador.
  { id: "grid-move", label: "Andar pela grade", description: "Layout restaurante: ← → andam um produto, ↑ ↓ uma linha. Shift + ↑ ↓ escolhe o item da venda.", trigger: { key: "ArrowRight", label: "Setas" }, screens: order, documentedOnly: true, group: "Grade de produtos" },
  { id: "add-highlighted", label: "Lançar o destacado", description: "Layout restaurante: lança o produto destacado pelas setas (com o campo vazio). Enter com um nome lança o primeiro achado.", trigger: { key: " ", label: "Espaço" }, screens: order, documentedOnly: true, group: "Grade de produtos" },
  { id: "command-pay", label: "Ir para pagamento", description: "Na comanda aberta, com o campo do produto vazio: leva os itens marcados para a venda e abre o pagamento. Com um código digitado, o Enter lança o produto.", trigger: { key: "Enter" }, screens: ["commands"], documentedOnly: true, group: "Comandas" },

  { id: "category-next", label: "Próxima categoria", description: "Ctrl apertado e solto sozinho: a categoria seguinte (também na grade da venda, no layout restaurante).", trigger: { key: "Control", label: "Ctrl" }, screens: ["products", "order"], documentedOnly: true, group: "Produtos" },
  { id: "category-previous", label: "Categoria anterior", description: "Shift apertado e solto sozinho: a categoria anterior (também na grade da venda, no layout restaurante).", trigger: { key: "Shift" }, screens: ["products", "order"], documentedOnly: true, group: "Produtos" },

  { id: "confirm", label: "Confirmar", description: "Registra o recebimento digitado. Já pago por inteiro, conclui a venda.", trigger: { key: "Enter" }, screens: payment, guardsRepeat: true, group: "Pagamento" },
  { id: "payment-key-help", label: "Digitar o valor", description: "Os números digitam o valor; Backspace apaga o último e Delete zera. Num outro campo, o número é do campo.", trigger: { key: "0", label: "0–9" }, screens: payment, documentedOnly: true, group: "Pagamento" },
  { id: "next-payment-method", label: "Próxima forma de pagamento", description: "Seleciona a forma seguinte, mesmo com o cursor no valor.", trigger: { key: "ArrowDown", label: "Seta ↓" }, screens: payment, insideTextField: true, group: "Pagamento" },
  { id: "previous-payment-method", label: "Forma de pagamento anterior", description: "Seleciona a forma anterior, mesmo com o cursor no valor.", trigger: { key: "ArrowUp", label: "Seta ↑" }, screens: payment, insideTextField: true, group: "Pagamento" },
  { id: "payment-direct", label: "Escolher a forma direto", description: "1 dinheiro, 2 PIX, 3 crédito, 4 débito, 5 voucher (só as que o StarChef do restaurante tem).", trigger: { key: "1", alt: true, label: "1–5" }, screens: payment, documentedOnly: true, group: "Pagamento" },
  { id: "coupon", label: "Cupom de desconto", description: "Leva o cursor ao código do cupom; Enter aplica. Antes de lançar os recebimentos.", trigger: ctrl("b"), screens: payment, insideTextField: true, group: "Pagamento" },
  { id: "service-fee", label: "Taxa de serviço", description: "Inclui ou retira a taxa de serviço da venda (só com taxa na venda e antes dos recebimentos).", trigger: ctrl("t"), screens: payment, insideTextField: true, group: "Pagamento" },
  { id: "quick-value", label: "Valor rápido", description: "Os botões de valor: 1 é o valor exato, os outros as notas acima dele. Registra na forma escolhida.", trigger: { key: "1", control: true, label: "1–4" }, screens: payment, documentedOnly: true, group: "Pagamento" },
];

export const keysLabel = (t: Trigger) => [t.control && "Ctrl", t.shift && "Shift", t.alt && "Alt", t.label ?? t.key].filter(Boolean).join(" + ");
export const appliesTo = (s: Shortcut, screen: Screen) => !s.screens || s.screens.includes(screen);

/** A tecla da ação, para a etiqueta do botão. */
export function keyOf(id: ActionId, screen?: Screen): string {
  const s = SHORTCUTS.find((x) => x.id === id && (!screen || appliesTo(x, screen)));
  return s ? keysLabel(s.trigger) : "";
}

type Keys = { key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };
const same = (t: Trigger, e: Keys) => (e.key.length === 1 ? e.key.toLowerCase() : e.key) === t.key && e.ctrlKey === !!t.control && e.altKey === !!t.alt && (!t.shift || e.shiftKey);

/** O primeiro atalho do catálogo que casa. As setas da venda valem com e sem Shift. */
export function resolve(e: Keys, screen: Screen): Shortcut | null {
  const found = SHORTCUTS.find((s) => !s.documentedOnly && appliesTo(s, screen) && same(s.trigger, e));
  if (found) return found;
  if (screen === "order" && !e.ctrlKey && !e.altKey) return SHORTCUTS.find((s) => s.screens === order && s.trigger.key === e.key && e.key.startsWith("Arrow")) ?? null;
  return null;
}

/** `grid`: a grade de produtos do layout restaurante está na venda (Ctrl / Shift soltos trocam a categoria). */
export type Context = { screen: Screen; hasTextFocus: boolean; hasModal: boolean; hasOrder: boolean; grid?: boolean };
/** Diálogo aberto: o teclado é dele. Campo focado: só tecla de função, Ctrl/Alt e o que declara valer em campo. */
export function enabled(s: Shortcut, c: Context): boolean {
  if (c.hasModal || (s.requiresOrder && !c.hasOrder)) return false;
  return !c.hasTextFocus || !!s.insideTextField || /^F\d+$/.test(s.trigger.key) || !!s.trigger.control || !!s.trigger.alt;
}
