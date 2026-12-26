# Estrutura do projeto e filas de envio para a nuvem

Como o StarChef Desktop é organizado, como ele funciona sem rede e, principalmente, como o que acontece no caixa chega ao
StarChef (a "nuvem"). Complementa `01-arquitetura.md` (processos e segurança) e `06-integracao.md` (rotas usadas).

> Estado da versão **0.1.17** (18/12/2026). Os arquivos citados são o ponto de partida para quem for mexer.

---

## 1. A ideia em uma frase

**O caixa nunca espera a rede.** Toda operação (venda, abertura de caixa, sangria, lançamento em comanda…) é gravada
primeiro no SQLite deste PC e, **na mesma transação**, vira um evento na fila `sync_outbox`. Um processo em segundo plano
manda esses eventos ao StarChef quando dá. A leitura também é local: catálogo, comandas, mesas, clientes e cupons são
cópias baixadas no login e atualizadas depois.

```mermaid
flowchart LR
  subgraph PC["Este PC (StarChef Desktop)"]
    UI["Tela (React)"] -- IPC --> MAIN["Processo principal"]
    MAIN -- "transação:<br/>operação + evento" --> DB[("SQLite da loja")]
    DB -- "sync_outbox" --> FILA["Fila comercial<br/>(CommercialSync)"]
    DB -- "fiscal_documents" --> FISCAL["Fila fiscal<br/>(FiscalService)"]
  end
  FILA -- "HTTPS /api/v1" --> SC["StarChef (nuvem<br/>ou servidor da loja)"]
  FISCAL -- "HTTP local" --> COM["Comunicador Fiscal<br/>(aberto pelo PDV)"] --> SEFAZ["SEFAZ"]
  SC -- "login, Sincronizar,<br/>canal ao vivo" --> DB
```

---

## 2. Estrutura de pastas

```
src/
  main/                      Processo principal do Electron: tudo que toca disco, rede, impressora, serial e segredos
    index.ts                 Liga tudo: janela, sessão, filas, timers, reenvio automático
    ipc.ts                   Canais da tela ↔ processo principal (caixa, venda, F9…); valida a entrada
    config.ts                Configuração do app (servidor, tema), fora do banco da loja
    backend/                 Conversa com o StarChef
      api.ts                 Cliente HTTP; erros tipados (OfflineError, ApiError, SessionExpired)
      session.ts             Login online/offline (7 dias), troca de loja, cópias baixadas, cofre
      catalog.ts             Catálogo (produtos, preços) guardado
      reference.ts           Estações, formas de pagamento, impressoras, balanças, layout
      realtime.ts            Canal ao vivo (avisa que pedido/comanda/mesa mudou lá)
    database/                SQLite (better-sqlite3 + Drizzle)
      index.ts               Abre o banco de UMA loja; aplica migrações com cópia antes
      migrations.ts          Esquema (tabelas, inclusive sync_outbox e fiscal_documents)
      maintenance.ts         Cópia diária e limpeza (o corpo de evento enviado há 90 dias)
    services/                Regras do negócio; cada operação grava + enfileira na mesma transação
      common.ts              enqueue() (põe o evento na fila), audit(), DomainError
      cash.ts                Abrir/fechar caixa, sangria, suprimento, autorização
      sales.ts               Concluir venda
      commands.ts            Comandas (lançar, cozinha, observação, cancelar item, mesa)
      tableOrders.ts         Pedido de mesa sem comanda
      cancel.ts              Cancelar venda concluída (online, não passa pela fila)
      kitchen.ts, orders.ts, coupons.ts, reports.ts, terminalSync.ts, cloudPrinters.ts
    sync/                    FILA COMERCIAL (esta é a parte principal deste documento)
      commercial.ts          CommercialSync: a passada, as duas pistas, o envio de cada tipo de evento
      body.ts                Corpo da venda (saleBody), Hold / Refused / MissingMethod
      queue.ts               F9 em páginas; mudar venda de caixa; descartar turno morto; o que prende um turno
      schedule.ts            Reenvio automático diário (18:00 por padrão)
    fiscal/                  FILA FISCAL (NFC-e pelo Comunicador Fiscal)
      service.ts             Emitir, consultar, contingência, refazer, cancelar, inutilizar
      documents.ts           Tabela fiscal_documents; põe "fiscal_document.updated" na fila comercial
      communicator.ts        Cliente do Comunicador Fiscal (endereço + token)
      managed.ts             Abre e vigia o Comunicador Fiscal que vem no instalador
      provision.ts           Certificado A1 do StarChef gravado no comunicador (só com gerente)
      kit.ts, ini.ts         Cadastro fiscal baixado e montagem da nota
      redo.ts                "Emitir nota" pedido pela retaguarda (a cada minuto)
      folder.ts, export.ts   Pasta dos XMLs e exportação do mês
    security/
      vault.ts               Cofre do Windows (DPAPI): tokens, senha do restaurante, chave de assinatura
      signing.ts             Assinatura Ed25519 da venda por este terminal
      approval.ts            Prova HMAC da senha do restaurante
    hardware/                Balança, impressora, gaveta, leitor serial, área de transferência, visor
    tef/                     Pagamento integrado
    update/                  Atualização automática e volta de versão
  preload/index.ts           Expõe só window.starchef (contrato em shared/ipc.ts)
  shared/                    TypeScript puro, sem Electron nem React (testável com node --test)
    ipc.ts                   Tipos de tudo que cruza a ponte
    money.ts, sale.ts        Centavos/milésimos inteiros e regras da venda
    quickScale.ts            Máquina da Balança Rápida (peso parado, prazo do cartão, prato retido)
  renderer/src/              Telas (React 19 + Tailwind)
    pdv/                     PDV: PdvPage, Checkout, CashDialog, SyncDialog (F9), FiscalDialog (F8)…
    ui/                      Componentes (Button, Dialog, Table, Tag…)
tests/                       Unitários e de integração (node --test); e2e/ abre o app de verdade
docs/                        Esta documentação
```

