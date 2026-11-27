# StarChef Desktop — PDV Offline-First com Emissor Fiscal Local

## 1. Objetivo do projeto

Desenvolva uma nova versão do StarChef Desktop utilizando React, TypeScript e Electron, substituindo progressivamente o aplicativo desktop atual desenvolvido em Flutter.

O novo aplicativo deverá ser um software comercial profissional, com foco principal em um PDV rápido, intuitivo e robusto, inspirado em sistemas de frente de caixa de supermercados, atacadistas e estabelecimentos comerciais, preservando também as funcionalidades específicas de restaurantes existentes no StarChef.

O sistema deverá possuir uma arquitetura offline-first, banco de dados local, integração com equipamentos comerciais, emissor fiscal ACBr integrado e sincronização automática com o backend existente.

O aplicativo deverá funcionar de maneira independente do backend durante suas operações locais, permitindo que o estabelecimento continue realizando vendas, pedidos, pesagens, operações de caixa e emissões fiscais mesmo durante indisponibilidades do servidor ou da internet, respeitando as limitações técnicas e legais de cada operação.

O usuário deverá instalar apenas um aplicativo, que incluirá todos os componentes necessários ao funcionamento do PDV e do emissor fiscal.

O objetivo é construir um produto comercial completo, e não apenas um protótipo visual.

---

## 2. Repositórios de referência

Antes de iniciar qualquer implementação, analise detalhadamente os três repositórios abaixo.

### 2.1. StarChef — Projeto principal

https://github.com/Matheus-Matta/starchef

Utilize o projeto como referência para:

- Arquitetura do backend.
- Endpoints existentes.
- Autenticação.
- Autorização e permissões.
- Identificação de lojas e estabelecimentos.
- Modelos e entidades.
- Regras de negócio.
- Cadastro de produtos.
- Configurações tributárias.
- Configurações fiscais.
- Pedidos.
- Vendas.
- Mesas.
- Comandas.
- Pagamentos.
- Operações de caixa.
- Impressão.
- Integração com hardware.
- Desktop Flutter.
- Módulo Balança Rápida.
- Emissor fiscal atual.

O backend existente deverá continuar sendo utilizado como infraestrutura central do StarChef.

Não reescreva o backend inteiro.

### 2.2. App Fiscal ACBr — Emissor fiscal independente

https://github.com/Matheus-Matta/app-fiscal-acbr

Utilize esse projeto como base para incorporar o emissor fiscal ao novo desktop.

Analise:

- Arquitetura do comunicador fiscal.
- Integração com ACBrLib.
- Bibliotecas nativas.
- Endpoints locais.
- Configuração do ambiente fiscal.
- Certificados digitais.
- CSC.
- Emissão de NFC-e.
- Emissão normal.
- Emissão em contingência.
- Transmissão de documentos.
- Consultas.
- Cancelamentos.
- Inutilizações.
- Geração de DANFE.
- Tratamento de erros.
- Distribuição das dependências.

Priorize o reaproveitamento do código existente em vez de implementar um novo emissor fiscal do zero.

### 2.3. STARRP Desktop — Referência visual e arquitetural

https://github.com/Matheus-Matta/STARRP/tree/main/desktop

O STARRP Desktop deverá ser a principal referência visual, estrutural e arquitetural do novo aplicativo.

Analise e reaproveite, quando tecnicamente adequado:

- Organização de pastas.
- Arquitetura Electron.
- Processo principal.
- Preload.
- Renderer.
- Comunicação IPC.
- Componentes reutilizáveis.
- Layout principal.
- Barra de título personalizada.
- Controles de janela.
- Sidebar.
- Navegação.
- Tipografia.
- Paleta de cores.
- Temas.
- Botões.
- Inputs.
- Selects.
- Tabelas.
- Diálogos.
- Modais.
- Tooltips.
- Menus.
- Ícones.
- Espaçamentos.
- Bordas.
- Animações.
- Feedback visual.
- Estados de carregamento.
- Padrões de desenvolvimento.

Não crie uma identidade visual completamente diferente.

O novo StarChef deverá parecer parte do mesmo ecossistema de aplicativos do STARRP.

Considere a seguinte divisão:

- STARRP Desktop: referência visual, estrutural e arquitetural.
- StarChef Flutter: referência funcional e de regras de negócio.
- App Fiscal ACBr: referência e base da implementação fiscal.
- Backend StarChef: fonte central de dados, configurações e operações sincronizadas.

---

## 3. Stack tecnológica

Utilize preferencialmente:

- Electron.
- React.
- TypeScript.
- Vite.
- Tailwind CSS.
- Zustand.
- SQLite.
- better-sqlite3.
- Drizzle ORM.
- SerialPort, quando adequado à comunicação com equipamentos.
- Electron Builder.
- Electron Updater.
- ACBrLib por meio do comunicador fiscal existente.

Caso o STARRP Desktop já utilize tecnologias equivalentes, bibliotecas de componentes ou padrões arquiteturais consolidados, priorize a compatibilidade e a padronização entre os projetos.

Não introduza dependências desnecessárias.

Não altere as tecnologias do backend sem uma justificativa técnica clara.

O aplicativo deverá ser desenvolvido inicialmente para Windows, mantendo a arquitetura preparada para outras plataformas quando as dependências fiscais e de hardware permitirem.

---

## 4. Diretrizes de interface e experiência do usuário

O aplicativo não deverá parecer um painel administrativo web executado dentro de uma janela desktop.

Desenvolva uma interface com aparência de software desktop profissional, moderno, compacto e preparado para uso comercial durante várias horas por dia.

Mantenha a identidade visual do STARRP Desktop.

Priorize:

- Alta densidade de informações.
- Organização visual.
- Poucos cliques.
- Navegação rápida.
- Feedback imediato.
- Atalhos de teclado.
- Operação sem mouse.
- Compatibilidade com leitores de código de barras.
- Compatibilidade com balanças comerciais.
- Compatibilidade com telas touchscreen.
- Diferentes resoluções de tela.
- Desempenho em computadores comerciais de baixo custo.
- Componentes reutilizáveis.
- Consistência visual.
- Acessibilidade.
- Temas compatíveis com os padrões do STARRP.

Evite:

- Aparência genérica de dashboard SaaS.
- Cards excessivamente grandes.
- Espaços vazios desnecessários.
- Gradientes decorativos.
- Animações exageradas.
- Modais desnecessários.
- Navegação complexa.
- Dependência excessiva do mouse.
- Interfaces que atrasem a operação do caixa.
- Excesso de informações administrativas na tela de vendas.

O PDV deverá ser visualmente diferente das telas administrativas no sentido operacional, mas mantendo a mesma identidade visual.

---

## 5. PDV — Principal prioridade do projeto

A tela principal de vendas deverá ser a funcionalidade central do aplicativo.

Desenvolva um PDV inspirado em sistemas profissionais de supermercados, atacadistas, padarias e estabelecimentos comerciais, adaptado também às necessidades de restaurantes.

O operador deverá conseguir realizar uma venda completa utilizando apenas o teclado e o leitor de código de barras.

O fluxo de venda deverá ser rápido e contínuo, sem exigir interações desnecessárias.

### 5.1. Estrutura visual do PDV

**Cabeçalho compacto:**

- Identificação do estabelecimento.
- Identificação do operador.
- Identificação do terminal.
- Identificação do caixa.
- Data e hora.
- Status do backend.
- Status do emissor fiscal local.
- Status da comunicação com a SEFAZ.
- Status da balança.
- Status do leitor, quando tecnicamente detectável.
- Quantidade de operações pendentes.
- Situação do caixa.

**Área de identificação de produtos:**

- Campo de código de barras.
- Pesquisa por descrição.
- Pesquisa por código interno.
- Pesquisa por SKU.
- Entrada de quantidade.
- Suporte a códigos de produtos pesáveis.
- Suporte a etiquetas de balanças.
- Identificação automática de produtos vendidos por peso.
- Captura contínua de códigos de barras.

**Área principal da venda:**

Uma tabela compacta e eficiente contendo:

