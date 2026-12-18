# 10 · StarChef Desktop — instalação única, configuração da loja e operação offline

**Especificação de implementação · 18/12/2026 · Base Desktop 0.1.17 · Windows**

O administrador cadastra os dados uma vez no restaurante. Em cada caixa, instala o mesmo StarChef, entra na conta e vincula o terminal autorizado. O PDV baixa as regras da loja, configura o comunicador fiscal local, valida a ativação e mostra o que está pronto. Uma renovação do A1 ou uma atualização do comunicador deve dispensar digitação de senha, CSC, porta ou token em cada caixa.

**Escopo e evidência.** Este plano complementa `01-arquitetura.md` e `09-estrutura-e-filas.md`. A base observada é a documentação fornecida e o README público do [app-fiscal-acbr](https://github.com/Matheus-Matta/app-fiscal-acbr). Os contratos, arquivos novos, nomes de campos, pacotes e rotas a seguir são propostas. O código integral do backend e os modelos do restaurante não foram verificados. Antes da primeira migração, mapear os nomes reais e reaproveitar os campos existentes. Nenhuma alteração de produção faz parte deste documento.

## 1. O que muda para a loja

| Momento | Comportamento esperado |
|---|---|
| Primeiro uso | Instalar uma vez, entrar online, selecionar o restaurante e autorizar o terminal conforme o perfil. Mostrar progresso e eventuais dados faltantes. |
| Abertura diária | Conferir o serviço, a loja ativa e a configuração local. Se a rede estiver disponível, buscar mudanças em segundo plano. |
| Administrador altera uma regra | Cada caixa recebe a revisão, aplica na próxima operação pertinente e informa a versão efetiva. |
| Renovação do certificado | Cada comunicador autorizado valida o novo A1, troca o perfil e confirma a reativação. O operador não recebe o PFX. |
| Internet indisponível | Continuar com a última revisão válida, respeitando sessão offline, validade das credenciais e limites de cada operação. |
| Troca de loja | Separar banco, fila, credenciais e numeração. Nunca reutilizar o emitente da loja anterior. |
| Instalação nova em PC formatado | Reautorizar a identidade nova, conferir histórico e pendências antes de permitir emissão. |
| Terminal de cozinha ou balança sem emissão | Aplicar somente as capacidades atribuídas. Não entregar material de assinatura. |

**Decisão de arquitetura.** Manter Electron, TypeScript, Drizzle, SQLite por conta e loja, filas atuais e o comunicador próprio. Distribuir o componente Windows do ACBr dentro do instalador. Cada caixa emissor pode operar sem um PDV principal. A comunicação entre caixas é uma camada separada do serviço fiscal.

```mermaid
flowchart TD
  R["Cadastro do restaurante"] --> B["Backend StarChef"]
  B -->|Regras versionadas| M["Electron main"]
  B -->|Envelope cifrado por dispositivo| M
  M -->|Envelope opaco| C["Comunicador local"]
  C --> V["Cofre do serviço"]
  C --> S["SEFAZ"]
  M <--> D["SQLite da loja"]
  M <-->|Comandas e pesagens| P["PDVs autorizados"]
  D --> F["Filas comercial e fiscal"]
  F -->|Registro da venda e XML| B
  F -->|Emissão e consulta| C
```

## 2. Responsabilidades e estrutura de código

| Componente existente | Ajuste |
|---|---|
| `src/main/index.ts` e `backend/session.ts` | Coordenar login, vínculo, troca de loja, retomada offline e encerramento seguro de tarefas da sessão anterior. Preservar o limite documentado de sete dias para login offline. |
| `backend/reference.ts`, `catalog.ts` e `realtime.ts` | Integrar o manifesto da loja, aplicar revisões e recuperar notificações perdidas. |
| `config.ts`, `ipc.ts`, preload e `shared/ipc.ts` | Separar preferências locais das regras administradas. Expor ao React apenas valores de tela e diagnósticos saneados. |
| `services/cash.ts`, `sales.ts`, `commands.ts`, `tableOrders.ts`, `cancel.ts` e `tef/` | Validar regras no processo principal, inclusive quando a tela ou um atalho for contornado. |
| `fiscal/kit.ts` e `ini.ts` | Montar documento com a revisão fiscal correspondente e valores em centavos/milésimos. Manter segredos fora do INI da venda. |
| `fiscal/communicator.ts` e `service.ts` | Verificar versão, perfil, emitente e capacidades antes de enviar. Continuar consultando resultados incertos antes de repetir. |
| `fiscal/documents.ts` e `redo.ts` | Vincular venda, provedor, série, número, revisão e tentativa. Reprocessamento administrativo usa o mesmo fluxo. |
| `sync/commercial.ts`, `body.ts` e `queue.ts` | Preservar assinatura Ed25519, UUIDs, dependências e F9. Incluir origem dos itens e confirmação de emissão local para impedir emissão em duplicidade. |
| `hardware/scales/`, `clipboard/` e `printers/` | Aplicar temporizadores, deduplicação de pesagens e regras de impressão. |
| `security/vault.ts` e `approval.ts` | Separar credenciais de dispositivo, autenticação de ações e segredos do serviço. Revisar o envio de senha em descontos descrito na seção 4.8 do documento de filas. |
| `update/` e `electron-builder.yml` | Integrar instalação, detecção de versão e atualização coordenada dos componentes. |

### Arquivos novos sugeridos

```text
StarChef Desktop
  src/shared/restaurantSettings.ts       contrato, unidades, validação e migrações
  src/main/backend/settings.ts           manifesto, ETag, diferenças e confirmação
  src/main/services/settingsPolicy.ts    aplicação das regras de negócio
  src/main/fiscal/provision.ts           vínculo, entrega opaca e reativação
  src/main/fiscal/supervisor.ts          estado do serviço e recuperação
  src/main/update/communicator.ts        compatibilidade e coordenação da troca
  src/main/lan/                          descoberta, pares, eventos, recuperação e fechamento
  src/main/database/migrations.ts        revisões, vínculos, cursores e reservas
  build/installer.nsh                    instalação e manutenção do serviço
  tests/                                 contratos, falhas, atualização, multi-PDV

app-fiscal-acbr
  server/windows/                        ciclo de vida e pacote autônomo do serviço
  server/management/                     perfis, cofre, validação, ativação e diagnóstico
  .github/workflows/                     publicar pacote Windows, manifesto e assinaturas

StarChef Backend
  cadastro do restaurante                exportador de configurações por capacidade
  terminais                              identidade, autorização, séries e revogação
  fiscal                                 cofre, geração de envelopes e destino da emissão
  sincronização                          confirmação de revisão e operações entre terminais
```

## 3. Contrato completo das configurações do restaurante

A coluna **Informado** reproduz o painel enviado. Um traço indica que o valor ou a seleção não foi informado. Não preencher lacunas com zero, falso, produção ou uma opção arbitrária. Buscar o cadastro efetivo. Os valores abaixo identificados como ativos/inativos pertencem ao exemplo da loja, sem virar padrão global.

### 3.1 Operação

| Campo do restaurante | Chave proposta | Informado | Aplicação e verificação |
|---|---|---|---|
| Taxa de serviço (%) | `service_fee_bps` | — | Converter o percentual decimal em pontos-base de forma exata se a precisão permitir. Exemplo, 10% equivale a 1000. Preservar base de cálculo, elegibilidade e regra de arredondamento do backend. |
| Exigir caixa aberto para pagamentos | `require_open_cash` | Ativo | Validar turno e operador antes de iniciar TEF, PIX, dinheiro ou outro recebimento. |
| Permitir troco em cartão, PIX e voucher | `allow_non_cash_change` | Ativo | Considerar forma, pagamentos mistos e limites do provedor. Registrar troco e saída de caixa uma única vez. |
| Margem de diferença no fechamento (R$) | `closing_tolerance_cents` | — | Converter para centavos. Comparar diferença absoluta com a margem. Reproduzir alçada do backend e testar o valor exato do limite. |
| IP server local | `local_server_address` | — | Validar destino autorizado, protocolo e identidade do servidor. Separar do endereço do ACBr e da descoberta P2P. |
| Usar só a nuvem (ignorar o IP server local) | `cloud_only` | Inativo | Quando ativo, ignorar o IP para a API comercial. Confirmar no produto o escopo sobre a LAN. Proposta inicial mantém comunicação local de PDVs e ACBr independente dessa preferência. |
| Comandas por mesa | `commands_per_table` | — | Zero é ilimitado. Validar abertura, vínculo e transferência concorrentes. |
| Carência de cancelamento (segundos) | `cancel_grace_seconds` | — | Preservar o marco inicial e as condições vigentes. Testar antes, no limite e depois. |
| Cancelar item e pedido sem senha | `allow_cancel_without_password` | Inativo | Exigir a autorização prevista no domínio. Manter separadas as regras de cancelamento de venda concluída e de documento fiscal. |
| Prazo para cancelar item na produção (segundos) | `production_cancel_seconds` | — | Usar o marco de produção do pedido. Definir junto ao backend a precedência sobre a carência geral. |
| Layout do PDV | `pos_layout` | — | Aplicar layout cadastrado entre os suportados. Preservar carrinho e foco ao trocar. |
| Pedir código do operador no app do garçom | `waiter_operator_code_required` | Inativo | Enviar ao aplicativo do garçom e validar a autoria das operações recebidas. |
| Definir senha de ações do caixa | `cash_approval_policy` | — | Expor somente se há senha, revisão e política. O texto “Enter a password” é um placeholder. Nunca salvar esse texto como senha. |

**Autorização offline.** Mapear como a aprovação HMAC e os descontos funcionam hoje. Migrar o endpoint que ainda exige senha recuperável para comprovação vinculada ao pedido, ação, valor, operador, terminal, validade e identificador único. Se houver verificação local, proteger o verificador no cofre, limitar tentativas e auditar. Uma prova criada pelo dispositivo evidencia a autorização local conforme o nível de confiança definido pelo backend. Não reutilizar a senha como chave fiscal. Até o contrato estar implementado, bloquear apenas as novas autorizações que não possam ser verificadas com segurança.

### 3.2 Impressão e emissão

| Campo | Chave proposta | Informado | Aplicação |
|---|---|---|---|
| Imprimir recibo automaticamente ao concluir a venda | `auto_print_receipt` | Inativo | Controla o recibo comercial, independentemente do DANFE. |
| Emissão da NFC-e | `nfce_mode` | — | Carregar a opção selecionada, sem deduzi-la da pergunta de impressão. |
| Perguntar antes de imprimir a NFC-e | `ask_before_nfce_print` | Ativo | Perguntar uma vez conforme a matriz abaixo. |
| Imprimir comprovante ao cancelar pedido | `print_cancellation_receipt` | Inativo | Criar trabalho após confirmação efetiva do cancelamento e deduplicar por operação. |

| Modo do painel | Decisão do PDV | Se o operador cancelar a pergunta |
|---|---|---|
| Sempre emitir | Criar a obrigação de emissão ao concluir a venda. A pergunta controla a impressão. | Manter a emissão e registrar a decisão de impressão. |
| Emitir ao confirmar a impressão | Ligar a pergunta obrigatoriamente. “Imprimir” solicita emissão e depois impressão. | Manter sem emissão automática apenas quando permitido. Registrar a escolha. |
| Nunca emitir | Não emitir automaticamente. Disponibilizar “Emitir NFC-e” no pedido e consultar documento anterior antes de agir. | Não abrir pergunta automática de emissão. |

**Controle fiscal.** A configuração da interface não determina a obrigação tributária. Validar os modos condicionais por UF, operação e estabelecimento antes de habilitá-los em produção. Se a regra aplicável exigir emissão, impedir uma configuração que permita omiti-la e indicar a correção no painel. Seguir também os requisitos de entrega do DANFE. Em falha de impressão após autorização, reimprimir o documento existente. Nunca gerar uma segunda nota para resolver papel ou impressora.

### 3.3 Balança Rápida

| Campo | Chave proposta | Informado | Comportamento |
|---|---|---|---|
| Tempo para ler comanda na Balança Rápida (segundos) | `scale_command_timeout_s` | — | Abrir uma janela de associação por ciclo. Ao expirar, limpar o vínculo e solicitar nova leitura. |
| Tempo de estabilização da Balança Rápida (segundos) | `scale_stabilization_s` | — | Exigir estabilidade pelo período configurado. Reiniciar a medição ao variar além da tolerância do equipamento. |

Manter serial/USB, rede e área de transferência. Preservar a distinção entre duas cópias iguais pelo número de sequência do Windows. Usar um `weighing_id` estável por pesagem, com dispositivo, ciclo da comanda, produto, tara, peso líquido, preço e total. Repetição do mesmo ciclo não gera outro item. Duas pesagens legítimas de mesmo peso continuam possíveis. Testar 650 g a R$ 79,90/kg com total R$ 51,94. Respeitar a semântica real de zero para cada temporizador.

### 3.4 Configuração fiscal e Focus NFe

A tela separada integra a mesma revisão lógica da loja. O backend resolve todas as referências antes da ativação.

| Grupo | Destino | Tratamento |
|---|---|---|
| Emitente, CNPJ, IE, regime, razão social, endereço, município, IBGE e UF | Kit fiscal e comunicador | Validar cadastro, ambiente, vínculo e campos exigidos para o modelo. |
| Modelo, ambiente, série, provedor e parâmetros de emissão | FiscalService e perfil local | Fixar no documento a seleção usada. Distinguir homologação e produção. |
| CSC e identificador por ambiente, A1/PFX e senha | Cofre do comunicador autorizado | Enviar no envelope cifrado. Não retornar pela API comum de cadastro. |
| NCM, CFOP, CST/CSOSN, origem, unidades e demais dados tributários aplicáveis | Catálogo e geração do INI | Usar perfis vinculados ao produto e à operação. Preservar o retrato fiscal da venda. |
| Empresa vinculada na Focus NFe | Backend e referência pública mínima no PDV | Resolver empresa e situação da integração. Manter token e credenciais privadas da Focus no servidor. |
| Formas de pagamento, estações, balanças, impressoras, cozinha, produtos, clientes, mesas, comandas, pedidos e cupons | Módulos correspondentes | Reutilizar carga existente, com revisão por domínio e controle de acesso. |

**Cobertura futura.** Inventariar campos do modelo, serializers, telas e endpoints da loja. Para cada um registrar chave real, origem, tipo, unidade, nulabilidade, destino, classificação de sigilo, regra offline e teste. Fazer o CI sinalizar campos novos sem mapeamento. Campos desconhecidos nunca seguem automaticamente para o React ou para o ACBr. O restaurante é a fonte das configurações. Cada componente recebe somente a parte necessária.

## 4. Baixar, validar e aplicar uma revisão

1. No login ou troca de loja, autenticar a conta, selecionar o restaurante e identificar o terminal autorizado. Gerar um identificador de sessão local para descartar respostas atrasadas da loja anterior.
2. Solicitar o manifesto com `If-None-Match`. Enviar as versões de contrato aceitas. Em `304`, verificar também a saúde local do serviço, pois ele pode ter sido reinstalado.
3. Baixar apenas domínios alterados. Validar esquema, unidades, relações, integridade e escopo de conta/loja/terminal. Distinguir campo ausente, nulo, falso e zero. Rejeitar configuração crítica incompleta com mensagem objetiva.
4. Gravar revisão candidata no SQLite sem segredos. Preparar o perfil fiscal no serviço quando mudar emitente, ambiente, certificado, CSC ou vínculo. Um ajuste de layout não exige baixar o certificado.
5. Para grupos dependentes, usar um identificador persistente de ativação. Preparar as duas partes, pausar novas emissões, ativar o perfil, verificar a revisão efetiva e confirmar a revisão local. Só então liberar a emissão. Em queda entre etapas, consultar o serviço e reconciliar antes de prosseguir.
6. Confirmar ao backend as revisões efetivas por domínio. Registrar falha parcial sem marcar toda a loja como atualizada. Uma balança indisponível não impede atualizar o catálogo.
7. Revalidar ao iniciar, reconectar, receber aviso em `realtime.ts`, acionar “Sincronizar” e periodicamente com intervalo variável. Proposta inicial de 15 minutos para o manifesto. Usar recuo progressivo em falhas e evitar substituição durante pagamento ou pesagem.

### Contratos propostos do backend

Rotas relativas a `/api/v1`. Adaptar à convenção real. Cada chamada verifica escopo no servidor, inclusive quando o cliente fornece IDs válidos de outra loja.

| Método e rota | Entrada e resultado |
|---|---|
| `POST /terminals/enroll/` | Identidade da instalação, chaves públicas e prova de posse. Devolve vínculo autorizado e capacidades. Repetição não cria nova série. |
| `GET /terminals/{id}/settings/manifest/` | Revisões, esquema, dependências, provedor, política, referências e ETag. Sem credenciais. |
| `GET /terminals/{id}/settings/{domain}/` | Dados da revisão solicitada filtrados por capacidade. |
| `POST /terminals/{id}/fiscal/envelope/` | Desafio do serviço, revisão e identificador da chave autorizada. Retorna pacote cifrado e assinado para aquele destinatário. |
| `POST /terminals/{id}/settings/ack/` | Revisões aplicadas, versão do comunicador, resultado e códigos de erro saneados. |
| `POST /terminals/{id}/revoke/` | Ação administrativa auditada. Impede novas entregas e direciona desativação ao reconectar. |

Exemplo ilustrativo e parcial de manifesto, sem valores reais de produção.

```json
{
  "schema_version": 1,
  "restaurant_id": "loja-exemplo",
  "terminal_id": "pdv-03",
  "revision": 42,
  "domains": {
    "operation": 12,
    "printing": 8,
    "quick_scale": 3,
    "fiscal": 15,
    "catalog": 821
  },
  "capabilities": ["pos", "local_nfce"],
  "fiscal": {
    "provider": "local_acbr",
    "environment": "homologation",
    "model": 65,
    "series": 3,
    "credential_revision": 4,
    "profile_id": "perfil-exemplo"
  }
}
```

## 5. Provisionamento seguro do comunicador

Usar o modo local do projeto existente. Adicionar gerenciamento automático compatível com o uso independente. O serviço deve continuar aceitando os clientes antigos conforme sua política de compatibilidade. A extensão gerenciada fica restrita ao próprio computador.

### 5.1 Quem guarda o quê

- **Backend** — A1, senha e CSC ficam protegidos por criptografia de envelope com chaves de dados e chave mestra em KMS ou cofre equivalente, permissões por função, trilha de acesso e rotação. Se o cadastro só guarda referência na Focus, confirmar a disponibilidade do PFX original e da senha. Quando ausentes, pedir ao administrador um cadastro único seguro na tela fiscal. Não presumir que a Focus devolve a chave privada.
- **Comunicador** — gerar uma chave de destinatário por instalação, com chave privada protegida pela conta restrita do serviço. Usar DPAPI no contexto correto, permissões de arquivo restritas e, quando compatível, armazenamento de chave não exportável. Evitar proteção de máquina acessível a outros usuários. Testar reinício sem sessão interativa.
- **Electron main** — guardar credenciais próprias no cofre existente. Encaminhar o pacote fiscal opaco. A chave Ed25519 atual continua exclusiva da assinatura comercial. Não reutilizá-la para cifrar o certificado.
- **Renderer e P2P** — receber apenas diagnóstico autorizado, como validade, revisão, serviço ativo e identificador mascarado. Proibir PFX, senha, CSC, chaves, token local e credenciais Focus em IPC de tela, logs, arquivos de configuração, clipboard, parâmetros de processo, relatórios de erro, telemetria e filas comerciais.

### 5.2 Primeira ativação e renovação automática

```mermaid
sequenceDiagram
  participant D as Desktop
  participant C as Comunicador
  participant B as Backend
  D->>C: Solicitar identidade e desafio
  C-->>D: Chave pública, prova e nonce
  D->>B: Vincular terminal autorizado
  B-->>D: Manifesto e envelope cifrado
  D->>C: Preparar perfil candidato
  C->>C: Verificar assinatura, escopo e A1
  C-->>D: Perfil validado
  D->>C: Ativar revisão
  C-->>D: Perfil e revisão efetivos
  D->>B: Confirmar ativação
```

1. Estabelecer confiança local pelo instalador. Preferir named pipe com ACL e autenticação do chamador para gerenciamento. Se mantido HTTP, restringir a loopback, autenticar ambos os lados e proteger o canal. Nunca disponibilizar administração na LAN. Gerar token aleatório por instalação, sem valor fixo no build.
2. O administrador ou política de matrícula previamente autorizada vincula dispositivo, chave pública, loja e capacidade fiscal. Validar prova de posse e proteger contra substituição de chave. Login comum de operador não autoriza exportação do A1.
3. Usar HTTPS autenticado. Na aplicação, usar biblioteca mantida de HPKE (RFC 9180) para cifrar o pacote ao serviço e assinatura do backend verificável por uma chave de confiança previamente instalada. Assinar metadados e conteúdo cifrado com serialização canônica. Separar as chaves de provisionamento, atualização e vendas.
4. Vincular ao pacote conta, loja, terminal, perfil, CNPJ, ambiente, modelo, revisão, chave de destino, desafio, identificador único e validade curta. Rejeitar pacote adulterado, vencido, repetido, de outro terminal ou de revisão inferior. Persistir o resultado por identificador para que uma repetição legítima consulte o estado sem reaplicar.
5. O serviço decifra em memória, verifica abertura do PFX, existência da chave privada, validade, cadeia conforme política, autorização do titular para o emitente, ambiente, CSC e configuração ACBr. Fazer assinatura de teste local sem emitir nota real. Tratar indisponibilidade de validação online como estado próprio.
6. Preparar cofre candidato, conferir leitura, trocar perfil de forma atômica e testar o perfil ativo. Se a troca falhar, manter o anterior somente se ainda válido, autorizado e compatível. Caso contrário, bloquear emissão afetada com motivo. Apagar resíduos sensíveis e cópias temporárias conforme as capacidades da biblioteca.
7. Quando o A1 mudar no restaurante, repetir automaticamente os passos aplicáveis em cada caixa vinculado. Quando só mudar uma regra comercial, manter o perfil fiscal. A validade do envelope de transporte não determina o prazo offline do certificado instalado.

**Limite de segurança.** Um dispositivo comprometido pode abusar de credenciais disponíveis durante a execução. Restringir os terminais autorizados, proteger o disco, aplicar atualizações e monitorar uso. Uma máquina offline não recebe revogação imediata. Definir validade de autorização local e procedimento de incidente, incluindo avaliação de revogação do certificado e rotação de segredos pelo titular. A automação proposta pressupõe A1 com distribuição autorizada. Token A3 físico exige outro fluxo.

### 5.3 Operações locais novas

| Operação proposta | Garantia |
|---|---|
| `status` | Retorna versão, capacidades, revisão, validade e estado por perfil, sem exportar segredo. |
| `challenge` | Fornece desafio de uso único, identidade e chave de destinatário. |
| `prepare` | Recebe pacote opaco, valida e prepara o perfil sem interromper o ativo. |
| `activate` | Troca a revisão preparada com exclusão mútua e registro durável. |
| `discard` | Descarta candidato inválido e mantém perfil anterior elegível. |
| `deactivate` | Impede novas emissões e preserva documentos e trilha de recuperação. |

Ao iniciar, comparar **revisão desejada**, **revisão instalada** e **identidade do serviço**. Se o serviço tiver sumido, reparar o binário e recuperar o perfil caso a identidade original permaneça. Chave perdida exige vínculo novo. Uma configuração anterior existente na loja não autoriza ativação silenciosa de um PC desconhecido.

## 6. Instalador único e última versão automática

**Regra de distribuição.** A cada build de produção, resolver a versão estável mais recente publicada pelo projeto oficial, testar a compatibilidade e incorporá-la ao `StarChef-Setup.exe`. Na máquina, atualizar o comunicador independentemente da versão do Desktop. Se a versão mais recente for incompatível, manter o serviço funcional, informar a pendência e exigir correção no pipeline. Evitar publicar um instalador antigo como se estivesse atualizado.

### 6.1 Publicação no app-fiscal-acbr

1. Ampliar o workflow de release para gerar o pacote de serviço Windows por arquitetura suportada. Incluir executável, ACBrLib, dependências, schemas, licenças e instruções de instalação silenciosa. Verificar o conteúdo de `server/windows` antes de definir o empacotamento. O executável portátil da interface não comprova que há um pacote autônomo de serviço publicado.
2. Publicar tag imutável, pacote, manifesto assinado e hashes. Registrar versão do serviço, API local, formatos de configuração/cofre, faixa de Desktop suportada, SO, arquitetura, tamanho, SHA-256, validade, sequência de publicação e política de reversão.
3. Assinar os executáveis Windows e verificar o editor esperado. Usar metadados autenticados, de preferência com implementação TUF, para expiração, rotação de chaves, versões e retirada de releases. Um SHA-256 baixado junto com um binário adulterável é insuficiente.
4. Manter builds de teste separados. Excluir rascunhos e pré-lançamentos do canal estável. Após sucesso, notificar o pipeline do Desktop para reconstruir o instalador com o novo pacote, mesmo sem mudanças no React. Usar identificação de build crescente e evitar ciclos de disparos.

### 6.2 Build e instalação no StarChef

- Resolver a release no início do CI, fixar tag, digest e metadados daquela execução, baixar uma vez, validar e rodar teste real de instalação Windows. Falha de verificação ou ausência de artefato interrompe a publicação. Não obter executável de URL recebida do restaurante.
- Incluir o pacote em `extraResources` fora de `app.asar`. O NSIS registra o serviço e o atualizador com a elevação da instalação. Persistir perfis e dados fora da pasta dos binários. O ponto de venda recebe somente um instalador completo, sem download extra obrigatório para instalar.
- Detectar modo independente já instalado, porta em uso, versão mais recente no PC, serviço compartilhado por outro produto e perfil legado. Identificar propriedade antes de atualizar. Não sobrescrever outro aplicativo, rebaixar a versão ou assumir certificados. Usar instância gerenciada isolada quando necessário.
- Manter o banco documentado em `%APPDATA%` por conta/loja. Separar cofre e binários do serviço em diretórios com ACL própria. Se diferentes usuários do Windows operarem a mesma série, impedir contadores separados por usuário. Exigir um único estado fiscal durável por terminal/loja ou bloquear a segunda vinculação.
- Na desinstalação, preservar por padrão o banco, XMLs, auditoria e pendências. Remover apenas componentes de propriedade exclusiva do StarChef. Prever limpeza segura separada para desativação definitiva.

### 6.3 Atualização autônoma do serviço

O agente de manutenção instalado com o sistema verifica atualizações ao iniciar, ao recuperar conexão e, como padrão proposto, a cada seis horas com variação aleatória. Pode operar com Electron fechado. Apenas um agente realiza a troca, mesmo que o Desktop também solicite atualização.

| Etapa | Procedimento |
|---|---|
| Descobrir | Comparar release estável, versão instalada e compatibilidade. Bloquear downgrade, manifesto vencido e pacote revogado. |
| Preparar | Baixar em diretório restrito, validar tamanho, assinatura, hash, arquitetura e caminhos de extração. Preparar pasta B sem tocar na A. |
| Drenar | Adquirir trava conjunta com o instalador. Pausar novas requisições fiscais de todos os perfis. Aguardar emissão, consulta, cancelamento ou inutilização em andamento. Se não liberar, reagendar. |
| Trocar | Persistir etapa, preservar cofre e estado, trocar o serviço e iniciar B. Não atualizar DLL em uso. |
| Validar | Conferir versão efetiva, API, abertura de perfis, leitura segura do cofre e assinatura de teste sem envio. Validar separadamente acesso à SEFAZ. |
| Confirmar | Liberar novos trabalhos, reconciliar resultados incertos e informar a versão ao painel. Se perdeu configuração, solicitar novo provisionamento autorizado. |
| Recuperar | Se B falhar, retornar à A previamente confiável, compatível e não revogada. Se a migração do cofre não for reversível, impedir a troca automática até existir recuperação segura. Nunca restaurar contadores antigos. |

Registrar a etapa em diário persistente para queda de energia. Impedir que o agente privilegiado aceite comandos arbitrários, caminhos ou URLs vindos do renderer. Em falha de internet, manter a versão instalada válida e reagendar. Se houver versão bloqueada por incidente, aplicar a política assinada e exibir a correção necessária.

**Critério para o operador:** atualizar o comunicador não exige reinstalar o PDV, recadastrar o restaurante, reimportar o A1 nem fechar manualmente uma janela.

## 7. Emissão, Focus e recuperação de notas

A documentação atual permite escolher emissão local na F8 ou emissão na nuvem. No modo gerenciado, a política do restaurante passa a controlar o destino. A F8 apresenta estado e diagnóstico. Substituições manuais exigem permissão e auditoria.

1. Na conclusão, persistir a venda, a decisão de emissão, o responsável e o evento comercial na mesma transação. Quando houver emissão local, reservar número e série e guardar o retrato fiscal. Se a decisão depender de confirmação posterior, persistir o estado intermediário.
2. Definir um único responsável por documento. Para ACBr local, o backend recebe a venda mesmo se a nota ainda estiver pendente. Não disparar Focus ou outro emissor por ausência temporária de XML. Para Focus, a execução pertence ao backend e deve ter chave idempotente própria.
3. Versionar o contrato de `POST /orders/submit/` com responsável, estado e identificador do documento. Validar que o backend entende esses campos antes de habilitar o fluxo. Em `POST /invoices/register/`, reconciliar XML anexado à venda e atualizações posteriores sem duplicar.
4. Conservar `pending`, `sending`, `uncertain`, `contingency`, `authorized`, `rejected`, `blocked` e `cancelled`. Queda após envio sem resposta exige consulta antes de nova tentativa. Venda paga, documento autorizado e impressão concluída são estados distintos.
5. Como o comunicador devolve o XML na resposta, gravá-lo imediatamente com protocolo e chave. Para sobreviver a uma queda entre assinatura local e recebimento pelo PDV, implementar recibo durável cifrado no modo gerenciado, por ID de requisição, até confirmação de persistência pelo PDV. Testar recuperação do XML offline sem depender da SEFAZ.
6. Distinguir queda do StarChef, indisponibilidade do comunicador e indisponibilidade da SEFAZ. Aplicar contingência apenas quando cabível. Controlar o prazo aplicável por UF e regra vigente, alertar e priorizar transmissão. Não converter automaticamente uma falha do serviço em contingência.
7. Cada caixa emissor recebe série exclusiva alocada em transação pelo backend. Inventariar séries existentes, inclusive de outros provedores. Proteger por unicidade de estabelecimento, ambiente, modelo, série e número. No RJ, a orientação da SEFAZ prevê séries distintas por caixa. Não copiar séries e contadores entre terminais.
8. Após formatação, perda do banco ou clonagem, bloquear reutilização automática da série. Reconciliar XMLs, documentos pendentes e última reserva local com backend e consultas disponíveis. Se o último número não puder ser provado, atribuir nova série disponível e tratar separadamente as pendências anteriores. Um equipamento offline antigo ainda pode possuir a série.

### Continuar processando com a janela fechada

Hoje a fila pertence ao Electron main e a troca de loja interrompe o processamento anterior. Instalar o comunicador como serviço não resolve isso sozinho. Na primeira entrega, manter o main em bandeja e iniciar na sessão Windows, com indicador de pendências por loja. Para execução antes do login, extrair depois um trabalhador fiscal com identidade própria, armazenamento acessível com ACL restrita e credencial limitada por loja. Garantir um único consumidor por documento com reserva transacional recuperável. Não passar senha do operador ao serviço nem misturar perfis.

## 8. Comandas compartilhadas em três PDVs

A seção 4.2 da documentação original ainda exige rede para cobrar comanda. Implementar o fechamento compartilhado como entrega própria. A atualização fiscal, sozinha, não altera esse comportamento.

- Descobrir pares na LAN por mDNS e admitir endereço autorizado alternativo. Autenticar e cifrar a comunicação entre dispositivos da mesma loja. Descoberta não confere confiança. Nenhum PDV expõe a porta fiscal para a loja.
- Identificar cada uso da comanda por `command_session_id`, além do número impresso. Registrar UUID da operação, origem, geração da instalação, sequência, autor e versão. Cancelar por referência ao lançamento original. Não usar horário do PC para decidir o vencedor.
- Salvar o lançamento e sua pendência de replicação juntos. Diferenciar “salvo neste caixa”, “confirmado na loja” e “recebido na nuvem”. Só confirmar item compartilhado após compromisso no grupo. Uma pesagem isolada exige tratamento pendente visível e conferência antes de cobrar.
- Para três caixas, usar consenso de maioria com biblioteca mantida e membros identificados, sem líder fixo. Consolidar as alterações compartilhadas e a reserva de fechamento no mesmo histórico ordenado. Uma votação improvisada por WebSocket ou dois ACKs independentes não garantem exclusividade. Testar substituição de membros e recuperação antes de produção.
- Na cobrança, ler o estado confirmado, conferir itens e revisão, reservar atomicamente o ciclo da comanda e bloquear novos lançamentos. Persistir tentativa antes do TEF. Pagamento com resultado desconhecido vai para verificação, sem liberar nova cobrança por simples timeout.
- Operações da nuvem, garçom e balanças devem respeitar a mesma autoridade de fechamento. Se a nuvem perdeu contato com a loja, impedir fechamento concorrente por outra via. Lançamentos tardios ficam em divergência para conferência, sem modificar venda já paga.
- Com dois de três membros disponíveis, continuar as comandas confirmadas. Com um só, permitir vendas avulsas elegíveis e bloquear fechamento compartilhado sem coordenação. Se houver alteração ainda isolada em outro computador, ela é invisível aos demais. Para itens de consumo imediato, exigir confirmação antes de liberar o prato ou usar conferência operacional explícita.
- Quando o PDV de origem cair antes do envio à nuvem, permitir que outro retransmita a operação confirmada com o UUID e a autoria originais. O backend precisa reconhecer a delegação, deduplicar e aceitar dependências entre terminais. Não copiar a chave de assinatura do colega nem repetir impressão, pagamento ou emissão fiscal.
- Antes de substituir dados com uma carga da nuvem, combinar a revisão recebida com operações locais e remotas ainda não reconhecidas. Usar cursores contíguos por origem, tratar lacunas e reconstituir pares antigos por snapshot mais diferenças.

**Exemplo de aceite.** Sem internet, a balança do PDV 01 registra 650 g a R$ 79,90/kg na comanda 150. O PDV 02 adiciona bebida de R$ 8,00. Depois de confirmar os itens na loja, desligar o PDV 01. O PDV 03 cobra R$ 59,94 uma única vez. O pagamento e a emissão pertencem ao PDV 03. Ao reconectar, o backend recebe os lançamentos, uma venda e um documento conforme a política. O caixa anterior não repete a emissão.

## 9. Persistência, retenção e suporte

| Estrutura proposta | Conteúdo e restrições |
|---|---|
| `restaurant_settings_versions` | Loja, domínio, revisão, esquema, hash, valores permitidos, estado e data. Uma revisão ativa por domínio. |
| `terminal_fiscal_bindings` | Terminal, perfil, ambiente, modelo, série, identidade pública e revisão aplicada. Sem PFX ou senha. |
| `activation_journal` | Operação, transição, revisão anterior, candidata e resultado. Recuperar após falha entre serviço e SQLite. |
| `component_updates` | Versões, digest, fase da troca e falha saneada. Coordenar com o diário do agente. |
| `fiscal_documents` | Estender com provedor, dono, versão do kit, identificador de solicitação e confirmação de persistência. |
| `lan_events` e `lan_cursors` | Evento único por origem e sequência, cursor por par e origem. Evitar uma linha inteira por destinatário e evento. |
| `lan_snapshots` e `lan_conflicts` | Estado consistente com marco de recuperação, lacunas, referências e resolução auditada. |
| `checkout_attempts` | Ciclo da comanda, revisão, reserva, tentativa de pagamento, referência TEF e desfecho. Uma cobrança ativa por ciclo. |

Reaproveitar tabelas equivalentes. Manter `sync_outbox` para a nuvem e suas dependências. Hoje a poda esvazia o corpo de eventos antigos e mantém as linhas. Antes de removê-las, substituir consultas de “já enviado” por recibos duráveis nas entidades e testar cancelamentos e F9. Compactar eventos LAN apenas com snapshot recuperável e política de retenção. Separar auditoria e XMLs da limpeza de transporte. Proteger bancos, XMLs, exportações e backups com acesso restrito e criptografia em repouso. Testar restauração em equipamento autorizado sem regressão de numeração.

**Diagnóstico mínimo.** Na F8 mostrar serviço, versões instalada/disponível, perfil, validade, série, emissor responsável, último teste, pendências, nota mais antiga e ações “Verificar atualização”, “Revalidar configuração” e “Reparar serviço”. Na F9 mostrar fila comercial, dependências, última confirmação por origem e conflitos. No painel do restaurante, mostrar por terminal a revisão desejada e aplicada, última comunicação e motivo de bloqueio. Diferenciar estado atual de último estado conhecido.

## 10. Entregas e critérios de aceite

| Ordem | Entrega | Condição de liberação |
|---|---|---|
| 1 | Inventário e contrato | Todos os campos das quatro áreas mapeados nos modelos reais. Verificados artefato Windows, API, suporte a perfis e disponibilidade do A1. |
| 2 | Instalador e atualização | Instalação limpa, reparo, atualização isolada e reversão aprovados em Windows. |
| 3 | Configurações da loja | Regras aplicadas no main, espelhadas nas telas, versionadas e recuperáveis offline. |
| 4 | Provisionamento fiscal | Vínculo, troca de A1, ativação, revogação e múltiplas lojas validados em homologação. |
| 5 | Emissão e recuperação | Exclusividade ACBr/Focus, numeração, perda de resposta e recuperação de XML testadas. |
| 6 | Rede local | Lançamentos, pesagens e recuperação de pares testados em três máquinas. |
| 7 | Fechamento distribuído | Concorrência, isolamento e falha após pagamento testados antes de liberar cobrança compartilhada offline. |

### Roteiro obrigatório de testes

- [ ] Em Windows limpo, instalar somente `StarChef-Setup.exe` sem internet. Conectar para ativação inicial. Confirmar que não há pedido manual de porta, CSC, PFX ou token para uma loja previamente configurada.
- [ ] Publicar uma nova versão estável de teste. Confirmar que o próximo instalador a incorpora e que o agente atualiza instalações existentes com o Desktop fechado.
- [ ] Rejeitar pacote corrompido, assinatura inválida, versão retirada, downgrade e API incompatível. Simular queda de energia antes e depois da troca.
- [ ] Durante uma emissão, solicitar atualização. Verificar que a troca espera, a nota mantém número e a fila continua após reinício.
- [ ] Alternar cada configuração da seção 3, incluindo zero, falso, ausente, limite, valores inválidos e alteração no meio da venda. Comparar tela, regra no main e backend.
- [ ] Executar os três modos de emissão com pergunta ligada/desligada, confirmação, cancelamento e impressora sem papel. Conferir que reimpressão não emite outra nota.
- [ ] Alterar o certificado no painel uma vez, deixando um terminal desligado. Observar dois caixas reativados e o terceiro convergir ao retornar. Testar A1 vencido, senha errada e emitente incompatível.
- [ ] Tentar aplicar envelope de outro terminal, outra loja, revisão antiga, pacote expirado e pacote repetido. Confirmar ausência de segredos em logs, IPC, SQLite comercial, exportações e pacotes de suporte usando dados sintéticos.
- [ ] Alternar lojas A e B com nota pendente em A. Simular resposta atrasada e verificar que nenhum documento usa o perfil de B.
- [ ] Simular perda de resposta após autorização, falha da nuvem com SEFAZ disponível e falha isolada do comunicador. Confirmar uma única emissão por venda.
- [ ] Desligar o PDV original após confirmar o item e antes de sincronizar. Verificar recuperação por outro terminal, preservação da autoria e total de R$ 59,94 no exemplo.
- [ ] Cobrar a mesma comanda ao mesmo tempo em dois caixas, interromper TEF após aprovação e restaurar a rede. Confirmar uma única cobrança e conferência da tentativa incerta.
- [ ] Restaurar backup antigo e reinstalar em máquina nova. Confirmar que a série não retrocede nem fica ativa em dois terminais.

Executar `npm run typecheck`, `npm test` e `npm run test:e2e` no Desktop conforme a documentação existente. Acrescentar contratos entre repositórios, ambiente Windows real e homologação fiscal com dados de teste. Ativar por restaurante piloto, com chaves independentes para configurações, gestão do comunicador e cobrança LAN. Na reversão de funcionalidade, conservar o responsável dos documentos já iniciados e suspender novas operações incompatíveis.

## 11. Referências para implementação

- [Comunicador Fiscal ACBr do projeto](https://github.com/Matheus-Matta/app-fiscal-acbr) — modos de execução, artefatos e responsabilidade sobre XML.
- [Electron Builder — configuração](https://www.electron.build/v26/docs/configuration/) e [NSIS](https://www.electron.build/v26/docs/nsis/) — conferir a versão fixada no projeto.
- [Microsoft — CryptProtectData](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) — escopo de usuário e máquina.
- [RFC 9180 — HPKE](https://www.rfc-editor.org/rfc/rfc9180.html) e [The Update Framework](https://theupdateframework.io/docs/security/) — proteção de pacotes e atualização confiável.
- [SEFAZ-RJ — orientações de NFC-e](https://portal.fazenda.rj.gov.br/dfe/wp-content/uploads/sites/17/2023/01/DF-e_NFC-e.pdf) — conferir regras vigentes por operação, ambiente e UF antes da produção.
- [Raft](https://raft.github.io/) e [Transactional Outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) — coordenação de operações compartilhadas e persistência de pendências.

