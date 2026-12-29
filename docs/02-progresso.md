# Progresso por fase

Pendências que dependem do dono do projeto: `08-pendencias.md`.

Legenda: ✅ feito e validado · 🟡 parcial · ⬜ não iniciado. Nada é marcado ✅ sem validação.

## Fase 1 — Análise e fundação
- ✅ Análise dos 3 repositórios → `00-diagnostico.md`
- ✅ Electron + React 19 + TS + Vite + Tailwind 4, tokens e tema do STARRP
- ✅ `npm run dev` abre (antes ficava em branco com a pasta em `d:` minúsculo: React duplicado no pré-bundle)
- ✅ Barra de título própria com os botões nativos do Windows; menu lateral, resumo, páginas e desenho do STARRP; atalhos no formato do `pdv_desktop` (catálogo único; lista em F12); listas em tabela, comandas em cards; pedidos e vendas numa lista só; pagamento e pedido aberto como no STARRP; produtos só para consulta
- ✅ Consulta sem rede: últimos 100 pedidos (por operador), todas as comandas com itens e todo o catálogo, guardados no terminal
- ✅ Ajustes de 25/11/2026: laranja como cor secundária; entrada no desenho do STARRP; busca por nome no campo da venda (lista abaixo, setas e Enter); CPF, cliente e desconto abrem por cima do pagamento; caixa em página (STARRP); pedido com recibo não fiscal, NFC-e e "Editar" (abre na venda, só consulta e cancelamento); Comandas e Mesas em páginas separadas, com cartões em forma de comanda e de mesa; cliente em diálogo com cadastro; texto das listas copiável (arrastar, Ctrl + C ou botão direito)
- ✅ Senha do restaurante (a "senha de ações do caixa" do StarChef): conferida sem rede pelo hash guardado no cofre; libera desconto de quem não é gerente (vai junto no envio e o StarChef confere de novo), cancelamento de item e de venda, de venda concluída e de item de comanda — sem a opção de usuário e senha; motivo obrigatório em todo cancelamento.
- ✅ Loja sem senha do restaurante (e sem "cancelar sem senha"): cancelar venda concluída no F2 não pede uma senha que não existe; a janela diz que é pelo StarChef (ou depois de cadastrar a senha ou ligar a opção). A venda cancelada direto no StarChef fica cancelada no PDV na próxima leitura dos pedidos (a gaveta esperada devolve o dinheiro). O fechamento avisa as sangrias e suprimentos ainda esperando o gerente no StarChef.
- ✅ Caixa como no pdv_desktop: sangria, suprimento e divergência (abertura e fechamento) autorizados com a senha do restaurante, sem rede (o StarChef recebe a prova HMAC da senha, nunca ela); comprovantes de abertura, sangria, suprimento e fechamento saem aqui e são reimpressos (o último de cada e os de turnos anteriores); gaveta e diferença só para administrador. Testado com o backend real (sangria aprovada lá)
- ✅ Clientes (F5) em página: lista, detalhes e edição (dados e endereço principal) no StarChef; escolher cliente da venda continua no diálogo
- ✅ Caixa fechado bloqueia o PDV com o pedido para abrir (como no pdv_desktop); mesmo produto soma na linha em vez de criar outra; item ativo do menu em laranja Testado com o backend real (desconto aceito pelo StarChef)

## Fase 2 — Interface do PDV
- ✅ Tela, atalhos F1–F12, busca, itens, descontos, pagamentos, suspensão, caixa (F6)
- 🟡 PIX e cartão: lançamento manual, sem TEF/PSP (a tela avisa)
- ✅ Variação, adicionais e observação (Ctrl+O reabre as escolhas)

## Fase 3 — Banco e operação local
- ✅ SQLite (WAL, `synchronous=FULL`, FK, STRICT), migrations transacionais, backup antes de migrar, recusa de banco mais novo
- ✅ Venda, caixa e outbox na mesma transação; totais recalculados no main; reenvio da mesma venda não duplica
- ✅ Venda em andamento e suspensas sobrevivem à morte do processo (E2E)
- ✅ Lançamento de comanda feito sem rede fica na fila em disco; o resto da comanda é do StarChef
- ✅ Um banco por conta + loja
- ✅ Retenção: venda, nota, XML, caixa e auditoria nunca são apagados; só corpo de evento confirmado (90 dias) e cupom de cozinha (30 dias)
- ✅ Cópia diária do banco (últimas 7), no mesmo disco: **não substitui cópia externa**