- Número do item.
- Código.
- Descrição.
- Unidade de medida.
- Quantidade ou peso.
- Valor unitário.
- Desconto.
- Acréscimo.
- Valor total.
- Indicador de cancelamento.

Destaque visualmente o último produto adicionado.

A tabela deverá acompanhar automaticamente a inclusão de novos itens.

**Área de totalizadores:**

- Subtotal.
- Descontos.
- Acréscimos.
- Quantidade de itens.
- Total da venda em destaque.
- Valor recebido.
- Troco.

O total da venda deverá ser uma das informações de maior destaque da interface.

**Área de operações rápidas:**

- Buscar produto.
- Alterar quantidade.
- Aplicar desconto.
- Aplicar acréscimo.
- Cancelar item.
- Cancelar venda.
- Identificar cliente.
- Informar CPF ou CNPJ na nota.
- Suspender venda.
- Recuperar venda.
- Consultar pedidos.
- Consultar comandas.
- Finalizar venda.
- Operações de caixa.

**Rodapé operacional:**

- Principais atalhos de teclado.
- Status das integrações.
- Informações de sincronização.
- Mensagens operacionais relevantes.

### 5.2. Atalhos de teclado

Implemente um gerenciador centralizado de atalhos.

Considere inicialmente:

- F1 — Ajuda e atalhos.
- F2 — Buscar produto.
- F3 — Identificar cliente.
- F4 — Alterar quantidade.
- F5 — Aplicar desconto.
- F6 — Cancelar item.
- F7 — Suspender venda.
- F8 — Recuperar venda.
- F9 — Operações de caixa.
- F10 — Finalizar venda.
- F11 — Tela cheia.
- Enter — Confirmar operação conforme o contexto.
- ESC — Cancelar operação, fechar diálogo ou retornar.

Os atalhos poderão ser adaptados conforme as necessidades operacionais e os padrões existentes.

Garanta que não ocorram conflitos com atalhos nativos do Electron, campos de entrada, leitores de código de barras ou outros diálogos.

### 5.3. Inclusão de produtos

Ao receber um código de barras:

1. Identifique o produto no banco SQLite.
2. Verifique sua disponibilidade e configuração.
3. Identifique se é vendido por unidade ou peso.
4. Identifique se o código representa uma etiqueta de balança.
5. Execute automaticamente o fluxo apropriado.
6. Atualize os itens e totalizadores.
7. Retorne ao estado de leitura.

Produtos convencionais deverão ser adicionados diretamente à venda, sem diálogos desnecessários.

Produtos vendidos por peso deverão acionar automaticamente o diálogo de pesagem, quando necessário.

### 5.4. Finalização da venda

Implemente um fluxo de pagamento rápido e compacto.

Suporte:

- Dinheiro.
- PIX.
- Cartão de crédito.
- Cartão de débito.
- Múltiplas formas de pagamento.
- Pagamentos parciais.
- Cálculo automático de troco.
- Identificação do consumidor.
- CPF ou CNPJ na nota.
- Impressão de comprovantes.
- Emissão de NFC-e.
- Reimpressão de documentos.

Não simule aprovações de pagamentos eletrônicos quando os serviços responsáveis estiverem indisponíveis.

Após concluir a venda, o PDV deverá retornar automaticamente ao estado inicial, preparado para receber outro código de barras.

---

## 6. Captura contínua de códigos de barras

Este é um requisito prioritário do PDV.

A tela de vendas deverá permanecer continuamente preparada para receber códigos de barras.

O operador não deverá precisar clicar manualmente no campo de pesquisa antes de bipar cada produto.

Implemente uma infraestrutura centralizada de captura de códigos de barras.

Suporte, conforme a compatibilidade dos equipamentos:

- Leitores USB que simulam teclado.
- Leitores Bluetooth que simulam teclado.
- Leitores que enviam dados pela área de transferência.
- Leitores que utilizam prefixos e sufixos.
- Leitores que finalizam a leitura com Enter ou Tab.
- Comunicação serial, quando aplicável.
- Entrada manual de códigos.

Não dependa exclusivamente de um input com foco permanente.

A captura deverá funcionar de forma contextual, identificando quando a tela está disponível para receber produtos.

### 6.1. Monitoramento da área de transferência

Implemente um serviço de monitoramento da área de transferência, denominado Clipboard Service ou equivalente.

O serviço deverá permanecer ativo durante a utilização do PDV, permitindo que leitores compatíveis enviem códigos de barras pela área de transferência.

O serviço deverá:

- Monitorar alterações na área de transferência enquanto o PDV estiver em contexto apropriado.
- Identificar novos conteúdos.
- Validar o formato dos dados recebidos.
- Identificar possíveis códigos de produtos.
- Consultar os produtos localmente.
- Encaminhar códigos válidos ao serviço central de leitura.
- Ignorar conteúdos incompatíveis.
- Evitar processamento duplicado.
- Preservar o conteúdo original da área de transferência.
- Permitir habilitar ou desabilitar esse modo nas configurações.
- Interromper ou suspender a captura fora dos contextos autorizados.

Caso não exista um mecanismo nativo adequado de notificação de alterações, utilize monitoramento periódico eficiente.

Não realize requisições ao backend para cada código recebido.

Não registre conteúdos arbitrários da área de transferência em logs, bancos de dados ou telemetria.

Não envie conteúdos da área de transferência ao backend.

### 6.2. Leituras consecutivas e duplicidade

O sistema deverá permitir bipar o mesmo produto várias vezes consecutivas.

Cada leitura real deverá ser contabilizada corretamente.

Não implemente uma deduplicação simplista que impeça o operador de adicionar o mesmo produto repetidamente.

Considere que alguns leitores podem enviar o mesmo código por teclado e pela área de transferência.

Implemente mecanismos para identificar e evitar o processamento duplicado de um único evento físico.

Para leituras pela área de transferência, considere que duas cópias consecutivas com conteúdo idêntico podem não ser detectadas por uma simples comparação de texto.

Avalie os eventos disponibilizados pelo equipamento e pelo sistema operacional.

Priorize a captura direta dos eventos do leitor quando disponível.

### 6.3. Gerenciamento inteligente de foco

Implemente gerenciamento de foco conforme o contexto operacional.

O PDV deverá continuar preparado para receber leituras durante a navegação normal da tela de vendas.

Entretanto, considere os seguintes contextos:

- Tela principal de vendas.
- Pesquisa de produtos.
- Diálogo de pesagem.
- Identificação do consumidor.
- Entrada de CPF ou CNPJ.
- Aplicação de descontos.
- Alteração de quantidade.
- Modal de pagamento.
- Operações administrativas.

Não permita que a digitação de valores, documentos pessoais ou descontos seja interpretada incorretamente como uma leitura de código de barras.

Ao fechar um diálogo, concluir uma operação ou finalizar uma venda, restaure automaticamente o contexto de leitura do PDV.

---

## 7. Integração com balanças comerciais

Utilize como principal referência técnica o módulo Balança Rápida existente no desktop Flutter do StarChef.

Antes de implementar, analise completamente:

- Protocolos existentes.
- Formatos de dados.
- Comandos enviados aos equipamentos.
- Respostas recebidas.
- Configurações de portas.
- Comunicação serial.
- Baud rate.
- Paridade.
- Bits de dados.
- Stop bits.
- Conversão dos valores recebidos.
- Tratamento de mensagens.
- Identificação de estabilidade.
- Regras de pesagem.
- Configurações do backend.
- Serviços existentes.
- Fluxos de criação de pedidos.

Não invente protocolos ou formatos sem verificar a implementação atual.

Reaproveite a lógica existente sempre que possível, adaptando-a para TypeScript e Electron.

### 7.1. Modos de comunicação

O sistema deverá suportar dois modos de comunicação, conforme o protocolo e a capacidade do equipamento.

**Modo ativo — Solicitação de peso:**

O aplicativo envia o comando apropriado para a balança solicitando o peso atual e aguarda a resposta.

**Modo passivo — Recebimento automático:**

O aplicativo permanece escutando a conexão, aguardando que a balança envie os dados espontaneamente ou após acionamento físico no equipamento.

O modo de comunicação deverá ser configurável conforme a balança utilizada.

