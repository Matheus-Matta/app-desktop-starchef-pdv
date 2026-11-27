/** Trilho de páginas (esquerda), no desenho do STARRP. A tecla de cada uma vem do catálogo de atalhos. */
import { type ActionId, keyOf } from "../lib/pdvShortcuts.ts";
import { cx } from "../ui";

export type RailAction = "sale" | "products" | "orders" | "tables" | "commands" | "service" | "cash" | "more" | "exit";

const ITEMS: { action: RailAction; label: string; icon: string; id?: ActionId }[] = [
  { action: "sale", label: "Venda", icon: "pi pi-th-large", id: "go-sale" },
  { action: "products", label: "Produtos", icon: "pi pi-box", id: "go-products" },
  { action: "orders", label: "Pedidos", icon: "pi pi-inbox", id: "go-orders" },
  { action: "tables", label: "Mesas", icon: "pi pi-table", id: "go-tables" },
  { action: "commands", label: "Comandas", icon: "pi pi-book", id: "go-commands" },
  { action: "service", label: "Clientes", icon: "pi pi-user", id: "go-customers" },
  { action: "cash", label: "Caixa", icon: "pi pi-wallet", id: "go-cash" },
  { action: "more", label: "Mais", icon: "pi pi-cog", id: "go-settings" },
  { action: "exit", label: "Sair", icon: "pi pi-sign-out" },
];

export default function Rail({ active, onSelect }: { active: RailAction | null; onSelect: (a: RailAction) => void }) {
  return (
    <nav aria-label="Páginas do PDV" className="flex w-[72px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-nav-line bg-nav px-1.5 py-2 short:gap-0.5 short:py-1">
      {ITEMS.map((item) => {
        const key = item.id ? keyOf(item.id) : "";
        return (
          <button key={item.action} type="button" tabIndex={-1} aria-current={active === item.action ? "page" : undefined} title={key ? `${item.label} (${key})` : item.label} onClick={() => onSelect(item.action)}
            className={cx("relative flex shrink-0 flex-col items-center gap-1 rounded-lg px-0.5 pt-2.5 pb-2 text-[11px] font-semibold transition-colors short:gap-0.5 short:pt-2 short:pb-1",
              item.action === "more" && "mt-auto",
              active === item.action ? "bg-nav-active text-nav-active-text" : "text-nav-muted hover:bg-nav-hover hover:text-nav-strong")}>
            {active === item.action && <span className="absolute top-2.5 bottom-2.5 -left-1.5 w-[3px] rounded-r bg-secondary" />}
            <kbd className="absolute top-[3px] right-1 font-mono text-[8.5px] opacity-80">{key}</kbd>
            <i className={cx(item.icon, "text-[18px]")} />
            <span>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