## Fase 4 — Leitores e balanças
- ✅ Captura do leitor por teclado sem depender de foco, sufixo Enter ou Tab, bloqueio dentro de diálogos
- ✅ Etiquetas de peso e preço, configuráveis (nenhum formato presumido)
- 🟡 Clipboard: testes unitários ok; **não exercitado com o clipboard real** (o E2E sobrescreveria o do usuário)
- ✅ Protocolos portados com os vetores de teste do Flutter; modo ativo/passivo; reconexão; serviço único com posse por módulo
- ✅ Diálogo automático de pesagem, confirmação manual e automática
- 🟡 Balança: validada com balança de teste por socket. **Nenhuma balança física foi testada**; a porta serial real só foi listada
- 🟡 Leitor em porta serial (F8 › Equipamentos): reconecta sozinho; **nenhum leitor físico testado**; não lê dentro de diálogos
- ➖ Módulo Balança Rápida: fora desta versão (decisão do usuário)
- ✅ Valores da Urano, DTR/RTS e vetores alinhados à `release/v3.0.0`

## Fase 5 — Autenticação e catálogo
- ✅ Login online, escolha de loja para administrador, sessão retomada ao reabrir, saída
- ✅ Login offline: 7 dias, só sem resposta do servidor, bloqueio após 5 erros, cortado quando o servidor recusa uma senha que aqui ainda valia
- ✅ Senha nunca gravada (scrypt) e token cifrado no cofre do Windows; nenhum dos dois chega à tela
- ✅ Catálogo por `ean`/`internal_code`, a cada 5 min, sem aplicar lista incompleta
- ✅ Validado contra o backend v3.1.25 real em Docker com dados demo (`dev/backend-teste.compose.yml`)
- 🟡 Cofre: numa instalação nova, queda de energia nos ~10 s iniciais exige login online de novo
- ✅ Caixas, formas de pagamento, impressoras e balanças vêm do cadastro
- ✅ Permissões do StarChef no app: abrir e fechar caixa, sangria, suprimento, receber e consultar pedidos. Login anterior a esta versão, sem a lista, segue com o servidor decidindo até entrar de novo
- ✅ Voucher (Alt+5) e NSU opcional nas formas eletrônicas (como no Flutter e no servidor, não obriga)
- ✅ Servidor local da loja vem do StarChef e é oferecido na tela de entrada; quem troca é o operador. Sem desvio automático loja/nuvem
- ✅ Token preso ao servidor que o emitiu