Não restrinja toda a arquitetura a um único fabricante.

Utilize adaptadores para diferentes protocolos.

### 7.2. Serviço centralizado de balanças

O módulo Balança Rápida e a tela de vendas deverão compartilhar a mesma infraestrutura de comunicação.

Não implemente duas soluções independentes de comunicação serial.

Crie um serviço centralizado responsável por:

- Listar equipamentos e portas disponíveis.
- Gerenciar conexões.
- Aplicar configurações.
- Solicitar leituras.
- Receber dados.
- Interpretar protocolos.
- Validar informações.
- Emitir eventos de peso.
- Gerenciar sessões de pesagem.
- Reconectar equipamentos.
- Controlar acesso concorrente à porta.

Garanta que dois módulos não utilizem simultaneamente a mesma conexão de maneira incompatível.

A comunicação deverá acontecer no processo principal do Electron ou em um processo auxiliar dedicado.

O renderer React não deverá acessar diretamente as portas seriais.

---

## 8. Pesagem automática dentro do PDV

Este é um requisito central da experiência operacional do novo desktop.

O operador não deverá precisar abrir manualmente o módulo Balança Rápida para vender um produto por peso.

O próprio PDV deverá identificar automaticamente quando um produto exige pesagem.

### 8.1. Fluxo ao bipar um produto convencional

1. O leitor envia o código de barras.
2. O PDV identifica o produto no SQLite.
3. O sistema verifica que o produto é vendido por unidade.
4. O produto é adicionado diretamente à venda.
5. Os totalizadores são atualizados.
6. O sistema permanece aguardando o próximo código.

### 8.2. Fluxo ao bipar um produto vendido por peso

1. O leitor envia o código de barras.
2. O PDV identifica o produto no SQLite.
3. O sistema verifica que o produto é vendido por peso e necessita de pesagem.
4. Um diálogo dinâmico de pesagem é aberto automaticamente sobre a tela de vendas.
5. O sistema identifica a balança configurada.
6. O sistema solicita o peso ou aguarda que a balança envie os dados.
7. O peso é exibido em tempo real.
8. O valor do produto é calculado automaticamente.
9. O peso é confirmado.
10. O produto é adicionado à venda.
11. O diálogo é fechado.
12. O PDV volta imediatamente ao estado de leitura de códigos de barras.

O operador não deverá precisar selecionar manualmente uma opção de pesagem.

A identificação deverá acontecer com base nas configurações reais do produto sincronizadas com o backend.

### 8.3. Diálogo dinâmico de pesagem

Desenvolva um diálogo compacto, rápido e moderno, seguindo a identidade visual do STARRP Desktop.

O diálogo deverá ser exibido sobre a tela de vendas, sem navegar para outra página.

Apresente:

- Nome do produto.
- Código do produto.
- Unidade de medida.
- Preço por quilograma.
- Peso atual.
- Peso bruto, quando disponível.
- Tara, quando aplicável.
- Peso líquido.
- Valor total calculado.
- Status da conexão.
- Identificação da balança.
- Indicador de estabilidade, quando suportado pelo protocolo.
- Indicador de espera por leitura.
- Botão de confirmação.
- Botão para solicitar nova leitura.
- Botão de cancelamento.

O peso deverá possuir destaque visual.

O valor deverá ser atualizado dinamicamente sempre que uma nova leitura válida for recebida.

Exemplo:

- Produto: Buffet por kg.
- Preço por kg: R$ 69,90.
- Peso líquido: 0,450 kg.
- Valor calculado: R$ 31,46.

Utilize precisão decimal apropriada e regras consistentes de arredondamento monetário.

### 8.4. Estados do diálogo

O diálogo deverá possuir estados operacionais claros:

- Inicializando comunicação.
- Aguardando balança.
- Aguardando leitura.
- Recebendo dados.
- Peso instável.
- Peso válido.
- Peso confirmado.
- Erro de comunicação.
- Timeout.
- Balança desconectada.

Não bloqueie a interface enquanto aguarda respostas do equipamento.

Não apresente valores simulados como implementação definitiva.

### 8.5. Confirmação de pesagem

Implemente duas modalidades configuráveis.

**Confirmação manual:**

O operador aguarda uma leitura válida e pressiona Enter ou seleciona a opção de confirmação.

**Confirmação automática:**

Quando uma leitura válida e estável for identificada, conforme o protocolo do equipamento, o produto será automaticamente adicionado à venda.

A confirmação automática deverá ser opcional.

Utilize uma identificação única para cada sessão de pesagem.

Evite:

- Inclusão duplicada.
- Reutilização de pesos anteriores.
- Associação do peso ao produto incorreto.
- Confirmação de peso instável, quando detectável.
- Confirmação de peso negativo.
- Confirmação de peso zerado.
- Processamento de leituras atrasadas.
- Inclusão de produtos após cancelamento do diálogo.

Quando a balança não fornecer informações suficientes para determinar a estabilidade, utilize uma política segura de confirmação manual.

### 8.6. Leitura de outro produto durante a pesagem

O serviço de captura de códigos de barras deverá continuar atento aos eventos recebidos, mas respeitar o contexto da pesagem.

Não permita que uma nova leitura substitua silenciosamente o produto que está sendo pesado.

Caso outro código seja recebido durante uma pesagem:

- Informe o operador; ou
- Utilize uma fila explícita e controlada de leituras, caso essa opção esteja habilitada.

Não adicione produtos incorretamente nem descarte leituras sem fornecer feedback adequado.

Após confirmar ou cancelar a pesagem, retorne imediatamente ao fluxo normal do PDV.

### 8.7. Tratamento de falhas

Implemente tratamento para:

- Balança desconectada.
- Porta serial ocupada.
- Porta inexistente.
- Timeout.
- Dados incompletos.
- Dados inválidos.
- Mensagens fragmentadas.
- Pesos instáveis.
- Leituras repetidas.
- Falhas de comunicação.
- Reconexão automática.

A operação de pesagem deverá funcionar completamente offline.

---

## 9. Etiquetas de produtos pesáveis

Além da comunicação direta com balanças, o PDV deverá suportar etiquetas de códigos de barras produzidas por balanças comerciais.

Os códigos poderão conter:

- Prefixo.
- Código do produto.
- Peso.
- Preço total.
- Dígito verificador.

Os formatos deverão ser configuráveis conforme o fabricante e o estabelecimento.

O PDV deverá distinguir automaticamente:

1. Código de barras convencional.
2. Produto vendido por peso que exige pesagem.
3. Etiqueta contendo o peso do produto.
4. Etiqueta contendo o preço total.

Quando uma etiqueta já fornecer os dados necessários para a venda, não abra desnecessariamente o diálogo de pesagem.

A interpretação deverá respeitar o formato configurado, as unidades de medida e as regras de precisão.

Não presuma que todas as etiquetas possuem o mesmo formato.

---

## 10. Preservação do módulo Balança Rápida

O módulo Balança Rápida deverá continuar existindo como uma funcionalidade independente.

Não substitua nem remova esse módulo devido à integração da balança diretamente no PDV.

Estude o funcionamento atual no desktop Flutter do StarChef e preserve suas funcionalidades e regras de negócio.

Adapte sua interface à identidade visual do STARRP Desktop.

A Balança Rápida deverá continuar atendendo aos fluxos de pedidos por peso existentes, independentemente da tela principal de vendas.

Quando compatível com o fluxo atual, preserve:

- Criação rápida de pedidos.
- Pesagem.
- Associação com comandas.
- Identificação de pedidos.
- Impressão de comprovantes ou etiquetas.
- Recuperação de pedidos.
- Finalização posterior no caixa.

O módulo Balança Rápida e o PDV deverão compartilhar:

- Serviço de comunicação com balanças.
- Adaptadores de protocolos.
- Configurações.
- Interpretadores de dados.
- Regras de cálculo.
- Controle de sessões de pesagem.

Na primeira versão Standalone, os pedidos deverão permanecer disponíveis no banco local.

O compartilhamento de pedidos offline entre computadores diferentes deverá ser tratado futuramente pela arquitetura Local Hub.

---

## 11. Funcionalidades específicas de restaurantes

