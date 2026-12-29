# Como funciona o StarChef Desktop

Visão geral, em linguagem simples, de cada parte do PDV. Os detalhes de cada assunto estão nos outros documentos desta
pasta e nos comentários do código (indicados em cada seção).

## 1. A ideia geral

- O **StarChef** (nuvem) é o cadastro e o histórico: cardápio, preços, formas de pagamento, impressoras, balanças,
  fiscal, operadores, comandas.
- O **PDV** (este app) baixa o que precisa e **vende sozinho**, com ou sem internet. Tudo que acontece aqui (venda,
  abertura e fechamento de caixa, sangria, nota, lançamento em comanda) é gravado **primeiro no disco deste PC** e só
  depois enviado ao StarChef.
- A internet faz falta só para o primeiro acesso, para mandar ao StarChef e para a nota na nuvem. Sem rede, o PDV
  continua vendendo por até 7 dias e envia tudo quando a conexão volta.

## 2. Banco de dados

**O que é:** um arquivo SQLite por loja, neste PC:

```
%APPDATA%\StarChef Desktop\stores\<conta>\<loja>\starchef.sqlite   (+ -wal e -shm)
%APPDATA%\StarChef Desktop\stores\<conta>\<loja>\backups\
```

**Por que não se perde venda:**
- **WAL + `synchronous=FULL`:** quando o PDV diz "venda gravada", ela já está no disco. Se a energia cair um segundo
  depois, a venda volta quando o app abrir de novo.
- **Conferência ao abrir:** o banco passa por um `quick_check`. Se estiver corrompido, o PDV não abre por cima dele.
- **Cópias de segurança:**
  - antes de cada mudança de estrutura do banco (versão nova do app);
  - uma vez por dia (3 minutos depois do login).

  Ficam as dos últimos 7 dias: a mais nova pronta para abrir (`diario-AAAA-MM-DD.sqlite`) e as anteriores compactadas
  (`.sqlite.gz`).
- **Nada fiscal é apagado:** venda, caixa, auditoria, nota e XML ficam para sempre. A limpeza automática só tira o que
  é técnico e já cumpriu o papel (corpo de evento que o StarChef já confirmou, cupom de cozinha já impresso).
- **Desinstalar não apaga os dados.**

**Fila de envio (F9):** cada operação vira uma linha na fila (`sync_outbox`) e é enviada ao StarChef com o **mesmo
id** gerado aqui. Por isso reenviar nunca duplica. São duas pistas:
- **caixa** (abertura, sangria, suprimento, fechamento), que vai em ordem;
- **pedidos** (venda, nota, comanda), que não dependem de ordem entre si.

O que o StarChef recusa fica **bloqueado com o motivo** na F9 até alguém resolver. Também há reenvio automático
diário (18h por padrão).

**Assinatura da venda:** cada instalação tem uma chave própria (Ed25519, guardada cifrada pelo Windows). Toda venda
concluída vai assinada. Com isso, o StarChef aceita a venda exatamente como o caixa fechou: desconto liberado aqui,
cupom que lá já não vale, total que mudou no caminho.

**Recuperar uma cópia:** ver `03-instalacao.md`. Depois de restaurar, confira em F8 › Nota fiscal se o próximo número
é maior que o último emitido.

Código: `src/main/database/` (abertura, migrations, cópias), `src/main/sync/` (fila e F9).

## 3. Balança

**Ligação:** porta serial (ou USB-serial), 8N1, sem controle de fluxo. Escolha em **F8 › Equipamentos › Balança**.
A **origem** pode ser:
- uma balança do cadastro do StarChef (protocolo e porta vêm de lá). Só com ela dá para ligar a **passagem automática**;
- **Personalizada**: você informa porta, velocidade e protocolo à mão.

**Protocolos:** Genérico (numérico contínuo), Toledo (Prix / 9091 / PRT2), Filizola (CS / MF) e Urano (UDC / POP-S).
Cada um em dois modos:
- **passivo:** o PDV pede o peso enviando ENQ;
- **contínuo:** a balança manda o peso sem parar.

**Como uma pesagem é confirmada:**
1. Só contam os pesos que chegaram **depois** que a pesagem começou (nada de peso velho).
2. O peso precisa ficar parado: variação de até **2 g** por **2 segundos**.
3. A **confirmação automática** só acontece quando a própria balança diz que o peso está estável. Se o protocolo não
   informa isso, o operador confirma.