---

## 3. Como o app funciona

### 3.1 Banco por loja
Cada combinação **conta + loja** tem o próprio arquivo: `%APPDATA%\…\stores\<conta>\<loja>\starchef.sqlite`
(`main/index.ts: openStore`). Dados de uma loja nunca se misturam com os de outra. A fila, as notas e o caixa vivem nesse
arquivo. Trocar de loja troca de banco, e a fila da loja anterior para até alguém entrar nela de novo.

### 3.2 Sessão
`backend/session.ts`. O primeiro acesso precisa de internet; depois, o login vale **sem rede por 7 dias**.

| Modo | O que significa | Efeito na fila |
|---|---|---|
| `online` | Logado e o StarChef responde | Envia |
| `offline` | Sem rede (ou servidor fora) | Tenta e marca "Sem conexão", com intervalo crescente |
| `expired` | O token venceu | Para tudo com "Entre novamente para enviar"; nada é recusado |

### 3.3 O que é baixado (nuvem → PC)
- **No login** e no botão **Sincronizar**: catálogo, formas de pagamento, estações, impressoras, balanças, cadastro
  fiscal, comandas, mesas, pedidos, clientes e cupons.
- **Canal ao vivo** (`realtime.ts`): o StarChef avisa que um pedido, comanda ou mesa mudou. O PDV baixa de novo, **no
  máximo uma vez a cada 5 s**, e nunca no meio de uma operação.
- Antes de baixar comandas, a fila manda o que foi lançado aqui. Assim a cópia baixada já tem o que este PC lançou.

### 3.4 Relógios do processo principal (`main/index.ts`, `fiscal/index.ts`)

| A cada | O quê |
|---|---|
| logo após cada operação | `push()`: pede uma passada da fila comercial (sem esperar por ela) |
| 10 s | Cozinha da nuvem; carga do login, se ainda não aconteceu |
| 10 s | Confere se o Comunicador Fiscal está de pé |
| 15 s | Passada da fila fiscal |
| 20 s | Passada da fila comercial |
| 1 min | Reenvio automático no horário (`sync/schedule.ts`); "Emitir nota" pedido pela retaguarda; A1 do StarChef (no máximo a cada 15 min por usuário) |
| 5 min | Situação da SEFAZ |
| 1 h | Limpeza e cópia diária do banco |

---

## 4. A fila comercial (`sync_outbox` → StarChef)

### 4.1 Como um evento nasce
Toda operação chama `enqueue()` (`services/common.ts`) **dentro da mesma transação** que grava a operação. Ou as duas
ficam, ou nenhuma fica: não existe venda gravada sem evento, nem evento de venda que não existe.

Colunas principais de `sync_outbox`:

| Coluna | Para que serve |
|---|---|
| `id` | UUID do evento. Também é a `Idempotency-Key` do caixa: reenviar não duplica |
| `seq` | Ordem em que aconteceu (crescente) |
| `event_type` | O tipo (tabela abaixo) |
| `entity_id` | A venda, o caixa, a comanda… a que o evento se refere |
| `operator_id` | Quem fez. Importa: o StarChef grava em nome de quem está autenticado |
| `payload` | O retrato da operação em JSON (a venda inteira, o valor da sangria…) |
| `status` | `pending`, `sending`, `failed`, `blocked`, `sent` |
| `attempts`, `next_attempt_at` | Tentativas e quando tentar de novo |
| `failure_reason` | O motivo mostrado na F9 |
| `priority` | "Enviar agora": maior vai antes |