Além do PDV tradicional, preserve as funcionalidades existentes no StarChef, conforme as regras de negócio atuais.

Considere:

- Mesas.
- Comandas.
- Pedidos.
- Balcão.
- Delivery.
- Consumo interno.
- Adicionais.
- Observações.
- Impressão de pedidos na cozinha.
- Divisão de contas.
- Transferência de pedidos.
- Fechamento de comandas.
- Pedidos por peso.
- Balança Rápida.

Organize os módulos de maneira que o estabelecimento possa utilizar tanto o PDV tradicional quanto os fluxos de atendimento de restaurante.

O modo PDV não deverá obrigar o operador a criar uma mesa ou comanda para realizar uma venda simples.

Não comprometa a velocidade da frente de caixa para acomodar funcionalidades administrativas.

---

## 12. Arquitetura Offline-First

O SQLite deverá ser o banco de dados operacional local do aplicativo.

As operações comerciais deverão acontecer primeiramente no banco local, independentemente da disponibilidade do backend.

O aplicativo deverá permitir, após seu provisionamento inicial:

- Autenticação offline de operadores previamente autorizados.
- Consulta de produtos.
- Consulta de preços.
- Consulta de informações tributárias.
- Abertura de caixa.
- Fechamento de caixa.
- Sangria.
- Suprimento.
- Registro de vendas.
- Registro de pedidos.
- Pesagem.
- Leitura de códigos de barras.
- Registro de pagamentos compatíveis com operação offline.
- Emissão fiscal em contingência quando legalmente aplicável.
- Impressão.
- Consulta de operações locais.

Não utilize localStorage como banco de dados operacional.

Toda operação importante deverá ser persistida em disco.

O sistema deverá ser projetado para recuperar operações após:

- Fechamento inesperado.
- Reinicialização.
- Queda de energia.
- Perda de internet.
- Indisponibilidade do backend.
- Falhas no comunicador fiscal.

Utilize transações nas operações críticas.

Configure o SQLite adequadamente, incluindo migrations, índices, constraints, integridade referencial, estratégias de durabilidade e mecanismos de recuperação.

Não mantenha informações críticas exclusivamente em memória.

---

## 13. Autenticação e provisionamento do estabelecimento

O StarChef Desktop deverá utilizar a autenticação do backend existente.

O primeiro login e provisionamento de um novo terminal deverão exigir conexão com o backend.

Ao autenticar o usuário, o aplicativo deverá identificar automaticamente a loja ou estabelecimento ao qual ele está vinculado.

Caso o usuário possua acesso autorizado a mais de uma loja, permita selecionar o estabelecimento.

### 13.1. Fluxo de inicialização online

1. Autenticar o usuário no backend StarChef.
2. Identificar suas permissões.
3. Identificar a loja correspondente.
4. Identificar ou registrar o terminal autorizado.
5. Obter as configurações comerciais da loja.
6. Obter as configurações fiscais da loja.
7. Obter os dados necessários ao emissor fiscal local.
8. Obter o catálogo de produtos.
9. Obter preços.
10. Obter configurações tributárias.
11. Obter formas de pagamento.
12. Obter configurações operacionais.
13. Persistir as informações necessárias localmente.
14. Configurar o emissor fiscal ACBr.
15. Inicializar os serviços locais.
16. Validar as condições operacionais.
17. Liberar as funcionalidades conforme as permissões.

Analise os endpoints existentes antes de criar novas rotas.

Caso necessário, proponha um endpoint de bootstrap específico para o desktop, preservando a arquitetura do backend.

### 13.2. Login offline

Após o primeiro provisionamento, permita autenticação offline de operadores previamente autorizados, respeitando políticas de validade e segurança.

Utilize:

- Identidade local do estabelecimento.
- Permissões previamente sincronizadas.
- Credenciais offline protegidas.
- Configurações comerciais locais.
- Configurações fiscais locais.
- Produtos e preços locais.

Não armazene senhas de usuários em texto puro.

Defina políticas para expiração das permissões offline, revogação de acesso e revalidação após o restabelecimento da conexão.

A indisponibilidade temporária do backend não deverá impedir o funcionamento do estabelecimento previamente provisionado, dentro das políticas estabelecidas.

---

## 14. Carregamento automático das configurações fiscais

Os dados necessários para emissão fiscal deverão ser obtidos automaticamente do backend StarChef durante o login e provisionamento.

Os dados deverão corresponder exclusivamente à loja associada ao usuário autenticado e ao terminal autorizado.

Não obrigue o usuário a cadastrar novamente informações fiscais que já estejam presentes no backend.

### 14.1. Dados fiscais

Sincronize os dados necessários e disponíveis, incluindo:

- CNPJ.
- Razão social.
- Nome fantasia.
- Inscrição estadual.
- Endereço fiscal.
- Município.
- Código IBGE.
- UF.
- Regime tributário.
- CRT.
- Ambiente de emissão.
- Certificado digital A1.
- Senha do certificado.
- CSC.
- Identificador do CSC.
- Série fiscal atribuída ao terminal.
- Configuração de numeração fiscal.
- Configurações de DANFE.
- Configurações tributárias dos produtos.
- NCM.
- CEST.
- CFOP.
- CST.
- CSOSN.
- ICMS.
- PIS.
- COFINS.
- Demais informações exigidas pelos schemas e regras tributárias vigentes, incluindo os campos relacionados à reforma tributária quando aplicáveis.

Utilize os modelos reais do StarChef como fonte de referência.

Não invente campos, endpoints ou estruturas sem analisar o backend.

O provisionamento de certificados e segredos fiscais deverá acontecer somente para terminais autorizados.

### 14.2. Configuração automática do ACBr

Após receber os dados fiscais da loja, o aplicativo deverá configurar automaticamente o comunicador ACBr local.

O operador não deverá precisar:

- Instalar outro programa.
- Abrir um comunicador separadamente.
- Configurar manualmente a ACBrLib.
- Informar novamente o CNPJ.
- Informar novamente o CSC.
- Digitar a senha do certificado em cada inicialização.
- Configurar novamente os dados tributários já cadastrados.

As configurações deverão ser persistidas de forma segura e reutilizadas durante a operação offline.

### 14.3. Atualização das configurações

Sempre que houver conexão com o backend, verifique alterações nas configurações do estabelecimento.

Sincronize:

- Alterações de preços.
- Alterações cadastrais.
- Alterações tributárias.
- Renovação do certificado digital.
- Alterações do CSC.
- Permissões.
- Configurações operacionais.
- Configurações fiscais.

Utilize versionamento das configurações.

Não altere retroativamente as informações tributárias dos documentos já emitidos.

Preserve os dados efetivamente utilizados na emissão de cada documento.

Nunca sobrescreva indiscriminadamente a sequência fiscal local com valores retornados pelo backend.

### 14.4. Isolamento entre lojas

Garanta isolamento dos dados entre estabelecimentos.

Um usuário autenticado em uma loja não deverá utilizar informações fiscais de outra loja sem autorização explícita.

Caso exista alternância entre estabelecimentos, implemente isolamento de:

- Bancos locais.
- Credenciais.
- Certificados.
- CSC.
- Configurações.
- Séries fiscais.
- Filas.
- Documentos.
- Pedidos.
- Vendas.

Nunca atribua documentos pendentes de uma loja a outra.

---

## 15. Emissor fiscal exclusivamente local

Este é um requisito arquitetural obrigatório.

O StarChef Desktop deverá utilizar exclusivamente o emissor fiscal local incorporado ao aplicativo, independentemente da disponibilidade da internet ou do backend.

Não implemente alternância entre emissor local e emissor remoto.

Mesmo quando o backend estiver online, a emissão deverá acontecer localmente.

O desktop não deverá solicitar ao backend que gere, assine ou autorize documentos fiscais originados nesse aplicativo.

Toda a operação fiscal deverá acontecer por meio do App Fiscal ACBr integrado ao StarChef Desktop.

### 15.1. Integração do comunicador fiscal

Inicialmente, priorize a utilização do comunicador fiscal existente como um processo local gerenciado pelo Electron.

