# Atualização automática

Cada release do GitHub (`app-desktop-starchef-pdv`) traz dois manifestos, lidos em `releases/latest/download/`:
- `latest.yml`: o do **instalador do Windows**, gerado pelo electron-builder e lido pelo electron-updater (versão, arquivo e SHA-512).
- `latest.json`: o do **portátil e do Linux** (e dos terminais até a 0.1.16), como no PDV do StarChef: versão e, para cada jeito de instalar, o arquivo com SHA-256 e tamanho.

## Publicar uma versão
1. Suba `version` no `package.json` (ex.: `0.2.0`) e faça commit.
2. Crie e envie a tag `v0.2.0`. O workflow **Build** confere que a tag bate com a versão, roda os testes, gera os quatro pacotes, o `latest.yml` e o `latest.json`, e publica a release.
3. Os terminais pegam a versão nova na próxima abertura (ou em F8 › Atualização).

## No terminal
- **Ao abrir o app:** busca sozinho. Havendo versão nova, a tela de atualização cobre o sistema (cor de fundo do tema) com a porcentagem do download. **Pular atualização** para o download e libera o sistema até a próxima abertura. Baixou: instala e o app abre de novo na versão nova.
- **F8 › Atualização:** versão em uso, jeito de instalação e o botão **Buscar atualização**, que mostra a porcentagem e instala ao terminar. Sem rede ou sem release, diz o motivo.
- **A cada 6 h:** só baixa; o rodapé mostra "Atualizar para x.y.z".
- A instalação espera se houver venda em andamento, nota sendo enviada, TEF ou cupom imprimindo.
- Nunca instala versão menor. Bancos, filas e notas ficam na pasta de dados do usuário e não são tocados.
- No modo de desenvolvimento (`npm run dev`) fica desligada.

## Como cada instalação troca de versão
| Instalação | Arquivo | Como troca |
|---|---|---|
| Windows, instalador | `Setup-x.y.z.exe` | Pelo **electron-updater** (o atualizador do electron-builder), sem roteiro nosso: o próprio instalador roda em silêncio, espera o app fechar, instala na pasta do registro e abre o app de novo (`--force-run`). Leva cerca de 1 minuto sem janela; a tela avisa antes de fechar. O registro fica em `updates/atualizacao.log`. |
| Windows, zip portátil | `win-x64-portatil.zip` | Extrai ao lado (`<pasta>.new`); depois que o app fecha, um script troca as pastas e reabre. Se a troca falhar, a pasta antiga volta e abre. |
| Linux, zip portátil | `linux-x64-portatil.zip` | Igual ao portátil do Windows. |
| Linux, .deb | `linux-amd64.deb` | Pede a senha de administrador (`pkexec`), instala e reabre. Cancelada a senha, reabre a versão antiga. |

O portátil precisa de permissão de escrita na pasta onde está. Se o Windows não deixar o roteiro de troca começar (antivírus, política), o app **não fecha**: fica aberto e diz o motivo.

### Por que o instalador não usa mais roteiro (0.1.17)
Até a 0.1.16 a troca do instalador era um roteiro PowerShell escondido que fechava o app, rodava o instalador e reabria. Antivírus e políticas do Windows barram esse tipo de roteiro, e aí o app fechava sem ninguém para reabrir. O mercado (electron-updater, Squirrel/Velopack, Chrome) deixa a troca e a reabertura com um executável próprio, nunca com roteiro. A instalação continua só **ao abrir** ou pelo **botão**, nunca ao fechar o app: no desligamento do Windows o instalador pode ser morto no meio.

**Passagem da 0.1.16 para a 0.1.17:** a 0.1.16 ainda troca pelo roteiro antigo. Se num terminal ela não conseguir, instale a 0.1.17 uma vez pelo `Setup` da release; daí em diante vale o electron-updater.

**Se a versão nova não abrir** três vezes, a anterior é reinstalada sozinha (o instalador dela, guardado em `updates/`, roda direto, sem roteiro) e a ruim não é tentada de novo. Só no Windows com instalador, quando o instalador anterior está guardado (veio por atualização automática) e a nova não chegou a mudar o banco; fora disso, publique uma versão corrigida.

## Assinatura
Sem nada configurado, a confiança vem do https do GitHub e do hash de cada arquivo (SHA-512 no `latest.yml`, SHA-256 no `latest.json`). Assinar o código do instalador (certificado de assinatura de código) é o que mais reduz alerta de antivírus e do SmartScreen; com ele, preencha `win.signtoolOptions.publisherName` no `electron-builder.yml` para o electron-updater conferir o assinante.

**O `latest.json` é assinado (Ed25519) a partir da versão seguinte à 0.1.17.** A chave pública está em `PUBLIC_KEY` (`src/main/update/index.ts`); a privada fica fora do repositório e no segredo `UPDATE_PRIVATE_KEY` do workflow. Todas as versões lançadas (0.1.0 em diante) já leem o manifesto assinado; as que têm a chave recusam o que não tiver a assinatura dela.

- `scripts/manifesto.mjs` não publica se o app tem `PUBLIC_KEY` e o segredo está vazio, ou se o segredo não é o par dela: a release sairia e nenhum portátil ou Linux conseguiria atualizar.
- Perder a privada, ou trocar a chave, deixa os terminais com a chave antiga sem atualização automática (só reinstalando). Guarde cópia.
- O instalador do Windows lê o `latest.yml` do electron-updater: a assinatura dele é a de código, não esta.

Como foi feito (para refazer com outra chave, só num app novo):
1. `node scripts/assinar-versao.mjs chave <pasta fora do projeto>`: cria o par. Guarde a privada com cópia; perdê-la impede os terminais de atualizar.
2. No GitHub: Settings › Secrets › Actions, segredo `UPDATE_PRIVATE_KEY` com o conteúdo do `.pem`.
3. Em `src/main/update/index.ts`, preencha `PUBLIC_KEY` e publique uma versão. A partir dela, manifesto sem assinatura é recusado.
