# Pendências

O que falta para dar o planejamento por encerrado e **depende do dono do projeto**. Responda na linha **Resposta**. Atualizado em 18/12/2026.

| # | Pendência | O que trava | Prioridade |
|---|---|---|---|
| 1 | Homologação fiscal com certificado real | Uso em produção | Alta |
| 2 | ~~Repositório git do desktop~~ | — | Criado em 26/11/2026 |
| 3 | ~~Publicar StarChef v3.2.2~~ | — | Enviada em 25/11/2026 |
| 4 | ~~Publicar o app-fiscal-acbr v1.2.0~~ | — | Enviada em 26/11/2026 |
| 5 | Regras fiscais a confirmar com o contador | Nota certa na produção | Alta |
| 6 | Taxa de entrega | Valor cobrado | Média |
| 7 | Equipamentos reais | Uso em loja | Alta |
| 8 | ~~Atualização automática~~ | — | Ligada em 27/11/2026 (pelo GitHub) |
| 9 | Assinatura digital do instalador | Aviso do Windows | Média |
| 10 | TEF e PIX integrado | Cartão sem digitar | Baixa |
| 11 | ~~Balança Rápida~~ | — | Feita em 18/12/2026 (F8 › Mais) |
| 12 | Consumo interno | Item do plano | Baixa |
| 13 | Emitente com CNPJ alfanumérico | Só empresas abertas com o CNPJ novo | Baixa |
| 16 | Publicar o comunicador avulso (app-fiscal-acbr) | Build do desktop a partir da próxima tag | Alta |
| 17 | Publicar o StarChef com a venda atrasada e o A1 do desktop | Venda de turno fechado por outro operador; A1 automático | Alta |

---

## 1. Homologação fiscal
Nenhuma nota foi autorizada pela SEFAZ real. Coloque certificado, senha e CSC em F8 › Nota fiscal (não envie por mensagem) e siga o bloco 1 e 2 de `07-testes-manuais.md`.

**Resposta:**

## 2. Repositório git do desktop
O projeto só existe neste computador e não tem histórico. Posso criar o repositório local? Para ter cópia fora, informe o endereço no GitHub (privado).

**Resposta:** não por enquanto (25/11/2026). Depois (26/11/2026): criado e enviado para `github.com/Matheus-Matta/app-desktop-starchef-pdv`, com o workflow que gera instalador e zip portátil para Windows e Linux.

## 3. Publicar o StarChef v3.2.2
Pronto e testado em `D:\projetos\starchef-nota-desktop`, sem commit: a rota passa a guardar na auditoria **por que** a venda do desktop está sem nota. Sem ela nada trava; só não aparece o motivo. Posso fazer commit, push e tag?

**Resposta:** sim, se passar nos testes (25/11/2026). Feito: 2591 testes, nenhuma falha; tag v3.2.2 enviada.

## 4. Publicar o app-fiscal-acbr v1.2.0
A inutilização e o XML do evento de cancelamento estão prontos e testados **só localmente**: branch `feature/inutilizacao`, commit `f472a79`, em `D:\projetos\fiscal_acbr-inutilizacao`. O instalador atual do desktop já embute essa versão. Publico a v1.2.0 (push e tag)? Continua faltando o XML de nota recuperada por consulta: a ACBrLib não o devolve na consulta.

**Resposta:** mexer só local (25/11/2026). Publicação: 

**Mudança (26/11/2026):** o desktop não embute mais o comunicador; usa o que você instala e deixa aberto no PC. Então a inutilização só funciona se o comunicador instalado tiver essa versão. Com um mais antigo, a tela recusa com o motivo e o resto funciona.

## 5. Regras a confirmar com o contador
- **Entrega:** a nota sai como operação presencial (`indPres=1`). O StarChef usa `4` (entrega em domicílio) na emissão dele; nesse caso a SEFAZ costuma exigir destinatário e endereço na nota, o que precisa ser confirmado antes de mudar.
- **IBS/CBS:** montado pelas regras do StarChef (CST 000, 200, 410, 510 e 515; alíquotas só de **2026**). Em dezembro é preciso informar as de 2027: sem elas o app **recusa** a nota em janeiro, de propósito, nas lojas com IBS/CBS ligado.
- **CST 10, 20, 51, 70:** bloqueados com motivo. O cadastro do StarChef não tem redução de base nem ST próprias.
- **Contingência:** o app avisa 24 h. Confirme o prazo da sua UF.
- **PIS/COFINS:** base igual à do StarChef (sem excluir o ICMS).

**Resposta:**