O usuário deverá instalar apenas o StarChef Desktop.

O instalador deverá incluir:

- Comunicador fiscal.
- Bibliotecas ACBr.
- Dependências nativas.
- Schemas necessários.
- Recursos de impressão.
- Demais componentes necessários.

O Electron deverá gerenciar:

- Inicialização.
- Encerramento seguro.
- Monitoramento de disponibilidade.
- Reinicialização em caso de falha.
- Comunicação local protegida.
- Compatibilidade de versões.
- Distribuição de dependências.

A API fiscal local deverá ficar restrita às interfaces e processos autorizados.

Não exponha desnecessariamente o comunicador fiscal à rede externa.

### 15.2. Responsabilidades do módulo fiscal local

- Gerar documentos fiscais.
- Validar informações.
- Assinar XMLs.
- Comunicar-se diretamente com a SEFAZ.
- Transmitir documentos.
- Processar autorizações.
- Processar rejeições.
- Emitir em contingência quando legalmente aplicável.
- Gerar DANFE.
- Consultar documentos.
- Consultar protocolos.
- Processar cancelamentos.
- Processar inutilizações.
- Gerenciar pendências.
- Realizar reconciliação fiscal.

Caso o comunicador atual não possua persistência própria, implemente essa responsabilidade na camada fiscal do desktop.

O módulo fiscal completo deverá garantir o armazenamento durável dos documentos e seus estados.

---

## 16. Fluxo de emissão fiscal

### 16.1. Emissão normal

Quando a comunicação com a SEFAZ estiver disponível:

1. Registrar a venda localmente.
2. Preparar os dados fiscais.
3. Gerar o documento pelo ACBr local.
4. Assinar digitalmente o XML.
5. Persistir os dados necessários para recuperação da operação.
6. Transmitir diretamente para a SEFAZ.
7. Processar a autorização.
8. Armazenar o XML autorizado e o protocolo.
9. Gerar e imprimir o DANFE.
10. Registrar o documento na fila de sincronização comercial.
11. Enviar o documento fiscal já produzido ao backend.

O backend não deverá participar da emissão.

### 16.2. Emissão em contingência

Quando houver impossibilidade técnica de transmissão ou obtenção da autorização da SEFAZ, e a legislação aplicável permitir:

1. Registrar a venda localmente.
2. Gerar a NFC-e em contingência.
3. Assinar digitalmente o XML.
4. Persistir o documento fiscal.
5. Registrar o motivo e a data da contingência.
6. Imprimir o DANFE de contingência.
7. Registrar o documento na fila fiscal.
8. Continuar a operação do estabelecimento.
9. Transmitir o documento quando a comunicação for restabelecida.
10. Processar a autorização.
11. Atualizar o documento armazenado.
12. Sincronizar o estado fiscal com o backend.

Não utilize contingência como modalidade padrão de emissão.

A modalidade deverá ser escolhida conforme as condições técnicas e as regras fiscais aplicáveis.

A indisponibilidade do backend StarChef, por si só, não deverá obrigar a emissão em contingência quando o emissor local conseguir acessar a SEFAZ.

### 16.3. Comportamento conforme a conectividade

**Backend online e SEFAZ disponível:**

- Emissor ACBr local.
- Emissão normal.
- Autorização direta pela SEFAZ.
- Envio do documento pronto ao backend.

**Backend offline e SEFAZ disponível:**

- Emissor ACBr local.
- Emissão normal.
- Autorização direta pela SEFAZ.
- Armazenamento local.
- Envio posterior ao backend.

**Backend online e SEFAZ indisponível:**

- Emissor ACBr local.
- Contingência quando legalmente aplicável.
- Armazenamento local.
- Possibilidade de sincronizar o documento pendente com seu status correto.
- Transmissão fiscal posterior.
- Atualização do backend após autorização.

**Sem internet:**

- Operação comercial local.
- Emissor ACBr local.
- Contingência quando legalmente aplicável.
- Armazenamento dos documentos.
- Impressão.
- Processamento posterior das filas.

O emissor deverá ser sempre local.

Somente a modalidade fiscal poderá mudar entre emissão normal e contingência.

### 16.4. Tratamento de situações fiscais

Implemente tratamento específico para:

- Rejeições.
- Timeout.
- Resultado desconhecido.
- Duplicidade.
- Falha de assinatura.
- Certificado vencido.
- Configuração fiscal inválida.
- CSC inválido.
- Cancelamentos.
- Inutilizações.
- Séries fiscais.
- Numeração fiscal.
- Documentos pendentes.
- Prazos de transmissão.
- Reconciliação.
- Alterações de schemas.
- Atualizações de regras tributárias.

Rejeições tributárias não deverão ser tratadas automaticamente como justificativa para contingência.

Nunca gere automaticamente um novo documento sem verificar a possibilidade de autorização de uma tentativa anterior.

Não reutilize indevidamente números fiscais já transmitidos.

Respeite os procedimentos legais de regularização quando houver documentos emitidos em duplicidade ou tentativas com resultados desconhecidos.

### 16.5. Numeração fiscal

Implemente controle confiável de séries e numeração fiscal.

Considere:

- Séries atribuídas aos terminais.
- Reserva e controle de numeração.
- Persistência local.
- Controle transacional.
- Recuperação após falhas.
- Reconciliação com o backend.
- Documentos emitidos offline.
- Inutilização de números, quando necessária e legalmente permitida.

Evite colisões entre emissores e terminais.

Não permita que uma sincronização sobrescreva números já utilizados localmente.

### 16.6. Conformidade fiscal

Valide a implementação considerando:

- Legislação vigente.
- Regras da UF do estabelecimento.
- Ajustes SINIEF aplicáveis.
- Manual de Orientação do Contribuinte.
- Notas técnicas vigentes.
- Regras de contingência offline da NFC-e.
- Prazos de transmissão.
- Schemas oficiais.

O fluxo principal deste projeto considera NFC-e modelo 65.

Não aplique indiscriminadamente as mesmas regras de contingência à NF-e modelo 55.

Realize testes fiscais em ambiente de homologação antes de habilitar emissões em produção.

---

## 17. Envio de documentos fiscais prontos ao backend

O backend deverá atuar como centralizador dos documentos fiscais produzidos pelo desktop.

O aplicativo deverá enviar o documento fiscal já gerado localmente, e não uma solicitação para que o backend emita a nota.

Envie, conforme aplicável:

- Identificação da venda.
- Identificação do estabelecimento.
- Identificação do terminal.
- Identificação do operador.
- Chave de acesso.
- Número fiscal.
- Série fiscal.
- XML assinado.
- XML autorizado.
- Protocolo de autorização.
- Data de emissão.
- Tipo de emissão.
- Ambiente.
- Status fiscal.
- Valores tributários.
- Informações de contingência.
- Eventos fiscais.
- Informações de cancelamento.
- Motivos de rejeição.
- Demais metadados necessários.

O backend deverá:

- Receber.
- Validar.
- Verificar a identidade do estabelecimento.
- Verificar duplicidades.
- Armazenar.
- Atualizar o status.
- Disponibilizar os documentos para consultas, relatórios e gestão fiscal.

Não deverá gerar novamente uma nota já produzida pelo desktop.

Caso o documento esteja em contingência, permita armazená-lo inicialmente como pendente e atualizá-lo após sua autorização.

Preserve o histórico fiscal e o vínculo entre o documento e a venda correspondente.

Analise os endpoints fiscais existentes no StarChef e proponha somente as alterações necessárias para receber documentos produzidos localmente.

---

## 18. Sincronização com o backend

Implemente uma camada de sincronização independente da interface gráfica.

O backend continuará responsável pela centralização das informações.

As operações locais não deverão aguardar uma resposta do backend para serem concluídas quando forem tecnicamente compatíveis com operação offline.

Utilize o padrão Transactional Outbox.

Registre os eventos de sincronização na mesma transação das operações comerciais correspondentes, quando aplicável.

Cada evento deverá possuir:

- UUID único.
- Tipo de evento.
- Versão do evento.
- Identificação do estabelecimento.
- Identificação do terminal.
- Identificação do operador.
- Identificação da entidade.
- Dados da operação.
- Data de criação.
- Status.
- Quantidade de tentativas.
- Data da última tentativa.
- Próxima tentativa.
- Motivo da falha.