### 4.2 Tipos de evento

| Evento | Gerado em | Vai para | Pista |
|---|---|---|---|
| `cash.opened` | Abrir caixa (F6) | `POST /cash-register/open/` | caixa |
| `cash.withdrawal` / `cash.supply` | Sangria / suprimento | `POST /cash-register/{id}/withdrawal\|supply/` | caixa |
| `cash.closed` | Fechar caixa | `POST /cash-register/{id}/close/` | caixa |
| `cash.approval` | Divergência autorizada com a senha do restaurante | `POST /cash-register/{id}/approve/` (prova HMAC, nunca a senha) | caixa |
| `sale.completed` | Concluir venda | `POST /orders/submit/` (pedido + itens + recebimentos + nota, assinado) | pedidos |
| `fiscal_document.updated` | A nota mudou de situação | `POST /invoices/register/` (XML ou a recusa) | pedidos |
| `command.items` | Lançar em comanda (também a pesagem da Balança Rápida) | `POST /commands/{id}/items/`; pesagem de balança do StarChef: `POST /scales/{id}/checkout-command/` (403/404/405 lá: volta ao item por quilo) | pedidos |
| `command.kitchen` | Mandar comanda à cozinha | `POST /commands/{id}/send-to-kitchen/` | pedidos |
| `command.note` | Observação no item | `PATCH /commands/{id}/items/{item}/note/` | pedidos |
| `command.void` | Cancelar item da comanda | `DELETE /commands/{id}/items/{item}/void/` | pedidos |
| `command.link` / `command.transfer` | Comanda na mesa / troca de mesa | `POST /commands/{id}/link-table/`, `/tables/{id}/transfer-commands/` | pedidos |
| `table.order` / `table.void` / `table.release` | Pedido de mesa sem comanda | `POST /orders/submit/`, `DELETE …/void/`, `POST /orders/{id}/cancel/` | pedidos |

Fica **fora** da fila (só online): cancelar venda concluída (`services/cancel.ts`), cobrar comanda, cadastro de cliente
e de impressora. Essas operações pedem rede na hora e dizem o motivo se não houver.