4. Peso negativo ou instável não confirma. Se a balança fica **4 s** sem responder (cabo solto), aparece "sem
   resposta", e o PDV reconecta sozinho.

**Um só dono da porta:** existe um único serviço de balança no app (`manager.ts`), e o PDV e a Balança Rápida usam o
mesmo. Duas telas nunca brigam pela porta.

**Balança Rápida:** tela cheia para pesar e lançar direto na comanda. A pesagem entra pela **mesma fila** dos
lançamentos de comanda, e a comanda impressa traz as **Linhas da comanda** cadastradas no restaurante (botão
"Linhas da comanda" na página de comandas).

**Para testar sem balança:** o emulador em `C:\Users\matheus\Desktop\Emulador` (aba Balança, com com0com criando um
par de portas virtuais).

Código: `src/main/hardware/scales/` (`protocols.ts` traduz os quadros, `session.ts` decide se o peso vale,
`manager.ts` cuida da porta). Ver também `04-equipamentos.md`.

## 4. Rede entre PDVs (dois ou mais caixas na mesma loja)

### Para que serve

Quando a **internet cai**, os caixas da loja continuam se falando pela rede local. Assim:
- um item lançado na comanda no caixa A aparece no caixa B;
- uma comanda nunca é cobrada **duas vezes** (um caixa em cada ponta) nem cobrada **pela metade** (faltando um item
  que outro caixa lançou);
- se um PC desliga ou queima, os colegas já têm uma cópia dos lançamentos dele.

Com internet, quem manda é o StarChef. A rede da loja fica sempre ligada, mas só passa a decidir a cobrança quando
este caixa está sem internet e tem colegas.

### Como conectar um PDV no outro

Não há nada para digitar: os caixas se acham sozinhos. Basta que:

1. **Os dois estejam na mesma loja do StarChef**, com um operador que já entrou pelo menos uma vez **com internet**.
   Nesse primeiro acesso, cada PDV cria a sua chave da rede e a manda ao StarChef no relatório do terminal.
2. **Os dois apareçam como terminais ativos** da loja no StarChef (tela de terminais). Terminal revogado lá sai da
   rede na próxima atualização da lista, que é baixada a cada 15 minutos com internet e guardada no PC para valer
   offline. PC sem relatório há mais de 30 dias deixa de contar.
3. **Estejam na mesma rede local** (mesmo roteador ou switch, cabo ou Wi-Fi), com a rede do Windows marcada como
   **Privada**.
4. **O firewall deixe passar a porta 47815** (TCP e UDP):
   - instalado **para todos os usuários** (pede administrador): o instalador já cria a regra "StarChef Desktop - rede
     da loja", só para redes privadas e de domínio;
   - instalado **só para o usuário**: o Windows pergunta na primeira vez. Responda **Permitir** em redes privadas.
5. **Confira em F8 › Rede da loja:** cada caixa aparece com o nome, o endereço, se está conectado agora (ou o último
   contato) e se, sem internet, já dá para cobrar comanda (maioria dos caixas se enxergando). A F9 mostra o mesmo, resumido.

Só roda no app **instalado**. No `npm run dev` a rede fica desligada, a não ser com `STARCHEF_REDE=1`.

### Como a comunicação funciona por dentro

1. **Achar os colegas:** cada caixa avisa na rede, a cada 15 s, "estou neste IP" (UDP broadcast na 47815). O aviso é
   assinado: se o IP mudou (DHCP), os outros acham o caixa sem precisar de internet. O primeiro endereço de cada um vem
   do relatório dele no StarChef.
2. **Provar quem é:** a conexão é TCP na porta 47815 (ou na próxima livre). Antes de qualquer dado, os dois lados fazem
   um aperto de mão: cada um assina com a chave da rede, e só conversa quem estiver na lista de terminais ativos da
   loja. Estar na mesma rede **não** dá acesso.
3. **Cifrar:** depois do aperto de mão, tudo vai cifrado (X25519 + AES-256-GCM). Ninguém no meio lê nem altera.
4. **Trocar os lançamentos:** ao conectar, cada lado pede "o que você tem depois do ponto X" e recebe em lotes. Depois
   disso, cada lançamento ou cancelamento novo vai na hora a todos os conectados. O que chega de um colega é repassado
   aos outros: se A não alcança C, mas B alcança os dois, C recebe o de A por B. Cada evento vai assinado por quem o
   criou, então quem repassa não consegue inventar nada em nome de outro.