A sincronização deverá possuir:

- Idempotência.
- Retry automático.
- Exponential backoff.
- Tratamento de conflitos.
- Controle de versões.
- Sincronização incremental.
- Recuperação após reinicialização.
- Ordenação de eventos dependentes.
- Logs operacionais.
- Monitoramento de falhas.
- Confirmação de recebimento pelo backend.

Não implemente apenas uma fila de requisições HTTP.

Utilize eventos de negócio persistentes.

O backend deverá garantir que o reenvio de um mesmo evento não gere duplicidade de:

- Vendas.
- Pedidos.
- Pagamentos.
- Movimentações.
- Documentos fiscais.

Mapeie as APIs existentes antes de propor novos endpoints.

Considere endpoints específicos de push e pull caso a arquitetura atual necessite dessa adaptação.

---

## 19. Filas comerciais e fiscais independentes

O aplicativo deverá possuir duas filas independentes.

### 19.1. Fila comercial

Responsável pela comunicação com o backend StarChef.

Deverá processar:

- Vendas.
- Pedidos.
- Pagamentos.
- Movimentações de caixa.
- Documentos fiscais já produzidos.
- Atualizações de status.
- Demais operações comerciais.

### 19.2. Fila fiscal

Responsável pela comunicação com a SEFAZ por meio do emissor local.

Deverá processar:

- Documentos em contingência.
- Transmissões pendentes.
- Consultas de autorização.
- Reconciliação.
- Eventos fiscais pendentes.
- Regularizações aplicáveis.

Uma falha na fila comercial não deverá interromper o processamento da fila fiscal.

Uma falha na fila fiscal não deverá impedir a sincronização de operações comerciais que possam ser enviadas.

Não confunda uma venda sincronizada com uma NFC-e autorizada.

Cada operação deverá possuir seu próprio estado comercial e fiscal.

### 19.3. Monitoramento de pendências

Crie uma tela de monitoramento contendo:

- Operações comerciais pendentes.
- Operações sincronizadas.
- Documentos aguardando autorização.
- Documentos autorizados.
- Documentos rejeitados.
- Documentos em contingência.
- Erros de comunicação.
- Prazos fiscais.
- Histórico de tentativas.
- Última sincronização.
- Possibilidade de intervenção manual autorizada.

Priorize a clareza das pendências fiscais que exigem atenção.

---

## 20. Banco de dados local

Analise os modelos existentes no backend e desenvolva uma estrutura local compatível.

Considere inicialmente entidades como:

- users
- user_permissions
- terminals
- establishments
- products
- product_categories
- product_prices
- product_taxes
- customers
- orders
- order_items
- sales
- sale_items
- payments
- payment_methods
- cash_sessions
- cash_movements
- suspended_sales
- tables
- weighing_sessions
- scale_settings
- barcode_settings
- hardware_settings
- fiscal_settings
- fiscal_documents
- fiscal_events
- fiscal_sequences
- fiscal_queue
- sync_outbox
- sync_state
- audit_logs
- settings

Essas entidades são sugestões iniciais.

Adapte a estrutura conforme os modelos reais do StarChef.

Não duplique entidades desnecessariamente.

Implemente:

- Migrations.
- Índices.
- Constraints.
- Chaves estrangeiras.
- Controle de integridade.
- Versionamento.
- Transações.
- Backup e recuperação.
- Estratégias de retenção de documentos.
- Separação de informações sensíveis.

Não armazene valores monetários utilizando cálculos imprecisos de ponto flutuante.

Utilize representações adequadas para:

- Dinheiro.
- Quantidades fracionadas.
- Peso.
- Descontos.
- Tributos.
- Arredondamentos fiscais.

---

## 21. Integração com hardware

Prepare uma arquitetura modular para comunicação com:

- Impressoras térmicas.
- Impressoras ESC/POS.
- Leitores de código de barras.
- Balanças comerciais.
- Gavetas de dinheiro.
- Displays de cliente.
- Impressoras de cozinha.
- Equipamentos de pagamento.
- TEF, quando aplicável.

Os detalhes de comunicação deverão permanecer fora dos componentes React.

Crie interfaces e adaptadores que permitam adicionar equipamentos sem alterar as regras centrais do PDV.

Utilize os módulos existentes no desktop Flutter como referência.

Implemente configurações de hardware com opções para:

- Identificar equipamentos.
- Listar portas.
- Configurar comunicação.
- Testar conexão.
- Testar impressão.
- Testar leitura de balança.
- Visualizar dados recebidos da balança para diagnóstico autorizado.
- Testar leitura de códigos de barras.
- Selecionar modo ativo ou passivo.
- Configurar formatos de etiquetas.
- Definir equipamentos padrão.

Garanta que os serviços de hardware funcionem offline.

---

## 22. Segurança

Utilize boas práticas de segurança do Electron.

Obrigatoriamente:

- Context Isolation habilitado.
- Node Integration desabilitado no renderer.
- Sandbox habilitado quando compatível.
- Comunicação IPC tipada e validada.
- Preload com exposição mínima de funcionalidades.
- Content Security Policy.
- Validação de entradas.
- Controle de permissões.
- Logs de auditoria.
- Proteção de credenciais.
- Proteção de arquivos locais.
- Proteção da API fiscal.
- Isolamento entre estabelecimentos.

A interface React não deverá acessar diretamente:

- Banco de dados.
- Sistema de arquivos.
- Portas seriais.
- Bibliotecas fiscais.
- Certificado digital.
- Senhas.
- CSC.
- Credenciais administrativas.

### 22.1. Segurança fiscal

Certificados digitais, senhas e CSC não deverão ser armazenados em texto puro no SQLite, localStorage ou arquivos desprotegidos.

Utilize armazenamento criptografado e mecanismos seguros disponibilizados pelo sistema operacional.

O provisionamento de credenciais fiscais deverá ser restrito aos terminais autorizados pelo backend.

Não envie certificados, senhas ou CSC para:

- Logs.
- Telemetria.
- Mensagens de erro.
- Eventos comerciais.
- Renderer React.

Proteja também os documentos fiscais e dados dos consumidores.

### 22.2. Segurança da área de transferência

O monitoramento do clipboard deverá ficar limitado ao contexto operacional do PDV.

Não utilize o serviço como monitoramento geral das atividades do usuário.

Descarte conteúdos incompatíveis imediatamente.

Não envie conteúdos arbitrários ao backend.

Não mantenha histórico desnecessário da área de transferência.

---

## 23. Organização e arquitetura do projeto

Utilize o STARRP Desktop como referência arquitetural principal.

Separe claramente:

- Processo principal do Electron.
- Preload.
- Renderer React.
- Comunicação IPC.
- Banco de dados.
- Repositórios.
- Serviços.
- Domínio.
- Regras de negócio.
- Módulo fiscal.
- Módulo de sincronização.
- Autenticação.
- Integração com hardware.
- Serviço de balanças.
- Serviço de códigos de barras.
- Serviço de clipboard.
- Componentes visuais.
- Páginas.
- Layouts.
- Stores.
- Hooks.
- Tipos compartilhados.
- Testes.

Evite colocar regras de negócio diretamente dentro dos componentes React.

Considere serviços como:

- AuthService.
- BootstrapService.
- DatabaseService.
- ProductService.
- ProductLookupService.
- SaleService.
- OrderService.
- PaymentService.
- CashService.
- FiscalService.
- FiscalConfigService.
- FiscalQueueService.
- FiscalSequenceService.
- FiscalReconciliationService.
- SyncService.
- OutboxService.
- HardwareManager.
- PrinterService.
- ScaleManager.
- ScaleService.
- ScaleProtocolAdapter.
- SerialConnectionManager.
- WeighingSessionService.
- BarcodeService.
- BarcodeParser.
- BarcodeCaptureService.
- ClipboardService.
- ShortcutManager.

Esses nomes são sugestões.

Adapte a nomenclatura e a organização aos padrões reais do STARRP.

Não introduza abstrações desnecessárias.

