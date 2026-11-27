# Integração com o StarChef (contratos usados)

| O quê | Rota |
|---|---|
| Sessão | `auth/login`, `auth/refresh`, `auth/logout` |
| Cadastros | `menu/products`, `cash-stations`, `payments/methods`, `printers`, `scales`, `fiscal/config`, `fiscal/profiles` |
| Caixa | `cash-register/open`, `/{id}/withdrawal`, `/supply`, `/close` (Idempotency-Key) |
| Venda | `orders/submit/` com UUIDs daqui: reenviar não duplica. Comandas em `commands` + `command_items`; cozinha em `kitchen` |
| Entrega | `orders/submit/` com cliente e depois `PATCH orders/{id}/` com o endereço |
| Nota pronta e cancelamento dela | `invoices/register/` (`xml`, `cancelamento` ou `recusa`) |
| Cancelar venda | `auth/authorize-admin/` e `orders/{id}/cancel/` |
| Comandas e mesas (cobrar só online; lançar também pela fila, com UUID) | `commands/*`, `tables/*`, `customers/` |
| Fila de impressão | `print-jobs/`, `/{id}/claim/`, `/mark-printed/` |

Regras: recusa do servidor bloqueia a operação com o motivo (F9) e não é repetida sozinha; falta de rede é repetida com intervalo crescente.