5. **Cobrar a comanda sem internet:** o caixa que vai cobrar pede a **reserva** da comanda ao grupo. A reserva só vale
   com a resposta da **maioria** dos caixas da loja (contando ele mesmo). Duas maiorias sempre têm um caixa em comum,
   por isso dois caixas nunca conseguem a mesma comanda. Quem respondeu à reserva para de aceitar lançamento novo
   naquela comanda até a cobrança terminar. O que chegar nesse meio-tempo fica para a próxima vez da comanda, marcado
   para conferir.
6. **Terminar:** a venda gravada leva "paga" ao grupo. Se o caixa desistir, ele libera a comanda. Se ele cair antes de
   pagar, a reserva abandonada expira em 60 s. Pagamento com resultado desconhecido (TEF) **não** expira sozinho: só
   o próprio caixa ou o gerente libera.
7. **Quando a internet volta:** cada caixa envia a própria fila ao StarChef, como sempre. A rede não cria fila nova:
   ela só conta aos colegas o que já está na fila de cada um.

### O que esperar com 2, 3 ou mais caixas

A regra da maioria protege o dinheiro, mas exige caixas ligados:

| Caixas na loja | Maioria | Sem internet, a comanda pode ser cobrada se… |
|---|---|---|
| 2 | 2 | os **dois** estiverem ligados e se enxergando |
| 3 | 2 | pelo menos 2 estiverem ligados |
| 4 | 3 | pelo menos 3 estiverem ligados |
| 5 | 3 | pelo menos 3 estiverem ligados |

Venda de balcão (sem comanda) não depende da rede: cada caixa vende sozinho. Um PC que saiu de uso deve ser
**revogado** no StarChef, senão ele continua contando na maioria por até 30 dias.

A rede olha 7 dias para trás: uma loja sem internet por dias ainda vê e cobra o que foi lançado.

Código: `src/main/lan/`:
- `node.ts`: porta, aviso e troca;
- `channel.ts`: aperto de mão e cifra;
- `peers.ts`: lista de colegas;
- `store.ts`: eventos;
- `closing.ts`: reserva e maioria;
- `group.ts`: liga tudo à loja aberta.

O teste `tests/e2e/rede-processos.e2e.mjs` sobe 3 PDVs e derruba caixas à força no meio da venda.

## 5. Instalação

**Arquivos da release (GitHub, workflow Build a cada tag `v*`):**

| Sistema | Arquivo | Como instala |
|---|---|---|
| Windows | `StarChef-Desktop-Setup-x.y.z.exe` | instalador: escolhe a pasta e cria atalho na área de trabalho |
| Windows | `StarChef-Desktop-x.y.z-win-x64-portatil.zip` | descompacta e abre `StarChef Desktop.exe` |
| Linux | `StarChef-Desktop-x.y.z-linux-amd64.deb` | `sudo apt install ./arquivo.deb` |
| Linux | `StarChef-Desktop-x.y.z-linux-x64-portatil.zip` | descompacta e abre `starchef-desktop` |

O instalador já traz o **Comunicador Fiscal** (AcbrFiscal). O PDV o abre sozinho só neste PC (127.0.0.1, porta 8031
ou a próxima livre).

**Para todos os usuários ou só para o usuário:** para todos pede administrador e já cria a regra do firewall da rede
da loja. Só para o usuário não pede administrador, e o Windows pergunta sobre o firewall depois.

### Sem certificado de assinatura de código (como está hoje)

- O workflow empacota com `CSC_IDENTITY_AUTO_DISCOVERY=false`: o `.exe` sai **sem assinatura**.
- O Windows mostra "**Editor desconhecido**" e o SmartScreen pode avisar "O Windows protegeu o computador". Para
  instalar: **Mais informações › Executar assim mesmo**. Antivírus mais rígidos podem pôr o arquivo em quarentena.
- A segurança vem de baixar do GitHub (https) e do hash de cada arquivo conferido na atualização.
- Funciona normalmente. O custo é só o aviso na primeira instalação.

### Com certificado de assinatura de código

- Compre um certificado de **assinatura de código** (Code Signing, OV ou EV) emitido para a empresa. Não é o
  certificado A1 da nota fiscal: são coisas diferentes.
- No GitHub (Settings › Secrets › Actions), crie `CSC_LINK` (o `.pfx` em base64, ou o link dele) e `CSC_KEY_PASSWORD`
  (a senha). No `build.yml`, passe esses dois segredos no passo "Empacotar" e tire o `CSC_IDENTITY_AUTO_DISCOVERY`.
  Certificado EV em token USB ou em nuvem precisa de outro jeito de assinar: veja a documentação do electron-builder.