### 23.1. Estrutura inicial sugerida

    desktop/
      src/
        main/
          database/
          repositories/
          domain/
          services/
          auth/
          fiscal/
          sync/
          hardware/
            scales/
            printers/
            barcode/
            clipboard/
          ipc/
          security/
        preload/
        renderer/
          components/
          layouts/
          pages/
            pdv/
            balanca-rapida/
            caixa/
            pedidos/
            comandas/
            fiscal/
            sincronizacao/
            configuracoes/
          features/
          stores/
          hooks/
          styles/
        shared/
          types/
          contracts/
          constants/
      resources/
        fiscal/
          libs/
          schemas/
      tests/
      docs/
      package.json

Não adote essa estrutura cegamente.

Primeiro compare com o STARRP e mantenha a padronização arquitetural sempre que possível.

---

## 24. Distribuição do aplicativo

O StarChef Desktop deverá ser distribuído por meio de um instalador unificado.

O usuário não deverá instalar manualmente:

- Node.js.
- SQLite.
- ACBrLib.
- Comunicador fiscal.
- Dependências internas do aplicativo.

O instalador deverá incorporar os componentes necessários, respeitando suas licenças e requisitos de distribuição.

Implemente:

- Instalador Windows.
- Identidade visual do aplicativo.
- Ícone.
- Atalhos.
- Versionamento.
- Atualizações automáticas.
- Verificação de integridade.
- Controle de compatibilidade entre versões.
- Estratégia de migrations.
- Backup antes de atualizações críticas.
- Recuperação em caso de falha de atualização.

Não permita que atualizações interrompam uma venda ou emissão fiscal em andamento.

Preserve os bancos locais, configurações e filas pendentes durante atualizações.

Mantenha o App Fiscal ACBr versionado de forma independente, permitindo seu reaproveitamento em outros projetos.

---

## 25. Escalabilidade futura — Múltiplos terminais

Prepare a arquitetura para suportar futuramente dois modos de operação.

### 25.1. Standalone

Um único computador contendo:

- PDV.
- SQLite.
- Emissor fiscal.
- Serviços de hardware.
- Fila fiscal.
- Fila comercial.
- Sincronização.

Esse deverá ser o modo implementado inicialmente.

### 25.2. Local Hub

Modo futuro destinado a estabelecimentos com múltiplos terminais.

O Local Hub deverá permitir comunicação pela rede local mesmo durante indisponibilidade da internet.

Considere futuramente:

- Múltiplos caixas.
- Estações de pesagem.
- Terminais de atendimento.
- Comandas compartilhadas.
- Pedidos compartilhados.
- Impressoras de cozinha.
- KDS.
- Sincronização local.
- Coordenação de operações.
- Controle de séries fiscais.

Não utilize um arquivo SQLite compartilhado diretamente por pasta de rede como solução de concorrência entre computadores.

Implemente futuramente uma infraestrutura local adequada para comunicação e consistência.

Não aumente desnecessariamente a complexidade da primeira versão tentando implementar toda essa infraestrutura imediatamente.

Entretanto, evite decisões arquiteturais que impeçam essa expansão.

---

## 26. Testes obrigatórios

Implemente testes unitários, de integração e end-to-end conforme a evolução do projeto.

### 26.1. Testes do PDV

- Inclusão de produtos.
- Produtos inexistentes.
- Quantidades.
- Descontos.
- Acréscimos.
- Cancelamento de itens.
- Cancelamento de vendas.
- Suspensão e recuperação de vendas.
- Múltiplos pagamentos.
- Troco.
- Totalizadores.
- Atalhos de teclado.
- Recuperação de uma venda após reinicialização.

### 26.2. Testes de códigos de barras

- Leitura por teclado.
- Leitura pela área de transferência.
- Leituras consecutivas.
- Mesmo produto bipado repetidamente.
- Duplicidade entre canais de leitura.
- Produtos convencionais.
- Produtos pesáveis.
- Etiquetas contendo peso.
- Etiquetas contendo preço.
- Código inválido.
- Leitura durante diálogos.
- Restauração do contexto de leitura após operações.

### 26.3. Testes de balanças

- Comunicação ativa.
- Comunicação passiva.
- Formatos reais utilizados pelo módulo Balança Rápida.
- Mensagens fragmentadas.
- Dados inválidos.
- Peso instável.
- Peso zerado.
- Peso negativo.
- Timeout.
- Desconexão.
- Reconexão.
- Leituras repetidas.
- Abertura automática do diálogo ao bipar produto pesável.
- Atualização dinâmica do peso.
- Confirmação manual.
- Confirmação automática.
- Cancelamento da pesagem.
- Nova leitura de produto durante uma pesagem.
- Compartilhamento do serviço entre PDV e Balança Rápida.

### 26.4. Testes offline

- Backend indisponível.
- Internet indisponível.
- Login offline autorizado.
- Venda offline.
- Pesagem offline.
- Impressão offline.
- Reinicialização inesperada.
- Recuperação de operações pendentes.
- Restabelecimento da conexão.
- Sincronização automática.
- Reenvio sem duplicidade.

### 26.5. Testes fiscais

- Emissão normal pelo emissor local.
- Emissão com backend indisponível.
- Emissão em contingência quando aplicável.
- Transmissão posterior.
- Timeout com resultado desconhecido.
- Consulta de situação.
- Duplicidade.
- Rejeições.
- Cancelamento.
- Inutilização.
- Certificado vencido.
- Recuperação de XML.
- Controle de séries.
- Controle de numeração.
- Atualização do status no backend.
- Envio do documento pronto.
- Recuperação após falha durante a emissão.

Realize os testes fiscais em ambiente de homologação.

### 26.6. Testes de segurança

- Isolamento entre lojas.
- Proteção de certificados.
- Proteção de credenciais.
- Permissões.
- Comunicação IPC.
- Acesso à API fiscal.
- Revogação de terminal.
- Proteção da área de transferência.
- Acesso não autorizado a documentos fiscais.

---

## 27. Etapas de desenvolvimento

Desenvolva o projeto progressivamente.

### Fase 1 — Análise e fundação

- Analisar os três repositórios.
- Identificar componentes reutilizáveis do STARRP.
- Mapear funcionalidades do Flutter.
- Mapear endpoints do backend.
- Mapear entidades.
- Estudar o módulo Balança Rápida.
- Analisar o comunicador fiscal.
- Definir a arquitetura.
- Definir a estrutura de pastas.
- Inicializar Electron, React e TypeScript.
- Configurar o ambiente.
- Configurar o layout base seguindo o STARRP.

### Fase 2 — Interface principal do PDV

- Implementar layout profissional de frente de caixa.
- Implementar tabela de produtos.
- Implementar totalizadores.
- Implementar atalhos.
- Implementar busca de produtos.
- Implementar gerenciamento de itens.
- Implementar diálogos.
- Implementar pagamentos.
- Implementar abertura e fechamento de caixa.
- Implementar suspensão e recuperação de vendas.

### Fase 3 — Banco de dados e operação local

- Configurar SQLite.
- Criar migrations.
- Implementar repositórios.
- Implementar regras de negócio.
- Implementar persistência de vendas.
- Implementar persistência de pedidos.
- Implementar pagamentos.
- Implementar operações de caixa.
- Implementar recuperação após falhas.

### Fase 4 — Leitores e balanças

- Implementar serviço de captura de códigos.
- Implementar monitoramento do clipboard.
- Implementar gerenciamento de foco.
- Implementar tratamento de duplicidades.
- Reaproveitar protocolos do Balança Rápida.
- Implementar comunicação ativa.
- Implementar comunicação passiva.
- Implementar serviço centralizado de balanças.
- Implementar diálogo dinâmico de pesagem.
- Implementar acionamento automático ao bipar produtos pesáveis.
- Implementar etiquetas de balanças.
- Migrar o módulo Balança Rápida independente.

### Fase 5 — Autenticação e integração com backend

- Implementar login.
- Identificar a loja.
- Implementar provisionamento do terminal.
- Obter configurações comerciais.
- Obter configurações fiscais.
- Sincronizar produtos.
- Sincronizar preços.
- Sincronizar tributos.
- Implementar login offline.
- Implementar versionamento de configurações.