Venda deste terminal cancelada direto no StarChef (é o caminho da loja sem senha do restaurante e sem "cancelar sem
senha"): a leitura dos pedidos (`services/orders.ts`, `settleCancelled`, a cada carga e no F2) a marca cancelada aqui
também, auditada como "cancelada no StarChef", e a rede da loja reabre os itens de comanda que ela tinha cobrado. Sem
isso a gaveta esperada e o relatório do caixa seguiriam contando o dinheiro devolvido.

Se o pedido foi cancelado lá enquanto a NFC-e ainda estava na fila daqui (pendente ou em contingência), o StarChef não
tinha nota para cancelar. Quando ela sai autorizada, a conferência de cada minuto (`fiscal/orphans.ts`) pergunta ao
StarChef: nota já cancelada lá, só anota aqui; senão este terminal cancela na SEFAZ e, se a nota chegou a ser registrada
lá, registra o cancelamento. Recusa da SEFAZ (prazo vencido) não é repetida: fica na nota e na auditoria, para o contador.

Sangria e suprimento numa loja sem senha do restaurante vão pela fila e ficam esperando o gerente aprovar no StarChef,
que no fechamento só conta os aprovados: a tela de fechar o caixa avisa quantos deste turno foram feitos assim.

### 4.3 Estados de um evento

```mermaid
stateDiagram-v2
  [*] --> pending: enqueue() na transação
  pending --> sending: passada da fila
  sending --> sent: StarChef aceitou
  sending --> pending: Hold (espera outra operação, 20 s)<br/>ou sessão vencida / 401 / 429
  sending --> failed: sem rede ou erro 5xx<br/>(intervalo crescente)
  failed --> sending: próximo intervalo
  sending --> blocked: StarChef recusou (4xx)<br/>ou Refused
  blocked --> pending: Reenviar, Reenviar tudo, Refazer,<br/>Enviar agora, reenvio automático
  blocked --> sent: Descartar (só os casos permitidos)
  sent --> [*]
```

Regra de ouro: **recusa do StarChef nunca é repetida sozinha.** Ela fica `blocked` com o motivo, até alguém resolver
(ou até o reenvio automático do horário, se estiver ligado). Falta de rede, ao contrário, é repetida sempre.

### 4.4 Quando a fila anda
- Logo depois de cada operação (`thenPush` em `ipc.ts`).
- A cada 20 s (`pushNow` em `main/index.ts`).
- F9 › **Enviar agora**, botão **Sincronizar**, e quando a conexão volta.
- Reenvio automático do horário (seção 4.10).

`CommercialSync.run()` nunca roda duas vezes ao mesmo tempo: se for chamada no meio de uma passada, marca `again` e roda
mais uma vez no fim.

### 4.5 Uma passada (`CommercialSync.pass`)
1. **Confere aberturas e fechamentos pendentes de aprovação** (`checkOpenings`): se o gerente aprovou no StarChef, libera
   aqui mesmo sem nada na fila.
2. **Escolhe até 200 eventos** `pending`, `failed` ou `sending` cujo `next_attempt_at` já passou, em ordem de
   `priority DESC, seq`. Só entram:
   - os do **operador logado** (o StarChef grava a venda e o caixa em nome de quem está autenticado);
   - os de **comanda e mesa**, de qualquer operador (não mexem em dinheiro, e travariam a cobrança);
   - a **venda de um turno já fechado aqui**, de qualquer operador, se o PC sabe assinar (seção 4.8).
3. **Separa em duas pistas que andam juntas**:
   - **caixa** (`cash.*`): em ordem estrita. Abertura antes de sangria, antes de fechamento;
   - **pedidos** (vendas, notas, comandas, mesas): sem ordem entre si, mas cada evento confere o que depende dele.
   Uma não trava a outra: venda recusada não segura o fechamento, e caixa esperando aprovação não segura as notas.
4. **Até 4 rodadas**: se uma pista andou, quem esperava por ela (Hold) tenta de novo na mesma passada, em vez de esperar
   20 s. Exemplo: a venda espera a abertura; a abertura vai; a venda vai na rodada seguinte.
5. Se veio o lote cheio (200) e algo andou, emenda outra passada já.

### 4.6 O resultado de cada tentativa (`CommercialSync.lane`)

| O que aconteceu | Estado | Próxima tentativa | Para a pista? |
|---|---|---|---|
| Aceito | `sent` | — | não |
| `Hold` (depende de outra operação) | `pending`, com o motivo | 20 s (ou na próxima rodada) | não |
| `Refused` ou `ApiError` 4xx | `blocked`, com o motivo, e vai para a auditoria | só por ação de alguém | não |
| Sem rede (`OfflineError` status 0) | `failed` | 5 s × 2ⁿ, até 5 min | **sim**: o resto também não iria |
| Erro 5xx do servidor | `failed` | 5 s × 2ⁿ, até 5 min | não: é desta operação, segue com as outras |
| Sessão vencida | `pending` "Entre novamente para enviar." | 30 s | sim |
| 401 / 429 | `pending` | 60 s | sim |
| Erro inesperado no código | `failed` "Falha inesperada ao enviar." | 5 s × 2ⁿ | não |

`Hold` não gasta tentativa: não é erro, só espera.

### 4.7 Dependências: quem espera quem (Hold)

| Evento | Espera |
|---|---|
| Qualquer operação de caixa e venda | O caixa ter `remote_id` (a abertura chegou lá). Abertura recusada: vira recusa com o motivo, em vez de esperar calado |
| Venda | Os lançamentos e cancelamentos das comandas que ela cobra; o pedido de mesa que ela fecha |
| Fechamento de caixa | As operações **do mesmo operador** naquele turno; os cancelamentos de item feitos com o caixa aberto |
| Abertura de caixa | O turno anterior da mesma estação terminar lá. A F9 diz o que prende ele (`turnBlocker`) |
| Autorização | A operação que ela autoriza ter chegado |
| Cancelamento de item (comanda ou mesa) | A abertura do caixa do turno dele (o "cancelar sem senha" só vale com caixa aberto lá) |
| Cozinha / observação / vínculo de comanda | Os lançamentos daquela comanda |
| Nota (`fiscal_document.updated`) | A venda dela ter chegado. Venda recusada: espera ela ser refeita |

### 4.8 A venda (`sale.completed`)
Montada por `saleBody()` (`sync/body.ts`) e enviada por `CommercialSync.sale()`:
- **UUIDs daqui**: o pedido, cada item e cada recebimento levam o id gerado no PC. Reenviar a mesma venda nunca duplica.
- **Assinatura do terminal** (`security/signing.ts`): uma chave Ed25519 por instalação, guardada no cofre do Windows,
  assina os campos que mudam valor e forma da venda. Com ela, o StarChef aceita a venda **como o caixa a concluiu**:
  desconto liberado aqui, cupom que lá esgotou, preço que mudou no caminho. Sem cofre, vai sem assinatura e lá valem as
  regras de sempre.
- **Nota junto**: se a nota já está pronta, o XML vai no mesmo envio; se foi recusada, vai a situação. Um envio, uma resposta.
- **Forma de pagamento apagada ou recriada lá**: baixa as formas de novo e tenta **uma** vez com o id de agora.
- **Desconto com senha do restaurante**: a senha vai junto (do cofre) e é apagada depois do envio.
- **Total diferente lá** (venda assinada): a venda existe e está paga. Fica registrado na auditoria, não vira "Recusada".

**Turno já fechado** (desde a 0.1.15; com outro operador desde a 0.1.17):
- A venda vai **no turno em que foi feita**, mesmo que ele já tenha fechado aqui e lá. O StarChef refaz o esperado e a
  diferença daquele turno; o caixa de agora não muda.
- Vai com **quem estiver logado**, mesmo que seja outro operador. A assinatura prova que ela foi feita neste terminal, e
  o StarChef (3.2.20+) a põe no turno do dono, em nome dele, registrando quem enviou. Antes ela ficava presa até aquele
  operador entrar de novo.
- O StarChef não aceitou no turno dela:
  - **venda do operador logado**: vai sozinha no caixa aberto (`moveToOpenCash`);
  - **venda de outro operador**: fica `blocked` pedindo para atualizar o StarChef, com o botão **Enviar no caixa aberto**.
    Não muda de gaveta sem alguém decidir.
- Turno que **nunca existiu lá** (abertura recusada): o Reenviar manda direto no caixa aberto (`moveIfStale`).

O que ainda espera o operador dono: o **fechamento** e a **abertura** do caixa dele. Eles não são assinados.

### 4.9 O caixa
- **Abertura** (`openRemote`): 409 "já existe caixa aberto" é investigado. Se é o próprio caixa (resposta perdida,
  reinstalação), adota; se é o turno anterior desta estação ainda terminando, espera (Hold) dizendo o que prende ele.
- **Abertura ou fechamento com diferença**: lá espera gerente (`pending_manager_approval`). Aqui o PDV pede a
  autorização com a senha do restaurante, e o evento `cash.approval` leva a prova.
- **Caixa cancelado ou liberado à força lá** depois de este terminal abrir (`revive`): abre outro lá, com o mesmo troco,
  e o que falta vai nele. A autorização da abertura vale de novo.
- **Idempotência**: abertura, sangria, suprimento e fechamento levam `Idempotency-Key` = id do evento.

### 4.10 O que o operador pode fazer (F9 › Envio ao StarChef)

| Ação | Faz |
|---|---|
| **Reenviar** | Volta uma recusada ou sem conexão para a fila. Venda de turno que nunca existiu lá vai no caixa aberto |
| **Reenviar tudo** | Todas as recusadas, sem conexão e esperando voltam à fila, da mais antiga para a mais nova |
| **Refazer** | Venda recusada porque o produto mudou lá: refaz com o cadastro de agora, mantendo o valor cobrado (a diferença vira desconto ou acréscimo) |
| **Enviar agora** | Fura a vez na pista dela. Não pula dependência |
| **Enviar no caixa aberto** | Venda recusada de um turno fechado vai no turno aberto agora, em nome de quem está nele |
| **Descartar** | Só lançamento de comanda recusado (não existe lá) ou operação de caixa de um turno que nunca existiu lá |
| **Reenviar sozinho todo dia às…** | Reenvio automático (18:00 por padrão, desligado). Uma vez por dia; PDV fechado no horário: reenvia ao abrir, no mesmo dia. O mesmo horário vale para o "Refazer sozinho" das notas (F8) |

Tudo isso fica na auditoria (`audit_logs`) com o operador.

### 4.11 Retenção
Nada de venda, caixa, nota ou auditoria é apagado. Do evento **enviado há mais de 90 dias**, só o `payload` é esvaziado
(`maintenance.ts: prune`), e só quando não há nada pendente nem caixa aberto antes dele. A linha fica, porque o
cancelamento pergunta "esta venda já foi enviada?".

---

## 5. A fila fiscal (NFC-e)

Independente da comercial. Vale quando este PDV emite a nota ("Emitir pelo Comunicador local" ligado na F8); senão a
venda vai paga e o StarChef emite na nuvem.

- A venda cria uma linha em `fiscal_documents` com **número e série reservados** e o retrato fiscal (`snapshot`):
  mudança posterior no cadastro não altera a nota.
- `FiscalService.process` roda a cada 15 s (e logo depois de cada venda) e fala com o **Comunicador Fiscal**.
  Intervalo entre tentativas: 15 s × 2ⁿ, até 10 min.
- O comunicador vem no instalador (`resources/comunicador`) e o PDV o abre como processo filho
  (`fiscal/managed.ts`): gera token e chave do cofre no `.env` de `%APPDATA%\...\comunicador`, prende em `127.0.0.1`,
  porta 8031 ou a próxima livre, reabre se cair (até 5 vezes por minuto) e fecha junto com o PDV. Quem prefere um
  comunicador instalado à parte escolhe "Outro" em F8 e informa endereço e token.
- O A1 vem do StarChef (`fiscal/provision.ts`): com um gerente logado, o PDV pede
  `GET /fiscal/config/{id}/desktop-certificate/?tenho=<sha256>` e, se mudou, grava no comunicador por
  `/v1/config/emitente`. O PDV guarda só a impressão digital e a validade, nunca o arquivo nem a senha.
- Situações: `pending` → `sending` → `authorized`. Também `contingency` (emitida offline, transmitir em até 24 h),
  `uncertain` (sem resposta: **consulta antes de reenviar**, para não emitir duas vezes), `rejected`, `blocked`, `cancelled`.
- Cada mudança de situação põe um `fiscal_document.updated` na **fila comercial**. É por ele que o StarChef recebe o XML
  autorizado, ou a recusa, para a retaguarda ver o erro (seção 4.2).
- **Refazer** / **Refazer todas** (F8 › Nota fiscal › Com erro): baixa o cadastro de agora e refaz a recusada ou
  bloqueada **no mesmo número**. Pode ser automático, no horário do reenvio.
- **Emitir nota pedido pela retaguarda** (`fiscal/redo.ts`): a cada minuto, com rede, o PDV pergunta se o StarChef
  pediu para refazer uma nota dele, e refaz.

---

## 6. Outras filas menores
- **Cozinha** (`kitchen_jobs`, `hardware/`): cupons de cozinha impressos aqui e, se ligado, os da fila de impressão do
  StarChef (cada cupom é reservado antes, então pode haver mais de um terminal).
- **XMLs na pasta** (`fiscal/folder.ts`): espelho das notas numa pasta escolhida. Pasta fora do ar: tenta no próximo ciclo.
- **TEF** (`tef/`): transações do pagamento integrado.

---

## 6b. Configurações do restaurante no PDV

Baixadas no login e no Sincronizar (`GET /restaurants/{id}/` e `GET /pdv/config/`, em `backend/reference.ts` e
`backend/session.ts`) e guardadas na loja: valem sem rede. Campo ausente (StarChef antigo ou perfil sem acesso ao
cadastro) vale o comportamento anterior, nunca um palpite.

| No StarChef | Campo | No PDV |
|---|---|---|
| Taxa de serviço (%) | `default_service_fee_percent` | Taxa da venda; a venda é recusada se a taxa mudou com ela aberta |
| Exigir caixa aberto | `require_open_cash_register` | Sempre exigido aqui (a venda e o número fiscal nascem no turno) |
| Troco em cartão, PIX e voucher | `allow_change_on_non_cash` | Ligado: o excedente vira troco da gaveta; nunca na cobrança integrada (TEF). Conferido também ao gravar a venda |
| Margem do fechamento | `cash_closing_tolerance` | Diferença até a margem fecha sem autorização |
| IP server local / Só nuvem | `ip_server_local`, `somente_nuvem` | O StarChef manda o IP vazio quando é só nuvem |
| Comandas por mesa | `max_commands_per_table` | Conferido aqui antes de abrir comanda na mesa |
| Carência e prazo para cancelar item | `cancellation_grace_seconds`, `item_cancel_window_seconds` | Aplicados pelo StarChef: cancelar item de comanda é feito com rede e volta com o motivo |
| Cancelar sem senha | `cancel_without_password` | Sem senha; motivo sempre pedido |
| Layout do PDV | `pdv_layout` | Restaurante (cartões) ou mercado (leitor e lista) |
| Recibo automático | `auto_print_receipt` | Recibo ao concluir, quando não há NFC-e |
| Perguntar antes do DANFE | `ask_print_danfe` | "Imprimir a NFC-e?" ao concluir |
| Emissão da NFC-e | `nfce_emission_mode` | Com a nota emitida neste PDV: `always` reserva o número na venda; `on_print` só no "sim" da pergunta "Emitir e imprimir a NFC-e?" (o "não" imprime o recibo e deixa a venda sem nota); `never` só pelo botão Nota fiscal do pedido ou pelo "Emitir nota" da retaguarda (`fiscal/redo.ts`), sempre emissão normal (`issueNow`). A venda vai com `nota_no_terminal` mesmo sem nota ainda: a nuvem nunca emite a dela. Com a nota na nuvem, quem aplica é o StarChef |
| Comprovante de cancelamento | `print_cancellation_receipt` | O StarChef monta e este PDV imprime |
| Código do operador (garçom) | `require_operator_code` | Só no app do garçom |
| Balança Rápida | `quick_scale_command_timeout_seconds`, `quick_scale_stability_seconds` | Prazo do cartão (10 a 600 s, padrão 45) e tempo de peso parado (1 a 30 s, padrão 3). Ver 6c |

## 6c. Balança Rápida (self-service por quilo)

F8 › Mais › **Balança Rápida** (`renderer/src/pdv/QuickScalePage.tsx`). O cliente põe o prato; com o peso parado pelo
tempo da loja, a tela pede o cartão; lido no prazo, o prato entra na comanda e a etiqueta com o número da comanda sai na
impressora deste PC. As regras são as do PDV antigo e estão em `shared/quickScale.ts` (testadas sem balança nem tela):

- só peso **parado** e acima de 5 g vira pesagem; o preço do kg congela nessa hora;
- um prazo só para o cartão; passou, a pesagem é descartada e o prato é pesado de novo;
- cada pesagem tem um UUID; o id do item é o que o StarChef dá ao prato (`uuid5` dele, `pesagem_por_uuid.py` lá,
  `weighingItemId` aqui). Assim a venda que cobra o prato, o cancelamento e a cozinha citam o item que existe lá, e a mesma
  pesagem lançada duas vezes não cria dois itens;
- o prato lançado que continua na balança (até 10 g de diferença) **não** é cobrado do próximo cartão; sai quando o peso
  volta a zero, muda, ou o operador toca em "É outro prato: pesar".

O lançamento (`main/services/quickScale.ts: weighInto`) acha a comanda como o F4 (com a cópia guardada, vale sem rede) e
grava `command.items` com o item e a pesagem (`weighing: {scale, code, grams, tareGrams}`) na mesma transação da
auditoria `scale.weighing`. Cancelar, mandar à cozinha, a F9 e a cópia da comanda funcionam como para qualquer item.
No envio, balança escolhida do StarChef (`source` da balança deste PC) vai como pesagem da balança
(`checkout-command`, com `print: false`: a etiqueta já saiu aqui); balança só deste PC vai como item por quilo.
O produto por quilo vem do cadastro da balança no StarChef (`product`); sem ele, a tela pede para escolher.

## 6d. Rede da loja entre os PDVs (`main/lan/`, doc 10 seção 8, Entrega 6)

Sem internet, cada caixa via só o próprio lançamento: o prato pesado na Balança Rápida de um PC não aparecia na comanda
aberta em outro, e o outro podia cobrá-la sem ele. A rede da loja resolve a **visibilidade**; o fechamento distribuído
(cobrar sem internet em qualquer caixa com garantia de cobrança única) é a Entrega 7, ainda não feita.

| Peça | O que faz |
|---|---|
| `channel.ts` | Canal entre dois caixas: aperto de mão com a chave da rede de cada um (Ed25519, `lan.identity` no cofre; não é a chave das vendas) e chaves de sessão X25519 + HKDF; quadros AES-256-GCM. |
| `peers.ts` | Quem pode conversar: os terminais ativos desta loja em `/pdv-terminals/` com `lan_public_key` (o relatório do terminal manda a chave e o endereço). Guardado na loja (`settings` `lan.peers`) para valer sem internet. |
| `store.ts` | Tabela `lan_events`: cada `command.items`/`command.void` da fila de cada caixa vira um evento assinado pela origem, com estado `local` → `cloud` / `removed`. Cursor por origem (`rev`). |
| `node.ts` | TCP 47815 (ou a próxima livre), aviso assinado por UDP broadcast a cada 15 s (endereço novo), troca de eventos ("want" com os cursores, lotes de 200) e repasse aos outros conectados. |
| `index.ts` | Liga o nó da loja aberta, baixa a lista de colegas a cada 15 min com internet, `lan:status` para a F9. Só no app instalado (em desenvolvimento, com `STARCHEF_REDE=1`). |

Na comanda (`services/commands.ts`): o item de outro caixa aparece com "No PDV 01"; o cancelado em outro caixa some. Se
algum item de outro caixa ainda não está na cópia deste (`lanHold`), a comanda não é cobrada aqui, com o motivo — e a
venda que tentasse é recusada ao gravar (`sales.ts`). A fila do StarChef não muda: cada caixa envia o que é dele.

Firewall: o instalador para todos os usuários cria a regra "StarChef Desktop - rede da loja" (redes privadas e de
domínio, só o executável). Instalado só para o usuário, o Windows pergunta na primeira vez.

### 6e. Fechamento da comanda na loja, sem internet (`lan/closing.ts`, `lan/group.ts`; Entrega 7)

Cada vez *k* de cada comanda tem duas decisões do grupo, cada uma um Paxos de uma decisão só com maioria dos membros
(este caixa e os colegas da lista), sem líder: `res:<comanda>:<k>` (quem cobra, a tentativa e os itens) e
`out:<comanda>:<k>` (paga: a venda; ou liberada). O estado de quem promete/aceita fica em `lan_paxos` (durável).

- Item só conta quando a maioria o aceitou (`lan_events.acked`). Quem prometeu um fechamento da comanda não aceita
  lançamento novo nela até ele terminar (a cerca); promessa abandonada expira em 60 s. Quem cobra junta os aceitos que a
  maioria da promessa conhece: nenhum item confirmado fica de fora. O que chegou durante a cobrança vai para a próxima vez
  (a tela marca "Conferir").
- Sem internet e com colegas na loja, a comanda só é cobrada com a reserva ("Reservar para cobrar"). Reservada aqui:
  cobra o que entrou na reserva. Em outro caixa: nada ("Liberar (o outro caixa não responde)", só gerente). Com 2 de 3
  caixas, cobra; sozinho, não. Com internet, quem coordena é o StarChef, como antes.
- A venda: os lançamentos de colegas que ela cobra e que o StarChef ainda não tem entram na fila ANTES dela,
  repassados (`command.items` com `delegated`: origem, evento assinado pela chave da rede da origem). O StarChef confere a
  assinatura e grava com o autor original; quando a origem mandar o dela, é o mesmo id e não duplica. O "paga" vai ao
  grupo logo depois (`lan.paying`, repetido até a maioria aprender).
- Pagamento de resultado desconhecido não libera a comanda por tempo: só "Liberar comanda" (o próprio caixa) ou o gerente.
- Durabilidade: promessa e aceite são gravados (SQLite com `synchronous=FULL`) antes da resposta sair, e queda de
  energia não os apaga. O que o consenso não aguenta é um caixa voltar no tempo NO MEIO de uma cobrança: restaurar um
  backup do banco da loja num PC enquanto há comanda reservada pode fazer ele esquecer uma promessa. Restaure com as
  comandas sem reserva (F9 › Rede da loja, todos conectados e nada em cobrança). O número das operações de cada caixa
  na rede nunca volta atrás (`store.ts` › `next`), então lançamento feito depois da restauração não some.
- A venda de comanda também reserva no grupo antes de gravar, com ou sem internet (automático, quando a maioria está
  ao alcance; `lan/index.ts` › `beforeSale`). Com internet, para o "paga" chegar aos colegas: senão um deles, ficando sem
  internet depois, cobraria de novo do próximo cliente do cartão. Sem internet, para quem perdeu a internet entre abrir
  a comanda e concluir o pagamento não precisar voltar e tocar em Reservar. Venda que não grava desfaz a reserva
  automática.
- Com internet e um item que só um colega tem (a Balança Rápida sem internet, por exemplo), a comanda também pede a
  reserva: o caixa leva o item ao StarChef junto com a venda (repassado, como acima). O aviso diz quem lançou: o
  lançamento na rede leva o nome do operador (`by`, dentro do evento assinado), e a tela mostra "lançado por Maria em
  PDV 02". A comanda aberta e travada pela rede relê sozinha a cada aviso dos colegas, e o aviso some quando o item chega.
- Reservar junta antes o que este caixa acabou de lançar (`node.capture()`), para o próprio lançamento não ficar fora
  da reserva. Um colega desconhecido que bate na porta faz a lista de colegas ser baixada de novo em até 1 min (em vez
  de 15).
- Fechada pela nuvem por outro caminho (app do garçom, web, PDV sem a rede): o caixa com internet que lê a comanda e
  não acha um item que a rede sabia estar no StarChef antes da leitura avisa o grupo (evento "void" assinado,
  `store.ts` › `cloudClosed`/`publishCloudClosed`); o item sai do aberto em todos os caixas.

## 7. Para quem for mexer

**Novo tipo de evento na fila comercial:**
1. Gere com `enqueue()` **dentro da transação** da operação, com `operatorId`.
2. Inclua o tipo em `SUPPORTED` (`sync/commercial.ts`). Fora dela o evento nunca sai.
3. Trate o envio em `send()`. Decida a pista: só `cash.*` vai na pista do caixa.
4. Reenvio tem de ser seguro: use o UUID daqui ou o `Idempotency-Key` = `row.id`.
5. Diga o que ele espera com `Hold` (com um motivo que o operador entenda) e quando é recusa com `Refused`.
6. Dê nome na F9: o mapa `TYPE` em `renderer/src/pdv/SyncDialog.tsx`.
7. Teste em `tests/sync.test.ts` (o `rig()` simula o StarChef; `rig(true)` assina as vendas).

**Testes:** `npm run typecheck`, `npm test` (unitários e integração) e `npm run test:e2e` (abre o app). Os que falam
com StarChef, SEFAZ ou equipamento de verdade estão em `tests/e2e/*real*` e em `07-testes-manuais.md`.