- No `electron-builder.yml`, preencha `win.signtoolOptions.publisherName` com o nome exato do certificado. Assim o
  atualizador confere que a versão nova é do mesmo editor.
- Resultado: o Windows mostra o nome da empresa e o aviso do SmartScreen some, de vez com EV ou com o tempo com OV.
  Alerta de antivírus diminui bastante.

### Certificado A1 (nota fiscal), que é outra coisa

Não faz parte da instalação. Na primeira vez que um **gerente** entra no caixa, o PDV baixa do StarChef o A1 da loja e
o grava cifrado no Comunicador Fiscal. A senha e o certificado nunca ficam legíveis em disco nem vão para a tela. Sem
A1, a nota é pedida à nuvem do StarChef. Ver `03-instalacao.md`, passo 5.

## 6. Atualização

**No caixa:**
- ao abrir o app, ele procura versão nova e mostra a porcentagem do download. Dá para pular até a próxima abertura;
- a cada 6 h ele só baixa, e o rodapé mostra "Atualizar para x.y.z";
- em **F8 › Atualização** há o botão **Buscar atualização**.

A instalação espera se houver venda em andamento, nota sendo enviada, TEF ou cupom imprimindo. Nunca volta para versão
menor e nunca mexe no banco, nas filas ou nas notas.

**Como cada instalação troca:**
- **Instalador do Windows:** o próprio instalador roda em silêncio, espera o app fechar e reabre (electron-updater, o
  atualizador do electron-builder, lendo o `latest.yml`). Se a versão nova não abrir 3 vezes, a anterior é
  reinstalada sozinha.
- **Portátil (Windows/Linux):** extrai ao lado e troca as pastas depois que o app fecha. Se falhar, a antiga volta.
- **.deb:** pede a senha de administrador e reinstala.

### Sem certificado de assinatura de código

- **Instalador do Windows:** a confiança vem do https do GitHub e do **SHA-512** no `latest.yml`. Arquivo alterado no
  caminho tem outro hash e é recusado.
- **Portátil e Linux:** além do SHA-256, o `latest.json` é **assinado com Ed25519**. A chave pública está no app
  (`PUBLIC_KEY` em `src/main/update/index.ts`); a privada fica só com você e no segredo `UPDATE_PRIVATE_KEY` do GitHub.
  Manifesto sem essa assinatura é recusado.
- **Falta criar o segredo `UPDATE_PRIVATE_KEY`** com o conteúdo de `C:\Users\matheus\.starchef\starchef-atualizacao.pem`.
  Sem ele, o workflow se recusa a publicar a release, de propósito: os portáteis e o Linux não conseguiriam
  atualizar.
- **Perder a chave privada** deixa os terminais sem atualização automática (só reinstalando). Guarde cópia fora deste
  PC.

### Com certificado de assinatura de código

- Tudo acima continua igual. O instalador e o app saem assinados, e com `publisherName` preenchido o electron-updater
  só instala versão assinada pelo **mesmo editor**.
- Atenção à troca: terminais já instalados sem `publisherName` aceitam a primeira versão assinada normalmente. A
  partir dela, versão sem assinatura ou de outro editor é recusada. Renove o certificado antes de vencer e mantenha o
  mesmo nome de empresa.

### Publicar uma versão

1. Suba `version` no `package.json` e faça commit.
2. Crie e envie a tag `vX.Y.Z`. O workflow confere a versão, roda tipos e testes, gera os pacotes, o `latest.yml` e o
   `latest.json` assinado, e publica a release.
3. Os caixas pegam a versão na próxima abertura (ou pela F8).

Ver `05-atualizacao.md` para os detalhes.

## 7. Onde olhar quando algo der errado

| Sintoma | Onde ver |
|---|---|
| Venda ou caixa não chegou ao StarChef | **F9** (fila, motivo de cada recusa, Reenviar tudo) |
| Caixa não enxerga o outro | **F8 › Rede da loja**; firewall (porta 47815); rede do Windows como Privada; terminal ativo no StarChef |
| Nota não saiu | **F8 › Nota fiscal** (fila de notas, Refazer) |
| Balança sem peso | **F8 › Equipamentos › Balança** (porta, protocolo, teste); cabo; emulador para descartar o PDV |
| Atualização não instala | **F8 › Atualização**; `updates/atualizacao.log` na pasta de dados |
| `npm run dev` pesado | `dev-memoria.log` na pasta do projeto (o vigia fecha tudo acima de 4 GB) |