## Fase 6 — Fiscal (NFC-e)
- ✅ Vem do StarChef: emitente, regime, ambiente, perfis fiscais, ID do CSC, permissão de contingência e séries já usadas
- ✅ Digitado no terminal: certificado A1, senha, **token do CSC** (a API não o devolve) e **série própria**
- ✅ Certificado e CSC ficam no comunicador (cifrados por ele)
- ✅ **(26/11/2026) Comunicador Fiscal à parte, como no STARRP:** instalado e deixado aberto no PC; o desktop fala com ele pelo endereço (só deste PC, padrão `http://127.0.0.1:8030`) e pelo token da tela Acesso, guardados no cofre do Windows (F8 › Nota fiscal › Comunicador Fiscal). Conferido a cada 10 s; ao abrir, a fila anda sozinha. "SEFAZ simulada" ligada no comunicador é detectada: nota de teste não vai ao StarChef nem sai em produção. O instalador não leva mais o comunicador; as cópias locais dele (`resources/fiscal`, `.fiscal-src`, `.fiscal-local`) foram apagadas. Os testes usam o `AcbrFiscal.exe` gerado em `D:\projetos\fiscal_acbr` (ou `STARCHEF_FISCAL_EXE`)
- ✅ ACBrLib real aceita e assina o documento no schema oficial, e a chave confere (`npm run test:e2e:acbr`)
- ✅ Número reservado na transação da venda; fila com contingência, consulta antes de reenviar e recuperação após queda
- 🟡 Autorização testada só com SEFAZ **simulada**. **Nada foi enviado à SEFAZ**: falta homologação com certificado real
- 🟡 Emite Simples/MEI (inclusive CSOSN 900 com ICMS) e regime normal com CST 00, 40, 41, 60 e 90; o resto é bloqueado com motivo
- ✅ IBS/CBS pelas regras do StarChef (CST 000, 200, 410, 510, 515), aceito pelo schema oficial da ACBrLib. Alíquotas de **2026** e **2027** (CBS 10,4%, IBS 0,05% + 0,05%), pelo dia de Brasília; as opções da loja vêm do StarChef (Configuração fiscal › Reforma tributária): alíquotas por ano, código padrão do perfil em branco, base sem ICMS/PIS/COFINS a partir de 2027, taxa de serviço repassada fora da base, Simples/MEI sem o grupo em 2027 e, a partir de 01/03/2027 (cobrança "por fora"), nota recusada com o motivo ou sem o grupo. Ano sem alíquota é recusado
- ✅ Exportação dos XMLs do mês (F8 › Nota fiscal); o XML do evento de cancelamento não é devolvido pelo comunicador e não vai junto
- ✅ DANFE impresso (contingência em duas vias)
- ✅ Recusa emitir se o provedor fiscal da loja não for Manual: o StarChef emitiria uma segunda nota
- 🟡 Nota recuperada por consulta volta sem XML e sem QR Code
- ✅ Nota pronta enviada ao StarChef (`POST /invoices/register/`, publicada na v3.2.0); servidor sem a rota: espera
- ✅ Cancelamento da venda e da NFC-e (F2): online, com autorização, retomável após queda. Testado com SEFAZ simulada
- ✅ Com nota, exige o StarChef v3.2.1 ou mais novo (tag enviada); em servidor antigo é recusado antes da SEFAZ
- ✅ Situação da SEFAZ (a cada 5 min), prazo da contingência no cabeçalho e cadastro fiscal com versão (cada nota guarda a sua)
- ✅ Motivo da nota recusada vai à auditoria do StarChef (v3.2.2); servidor antigo ignora sem travar
- 🟡 Inutilização (F8 › Nota fiscal, só gerente) e XML do evento de cancelamento: testados com a ACBrLib real **sem rede** e com SEFAZ simulada; exigem o emissor `f472a79`, **não publicado**. Emissor antigo recusa com o motivo
- ✅ PIX leva o grupo do cartão (`tpIntegra=2`), como o StarChef: sem ele a SEFAZ responde 391
- A versão de desenvolvimento recusa o ambiente de produção

### Correções no app-fiscal-acbr
Publicadas no commit 4c34417 (tag v1.1.1): PATH da DLL no Windows e classificação de erro de documento. 261 testes passam.
`scripts/preparar-fiscal.ps1` usa esse commit por padrão. Para embutir outro ainda não publicado: gere em outra pasta (`-Destino`) e aponte `STARCHEF_FISCAL_DIR` no `npm run dist`.

## Fase 7 — Envio ao StarChef
- ✅ Caixa (abertura, sangria, suprimento, fechamento) e vendas (`POST /orders/submit/`) com UUID e chave idempotente
- ✅ Validado no backend v3.1.25 real: peso, desconto, acréscimo, troco, cartão, reenvio sem duplicar, preço mudado recusado
- ✅ Tela de pendências (F9) com motivo e reenvio
- ℹ️ Acréscimo vai como taxa de serviço (único acréscimo que o StarChef conhece)
- ℹ️ Sangria e suprimento esperam gerente no StarChef: até lá o esperado de lá difere do daqui
- ℹ️ Cada operador envia só o que fez
- ➖ Pull incremental: de propósito, o catálogo vem inteiro. O preço muda por tabela de desconto sem mexer em `updated_at`, e o filtro incremental perderia a mudança

## Impressora e gaveta (F8 › Equipamentos)
- ✅ Windows RAW, rede e serial; 80/58 mm; corte; gaveta; teste; 2ª via (Ctrl+P); falha não afeta a venda
- 🟡 Rede testada ponta a ponta com impressora simulada; a fila do Windows só no caso de fila inexistente; serial não testada. **Nenhuma impressora física**
- ✅ Impressão de cozinha (ver Fase 8)

## Visor e testes de equipamento
- 🟡 Visor do cliente no segundo monitor (F8 › Equipamentos): **não testado com dois monitores**. Visor serial entra por `DisplayAdapter`
- ✅ Teste de leitura do leitor (F8 › Equipamentos) e identificação da balança na pesagem