## 6. Taxa de entrega
A taxa de 10% já entra sozinha ao cobrar comanda, com opção de tirar (decidido em 25/11/2026). A de **entrega** continua pelo acréscimo: deve entrar sozinha? O StarChef tem zonas de entrega com valor; uso a zona do endereço?

**Resposta:**

## 6b. Senha do restaurante
Desconto de quem não é gerente agora pede a senha de ações do caixa da loja (cadastro do restaurante no StarChef). Sem senha cadastrada, só gerente dá desconto. Observação do StarChef: depois de cadastrada, a senha só pode ser trocada; enviar vazio mantém a atual (API e Admin). Decidido em 25/11/2026: aprovação só pela senha do restaurante (sem usuário e senha). Cancelar venda concluída no desktop exige que a loja tenha a senha cadastrada. Gerente continua sem digitar a senha para desconto e para cancelar item ou venda em andamento: está certo?

**Resposta:**

## 7. Equipamentos
Nenhuma balança, impressora, leitor serial ou segundo monitor foi usado. Informe marca e modelo do que a loja usa e teste pelos blocos 3 a 6 e 9 de `07-testes-manuais.md`.

**Resposta:**

## 8. Atualização automática
Pronta e desligada. Onde publicar os arquivos (endereço https)? A chave de assinatura deve ser criada e guardada por você (`05-atualizacao.md`). Falta testar uma troca real de versão.

**Resposta:** como no StarChef (27/11/2026). Ligada pelas releases do GitHub: busca ao abrir, tela com porcentagem e opção de pular, e botão em F8 › Atualização. Assinatura opcional. Falta você testar uma troca real: instale a v0.1.0, publique a v0.2.0 e abra o app.

## 9. Assinatura digital
Exige comprar um certificado de código. Sem ele o Windows mostra "editor desconhecido" e o antivírus pode acusar.

**Resposta:**

## 10. TEF e PIX integrado
A estrutura está pronta, sem fornecedor. Qual será (SiTef, PayGo, Mercado Pago, outro)?

**Resposta:** não usamos ainda (informado em 25/11/2026).

## 11. ~~Balança Rápida~~
Feita em 18/12/2026 (doc 10, seção 3.3): F8 › Mais › Balança Rápida, com os tempos da loja e o produto por quilo da
balança vindos do StarChef. Sem mudança no StarChef: usa a rota de pesagem que já existe. Testes de loja: 07, seção 3b.

**Resposta:**

## 12. Consumo interno
O envio de vendas do StarChef não aceita esse tipo de pedido. Precisa de mudança no servidor e de definir o que acontece com estoque, nota e caixa. É necessário?

**Resposta:**

## 13. Emitente com CNPJ alfanumérico
O CNPJ com letras do **consumidor** já é aceito. Para o **emitente**, o emissor (`app-fiscal-acbr`) ainda exige chave só com números na consulta e no cancelamento. Só afeta loja aberta com o CNPJ novo. Corrijo junto da v1.2.0?

**Resposta:**

## 14. Publicar a mudança do StarChef para o desktop (CSC e nota do terminal)
Pronto **só localmente**, sem commit: branch `feature/csc-para-o-desktop` em `D:\projetos\starchef-nota-desktop`. (1) `GET /fiscal/config/{id}/desktop-csc/` entrega o CSC a quem é da loja (ou admin), com auditoria; (2) `Order.fiscal_by_terminal` (migração `orders/0017`) e `nota_no_terminal` no envio: a nuvem não emite a nota que o terminal emitiu. Testes: notas e pedidos do servidor (827, 10 pulados que pedem Postgres ou comunicador), migração conferida e lint limpo; a suíte inteira ainda não. O servidor de teste do desktop (18080) continua na versão antiga. Sem publicar, o desktop segue funcionando: usa o CSC guardado no comunicador e, com "Sempre pelo Comunicador", a nuvem também emitiria (deixe desligado até publicar). Posso rodar os testes, fazer commit, push e tag?

**Resposta:** commit, push e tag (26/11/2026). Feito: suíte inteira com 2598 testes, nenhuma falha; tag **v3.2.3** enviada (release/v3.0.0). Falta atualizar o servidor de teste do desktop (18080) para essa versão.

## 15. Comunicador: CSC na chamada
A tela Emitente do `app-fiscal-acbr` agora pede só certificado e senha (branch local `feature/csc-na-chamada`, em `D:\projetos\fiscal_acbr-inutilizacao`, sem commit). Só vale depois de gerar e instalar o comunicador de novo.

**Resposta:** commit, push e tag (26/11/2026). Feito: tag **v1.2.0** enviada (main), com a inutilização e o CSC na chamada. O GitHub gera o instalador pela tag; instale-o no PC no lugar do comunicador atual.