### Fase 6 — Integração fiscal

- Incorporar o comunicador ACBr.
- Gerenciar seu processo local.
- Configurar automaticamente o emissor.
- Implementar emissão exclusivamente local.
- Implementar emissão normal.
- Implementar contingência.
- Implementar armazenamento de XMLs.
- Implementar numeração fiscal.
- Implementar fila fiscal.
- Implementar reconciliação.
- Implementar envio dos documentos prontos ao backend.
- Testar em homologação.

### Fase 7 — Sincronização

- Implementar Transactional Outbox.
- Implementar fila comercial.
- Implementar sincronização incremental.
- Implementar idempotência.
- Implementar tratamento de conflitos.
- Implementar retries.
- Implementar atualização de status fiscal.
- Implementar monitoramento de pendências.

### Fase 8 — Funcionalidades complementares

- Mesas.
- Comandas.
- Pedidos.
- Balcão.
- Delivery.
- Impressão de cozinha.
- Gavetas de dinheiro.
- Relatórios locais.
- Demais funcionalidades existentes.

### Fase 9 — Distribuição e qualidade

- Executar testes.
- Corrigir falhas.
- Validar operação offline.
- Validar integração com hardware real.
- Validar emissão fiscal em homologação.
- Criar instalador Windows.
- Implementar atualizações.
- Documentar instalação.
- Documentar arquitetura.
- Documentar configuração de equipamentos.
- Documentar integração com o backend.

---

## 28. Regras obrigatórias de desenvolvimento

- Não reescreva o backend inteiro.
- Não remova o desktop Flutter durante a migração.
- Não altere funcionalidades existentes sem justificativa.
- Não invente endpoints sem verificar os repositórios.
- Não invente protocolos de comunicação com balanças.
- Não invente formatos de dados fiscais.
- Não utilize dados mockados como implementação definitiva.
- Não dependa do backend para concluir operações locais compatíveis com o modo offline.
- Não dependa do backend para emitir documentos fiscais.
- Utilize exclusivamente o emissor fiscal local.
- Utilize o emissor local mesmo quando houver conexão com a internet.
- Envie documentos fiscais já produzidos ao backend.
- Não permita que o backend emita novamente esses documentos.
- Carregue automaticamente as configurações fiscais da loja durante o login.
- Proteja certificados e credenciais.
- Não utilize contingência como modalidade fiscal permanente.
- Preserve o módulo Balança Rápida.
- Compartilhe a infraestrutura de comunicação entre Balança Rápida e PDV.
- Abra automaticamente o diálogo de pesagem ao bipar um produto que exige pesagem.
- Mantenha o PDV preparado para receber códigos de barras continuamente.
- Monitore a área de transferência durante o contexto operacional apropriado.
- Não dependa exclusivamente de um input com foco.
- Evite duplicidade de leituras.
- Permita bipar o mesmo produto várias vezes.
- Não bloqueie a interface durante operações de hardware.
- Não coloque regras de negócio dentro dos componentes React.
- Não exponha informações sensíveis no renderer.
- Não introduza abstrações desnecessárias.
- Não desenvolva funcionalidades fora do escopo sem necessidade.
- Preserve a identidade visual do STARRP.
- Priorize desempenho, estabilidade e velocidade operacional.
- Documente decisões arquiteturais importantes.
- Implemente testes para operações críticas.
- Não declare funcionalidades como concluídas sem implementação e validação.

---

## 29. Critérios de aceitação do produto

O projeto deverá ser considerado funcional quando atender aos seguintes cenários.

### Cenário 1 — Venda convencional

O operador abre o PDV, bipa os produtos, realiza o pagamento e conclui a venda sem precisar utilizar o mouse.

O emissor local produz o documento fiscal e o aplicativo envia o documento pronto ao backend.

### Cenário 2 — Produto vendido por peso

O operador bipa um produto vendido por peso.

O sistema identifica automaticamente a necessidade de pesagem, abre um diálogo dinâmico, solicita ou aguarda o peso da balança, calcula o valor e adiciona o produto após confirmação.

O PDV volta automaticamente ao estado de leitura.

### Cenário 3 — Leitor pela área de transferência

O leitor envia um código por meio da área de transferência.

O PDV identifica o novo evento, valida o código e adiciona o produto corretamente, sem exigir que o operador clique em um campo.

### Cenário 4 — Balança Rápida

O operador utiliza o módulo Balança Rápida de forma independente, preservando os fluxos existentes no StarChef.

O módulo compartilha os mesmos serviços de comunicação utilizados pelo PDV.

### Cenário 5 — Backend indisponível

O backend fica indisponível, mas a internet e a SEFAZ continuam funcionando.

O operador realiza vendas normalmente.

O emissor ACBr local autoriza os documentos diretamente na SEFAZ.

Os documentos permanecem armazenados localmente e são sincronizados posteriormente.

### Cenário 6 — Sem internet

O estabelecimento perde a conexão com a internet.

O PDV, os leitores, as balanças, o banco local e as impressoras continuam funcionando.

A emissão em contingência é utilizada quando legalmente aplicável.

Quando a internet retornar, a fila fiscal transmite os documentos e a fila comercial sincroniza as operações.

### Cenário 7 — Login em uma loja

O usuário realiza login no backend.

O aplicativo identifica sua loja, sincroniza as configurações necessárias e configura automaticamente o emissor local.

O usuário não precisa preencher manualmente os dados fiscais já cadastrados.

### Cenário 8 — Reinicialização inesperada

O aplicativo é encerrado inesperadamente durante uma operação.

Ao reiniciar, recupera os estados persistidos e as filas pendentes sem gerar duplicidade comercial ou fiscal.

### Cenário 9 — Atualização do aplicativo

O aplicativo é atualizado.

Os dados locais, configurações, documentos fiscais e operações pendentes são preservados.

---

## 30. Instrução para iniciar o desenvolvimento

Comece analisando detalhadamente os três repositórios fornecidos.

Não inicie criando uma estrutura genérica sem compreender os projetos existentes.

Antes da implementação, apresente:

1. Diagnóstico da arquitetura atual do StarChef.
2. Diagnóstico da arquitetura do STARRP Desktop.
3. Componentes visuais reutilizáveis.
4. Componentes arquiteturais reutilizáveis.
5. Funcionalidades do Flutter que precisam ser migradas.
6. Funcionamento atual do módulo Balança Rápida.
7. Protocolos de balanças encontrados.
8. Formatos reais de comunicação encontrados.
9. Funcionamento das integrações com leitores.
10. Compatibilidade do comunicador fiscal existente.
11. Dados fiscais disponíveis no backend.
12. Endpoints disponíveis.
13. Alterações necessárias no backend.
14. Arquitetura offline-first proposta.
15. Estratégia de persistência.
16. Estratégia de sincronização.
17. Estratégia de integração fiscal.
18. Estratégia de integração com hardware.
19. Estrutura de pastas.
20. Dependências necessárias.
21. Riscos técnicos.
22. Riscos fiscais.
23. Plano de implementação.

Registre essas decisões em arquivos de documentação dentro do projeto.

Diferencie claramente:

- Funcionalidades existentes que serão reaproveitadas.
- Funcionalidades que serão adaptadas.
- Funcionalidades que precisam ser implementadas.
- Informações que não puderam ser confirmadas nos repositórios.

Após concluir a análise, inicie efetivamente a Fase 1 e a construção da interface principal do PDV.

Não tente implementar todas as funcionalidades de uma só vez.

A primeira entrega deverá ser um aplicativo Electron executável, com arquitetura organizada, identidade visual baseada no STARRP, estrutura preparada para integração local e uma tela de PDV profissional no estilo frente de caixa de supermercado.

A prioridade da primeira versão deverá ser o funcionamento Standalone, evoluindo progressivamente para a operação comercial completa.

O produto final deverá combinar a velocidade de um PDV de supermercado, a flexibilidade de um sistema de restaurante, a integração inteligente com equipamentos comerciais e a autonomia de um sistema offline-first com emissão fiscal exclusivamente local.