## TEF / PIX integrado
- ✅ Estrutura pronta em `src/main/tef/`: contrato do fornecedor (`provider.ts`), transações em disco, confirmação só após a venda, desfazimento, consulta de resposta perdida, recuperação após queda, tela e nota (`tpIntegra=1`)
- 🟡 **Nenhum fornecedor instalado**: `installed()` devolve null e o lançamento segue manual. Testado só com fornecedor de teste
- ⬜ Com o fornecedor: estorno integrado (hoje o cancelamento dessas vendas é recusado), impressão do comprovante e homologação

## Fase 9 — Distribuição
- ✅ Instalador Windows (`npm run dist`) com travas do Electron (sem o comunicador desde 26/11/2026); app empacotado testado (`test:e2e:empacotado`)
- 🟡 Sem assinatura digital: o Windows avisa "editor desconhecido". Instalação em máquina limpa não testada
- ✅ Atualização automática assinada, **desligada** até definir endereço e chave (`05-atualizacao.md`); troca real de versão não testada
- 🟡 Volta automática da versão que não abre: lógica testada; **volta real não testada**. Não volta se o banco já migrou
- ✅ Guias `03` a `06` e testes manuais em `07-testes-manuais.md`

## Fase 8 — Complementares
- ✅ Comandas e mesas (F4): lançar, cancelar item, cozinha, mesa, transferência, cobrar tudo ou parte. Cobrar só online, porque são compartilhadas
- ✅ Sem rede: lançar e mandar à cozinha, com envio depois e sem duplicar. Lançamento recusado pelo StarChef é descartado em F9. Havendo pendente de outro garçom na mesma comanda, o cupom pode sair de novo (repetir é melhor que perder)
- ✅ Comanda cobrada em outro caixa é recusada antes de receber
- ✅ Retirada e entrega (F5) com cliente e endereço
- ✅ Impressão de cozinha (F8 › Cozinha), local offline e fila do StarChef com reserva
- ✅ Cliente na venda de balcão (F5), consulta de pedidos (F2) e divisão por pessoa no pagamento
- ✅ Relatório do terminal (F8 › Relatório), offline
- ✅ Taxa de serviço da loja entra ao cobrar comanda e pode ser retirada; na nota vai rateada em outras despesas, como no StarChef
- 🟡 Taxa de entrega: use acréscimo. A NFC-e de entrega sai como operação presencial (conferir com o contador)
- ✅ Comanda: leitor lê dentro da tela; produto por kg abre a balança (ou peso digitado)
- ⬜ Consumo interno (o envio do StarChef não aceita esse tipo)

