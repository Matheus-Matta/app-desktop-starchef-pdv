# Atualização automática

Funciona como no PDV do StarChef: cada release do GitHub (`app-desktop-starchef-pdv`) traz um `latest.json` com a versão e, para cada jeito de instalar, o arquivo com SHA-256 e tamanho. O app lê `releases/latest/download/latest.json`.

## Publicar uma versão
1. Suba `version` no `package.json` (ex.: `0.2.0`) e faça commit.
2. Crie e envie a tag `v0.2.0`. O workflow **Build** confere que a tag bate com a versão, roda os testes, gera os quatro pacotes, o `latest.json`, e publica a release.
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
| Windows, instalador | `Setup-x.y.z.exe` | Instala em silêncio na mesma pasta, com a janela **Atualizando…** na frente mostrando a etapa. Enquanto o roteiro trabalha, `updates/instalando.trava` impede o PDV de abrir (avisa "Atualização em andamento" e fecha). No fim o roteiro tira a trava, abre o app e confere que abriu, tentando de novo (e pelo Explorer). Tudo fica em `updates/atualizacao.log`. |
| Windows, zip portátil | `win-x64-portatil.zip` | Extrai ao lado (`<pasta>.new`); depois que o app fecha, um script troca as pastas e reabre. Se a troca falhar, a pasta antiga volta e abre. |
| Linux, zip portátil | `linux-x64-portatil.zip` | Igual ao portátil do Windows. |
| Linux, .deb | `linux-amd64.deb` | Pede a senha de administrador (`pkexec`), instala e reabre. Cancelada a senha, reabre a versão antiga. |

O portátil precisa de permissão de escrita na pasta onde está.

**Se a versão nova não abrir** três vezes, a anterior é reinstalada sozinha e a ruim não é tentada de novo. Só no Windows com instalador, quando o instalador anterior está guardado (veio por atualização automática) e a nova não chegou a mudar o banco; fora disso, publique uma versão corrigida.

## Assinatura (opcional)
Sem nada configurado, a confiança vem do https do GitHub e do SHA-256 de cada arquivo (como no StarChef). Para exigir assinatura também:
1. `node scripts/assinar-versao.mjs chave <pasta fora do projeto>`: cria o par. Guarde a privada com cópia; perdê-la impede os terminais de atualizar.
2. No GitHub: Settings › Secrets › Actions, segredo `UPDATE_PRIVATE_KEY` com o conteúdo do `.pem`.
3. Em `src/main/update/index.ts`, preencha `PUBLIC_KEY` e publique uma versão. A partir dela, manifesto sem assinatura é recusado.