## 16. Publicar o comunicador avulso (app-fiscal-acbr)
O instalador do desktop agora leva o Comunicador Fiscal dentro (doc 10). O build baixa do Release do `app-fiscal-acbr` o
`AcbrFiscal-<versão>-windows-x64.zip` / `-linux-x64.tar.gz` e confere o SHA-256 no `SHA256SUMS.txt`. Hoje o Release
(v1.3.2) só tem o `.exe` portátil e o AppImage: a branch `feature/comunicador-avulso` passa a publicar também o avulso.
Sem publicar uma versão com ele, a próxima tag do desktop **falha** no passo Empacotar (de propósito: nunca sai instalador
sem comunicador). Desde 30/12/2026 o instalador leva sempre o Release estável mais novo do comunicador (`latest`; para fixar uma,
`COMUNICADOR_VERSAO=1.4.0` ou `--versao`) (e, desde 19/12/2026, o PDV instalado também busca sozinho as versões novas 1.x do comunicador). Cada
Release do comunicador agora sai com o `SHA256SUMS.txt` assinado (Ed25519): antes da tag, o segredo `ASSINATURA_RELEASE`
tem de estar no repositório app-fiscal-acbr (a chave privada está em `C:\Users\matheus\.starchef\comunicador-release-ed25519.pem`;
a pública já está no desktop). Sem ele, o Release para no passo Assinar. Posso cadastrar o segredo, fazer push e a tag v1.3.3 do
comunicador?

**Resposta:**

## 17. Publicar o StarChef: venda atrasada e A1 do desktop
Duas branches a partir de `release/v3.0.0`, testadas, sem merge:
- `fix/venda-atrasada-outro-operador` (enviada): venda assinada de um turno fechado entra no turno dela mesmo com outro
  operador no caixa. O desktop 0.1.17 já usa; num StarChef mais antigo a venda fica recusada com o motivo.
- `feature/certificado-do-desktop` (só local, D:\projetos\starchef-certificado): `GET /fiscal/config/{id}/desktop-certificate/`
  entrega o A1 ao PDV, só para gerente da loja ou admin, terminal não revogado, com auditoria
  `desktop_certificate_delivered`. Sem ela, o desktop mostra "precisa do StarChef 3.2.21" e o A1 segue sendo escolhido à mão.
  O envelope sai assinado só com a variável `STARCHEF_A1_ENVELOPE_KEY` no servidor do StarChef (a chave privada está em
  `C:\Users\matheus\.starchef\starchef-envelope-ed25519.pem`; a pública vai embutida no comunicador). Sem ela, o A1 vai como antes.
  Desde 19/12/2026 a mesma rota aceita `?chave=` (a pública do comunicador do caixa) e devolve o A1 num envelope que só
  aquele comunicador abre (o PDV só repassa).

Posso juntar as duas na `release/v3.0.0` e publicar (3.2.20 e 3.2.21, ou uma só)?

**Resposta:**

---

## Decisões já tomadas
- Certificado: até 18/12/2026, A1 e senha digitados no comunicador. Desde 18/12/2026 (doc 10), o comunicador vem no instalador e o PDV grava nele o A1 cadastrado no StarChef quando um gerente entra no caixa; à mão continua possível. O CSC e o resto vêm do StarChef.
- Código de barras é o `ean` do produto.
- Testes manuais ficam com você.
- Doc 10, parte 4 (rede local): feita a Entrega 6 (os caixas se acham, autenticados e cifrados, e mostram os lançamentos e pesagens uns dos outros sem internet; comanda com item de outro caixa que este não tem não é cobrada aqui). A Entrega 7 (cobrar sem internet em qualquer caixa, com consenso entre os caixas) foi feita em 19/12/2026, a pedido, junto com o envelope assinado, o XML guardado no comunicador e o diagnóstico da F8; precisa do StarChef com o repasse assinado para o autor original ficar registrado. Também feitos em 19/12/2026: bandeja, comunicador que se atualiza sozinho, A1 em envelope cifrado e painel de revisões dos terminais.
- F8 › Nota fiscal fica livre para qualquer operador (trocar o comunicador, endereço e ligar a emissão), como sempre foi. Só baixar o A1 do StarChef e inutilizar números pedem gerente (decidido em 19/12/2026).
- Taxa de serviço: percentual do cadastro da loja sobre o subtotal, entra ao cobrar comanda e o caixa pode tirar.
- Cobrar comanda, trocar de mesa e cancelar item exigem conexão, porque a comanda é compartilhada. Lançar e mandar à cozinha funcionam sem rede.
- Zustand e Electron Updater, citados no plano, não são usados: o primeiro não fez falta; o segundo confia na assinatura de código, que não existe, então a atualização usa assinatura própria.