## Ajustes de 26/11/2026
- ✅ **Pasta dos XMLs** (F8 › Nota fiscal): cada XML é gravado sozinho em `pasta\MMAAAA\dia\` (ex.: `112026\26`): autorizada, contingência (trocada pela autorizada), cancelamento e inutilização. Pasta fora do ar: tenta de novo e avisa. O comunicador não guarda XML em disco
- ✅ **Caixa cancelado no StarChef** (liberado à força) com vendas na fila: o PDV reabre o caixa lá com o mesmo troco e envia o que falta (fica na auditoria). Antes ficava "espera aprovação" para sempre. Os testes só liberam caixas do próprio terminal de teste
- ✅ **Dois turnos seguidos cancelados lá**: o turno seguinte espera o anterior terminar no StarChef (enviar, ser autorizado e fechar), em vez de ficar "Recusada: o caixa já está aberto". As recusadas por isso voltam sozinhas à fila (migração 16). Em Caixa › Últimos turnos, o turno com a abertura pendente mostra "Abertura a autorizar" e o botão **Autorizar** (senha do restaurante), também para turno já fechado. Se a abertura já tinha sido autorizada aqui, a autorização vai de novo para o caixa reaberto
- ✅ **Fechamento com diferença esperando aprovação lá** (acima da tolerância da loja): o caixa segue ocupado no StarChef e o turno seguinte não entra. O PDV bloqueia pedindo a autorização do **fechamento** (mesma tela, Caixa › Últimos turnos tem "Autorizar fechamento"); fechamento enviado antes desta versão é descoberto pelo caixa ocupado lá
- ✅ **Fechamento com diferença no PDV**: a janela só sai autorizada (justificativa; senha do restaurante se a loja tiver). Loja sem senha e operador sem cargo de gerente: "Deixar para o gerente" (o StarChef recusaria a autorização dele e travaria as vendas), e a aprovação é no StarChef; o relatório de fechamento sai na impressora depois da autorização. Abertura ou fechamento autorizados pela tela de bloqueio também imprimem o comprovante (com a justificativa)
- ✅ **PDV bloqueado com abertura a autorizar**: enquanto algum turno (aberto ou fechado) tem a abertura esperando aprovação, o PDV mostra a tela de bloqueio pedindo **observação e senha do restaurante** (loja sem senha: só a observação, e o StarChef confere se o login pode aprovar) (F8 e a fila continuam acessíveis). Se o gerente aprovar no StarChef, o PDV confere lá e libera sozinho, mesmo sem nada na fila
- ✅ **Balança e impressora**: origem "do cadastro do StarChef" (porta, protocolo, conexão e gaveta vêm de lá e acompanham as mudanças; sem internet vale a última cópia) ou **Personalizada** (configurada no PDV). Modo, estabilidade, papel e impressão automática são sempre do PDV
- ✅ **Confirmar sozinho com peso estável**: vale o peso parado pelo tempo configurado; antes exigia o sinal de estável da própria balança, que Toledo e genérico não mandam
- ✅ **Ctrl + K**: cliente da venda (na venda e no pagamento)
- ✅ **Comprovantes no modelo do StarChef**: cupom de venda = recibo do StarChef (`_customer_receipt_text`: dados da loja, atendimento, itens, Subtotal/Serviço/Desconto/Entrega/TOTAL, formas com o nome do cadastro); comanda da cozinha com data e TOTAL DE ITENS; caixa já seguia `cash_documents.py`. Diferenças: adicionais saem na descrição do item (o StarChef os põe em linhas abaixo); o DANFE segue o layout legal daqui
- ✅ **Cupom de desconto no pagamento** (como no PDV do StarChef): código com Aplicar/Trocar e Retirar, e os 5 vigentes mais usados em botões (digitando, viram a busca). Conferido no StarChef (`/promotions/coupons/validate/`, só online: limite, "um por CPF" e grupo só o banco sabe). O desconto do cupom fica à parte do desconto manual (não pede senha); a venda mudou depois (item, desconto, CPF), confere de novo sozinho. Envio com `coupon_code` (o StarChef aplica e confere o total), NFC-e com o cupom rateado em vDesc, recibo com a linha "Cupom". Migração 17 (`sales.coupon_code`, `coupon_cents`).
- ✅ **Esc desfaz antes de voltar** (`shared/undo.ts`): no pagamento, o último pagamento (não TEF), cupom, CPF/CNPJ, desconto e taxa, do mais novo para o mais antigo; sem nada a desfazer, volta para a venda. Na venda, limpa o campo e depois tira o último item passado (linha nova some; somada, volta à quantidade de antes). Item não sai com pagamento lançado.
- ✅ **Produtos só da loja**: o catálogo aceita só produto desta loja (a do usuário logado, a mesma do caixa), mesmo se o servidor ignorar o filtro `restaurant`.
- ✅ **Badges com respiro**: `Tag spaced` nos pontos em que o badge vem logo depois de um texto (item cancelado, endereço principal, "Fora do balcão", turnos a autorizar, token guardado).
- ✅ **Sem internet** (validado nos testes): venda, abertura, sangria, suprimento e fechamento de caixa, produtos, **clientes** (cópia de até 5 mil, atualizada a cada 30 min, com endereços: dá para vender entrega e retirada), **mesas** (cópia, com as comandas como estão aqui), comandas (consultar, lançar, mandar à cozinha e **cobrar** pela última cópia; decidido em 26/11/2026). O cobrado aqui sai da comanda na hora e não é cobrado de novo; a venda espera os lançamentos feitos sem rede chegarem antes dela. Se outro caixa já cobrou, o StarChef recusa a venda e ela fica no F9. Cadastrar e editar cliente, trocar mesa e cancelar item continuam pedindo o StarChef.
- ✅ **Quem emite a nota** segue o cadastro fiscal do StarChef ("Usar o Comunicador neste terminal"): desligado (o padrão) = a **nuvem** emite, e o desktop pede a emissão (`POST /invoices/emit/`) no envio da venda e mostra o resultado no F8; "Sempre pelo Comunicador" = o terminal emite e a venda vai com `nota_no_terminal` (a nuvem não emite outra); "Somente em contingência" = a nuvem, e o terminal só quando o StarChef não responde. Provedor Manual: só o terminal, como antes. Migração 18 (`sales.cloud_fiscal`).
- ✅ **CSC do StarChef**: o comunicador guarda só o certificado e a senha; o CSC vem do cadastro fiscal do StarChef (`GET /fiscal/config/{id}/desktop-csc/`, rota nova, local), fica cifrado neste PC e vai em cada pedido ao comunicador. F8 não pede mais CSC. StarChef sem a rota: vale o CSC guardado no comunicador.
- ✅ **Regime Normal (Lucro Presumido e Lucro Real)** como no StarChef: vale o CST do perfil; ICMS destacado em 00, 10, 20, 51, 70 e 90 (antes 10, 20, 51 e 70 eram bloqueados). Redução de base e ST ficam de fora como lá.
- ✅ **Impressão pelo cadastro da loja (StarChef):** "Imprimir recibo automaticamente ao concluir a venda" desligado faz o recibo não sair sozinho (o botão continua); "Perguntar antes de imprimir a NFC-e" ligado mostra "Imprimir a NFC-e?" quando a nota fica pronta (Enter imprime, Esc não; contingência em duas vias). Vale junto com as opções da impressora deste terminal e sem rede (cadastro guardado).
- ✅ **Atualização automática pelo GitHub** (como no PDV do StarChef): ao abrir, busca e baixa com a tela de atualização (porcentagem, fundo do tema, botão Pular); baixou, instala e reabre. F8 › Atualização tem o botão Buscar atualização. Troca o instalador do Windows, os zips portáteis (Windows e Linux) e o .deb. O workflow gera o `latest.json` e confere tag e versão.

## Auditoria de 25/11/2026
- Corrigido: CNPJ alfanumérico do consumidor, cabeçalho e tabela em 1024 px, rodapé da pesagem, código na busca, textos desatualizados
- Desempenho com 30 mil vendas e 20 mil produtos: telas de uso contínuo até 15 ms; gravar venda de 200 itens ~0,2 s; relatório de um ano ~1 s; abrir o banco ~1 s
- Se a tela morrer, ela recarrega sozinha e a venda volta do disco (`node tests/e2e/tela-morre.e2e.mjs`)
- Falha intermitente **sem causa identificada** nos testes de tela: a ferramenta perde a resposta do app (4 em ~110 passagens pelas telas; 1 em 15 repetições do E2E final, parada no login). Nunca houve queda registrada pelo Windows. Observar nos testes manuais se a tela congela
- Enter na pesagem usa o estado atual: 14 repetições completas seguintes sem falha
- Telas conferidas por imagem e medidas em 1024×600, 1280×720 e 1366×768 (`node tests/e2e/telas.mjs <pasta> <largura> <altura>`)

## Diferenças conscientes em relação ao Flutter
- Quadro só de status não vira peso 0.
- Urano `PESO: … g`: o "S" da palavra PESO não conta como estável.
- Herdado do Flutter: no genérico, número sem separador até 100 é lido como kg. Conferir na homologação.

## Testes
- `npm test`: 256 unitários e de integração.
- `npm run test:e2e`: 33 passos no Electron real, com perfil temporário.
- `npm run test:e2e:real`: 15 passos com app, backend v3 e comunicador reais (SEFAZ simulada).
- `npm run test:envio:real`: 9 passos da fila comercial no backend v3 real.
- `node tests/e2e/nota-real.e2e.mjs`: nota assinada pela ACBrLib real guardada pela rota nova e cancelada (pedido estornado).
- `npm run test:e2e:acbr`: 7 passos com a ACBrLib real, sem rede.
- Mutação manual em 4 proteções (idempotência da venda, quadro partido, peso após queda do cabo, leitor em diálogo): todas acusadas.
- ✅ IPC sem sessão e com argumentos malformados (E2E).
- `npm run test:comanda:real`: 10 passos de comanda, mesa, cozinha e entrega no backend v3 real.
