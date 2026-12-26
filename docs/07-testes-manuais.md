# Testes manuais

O que os testes automáticos **não** conseguem provar: equipamento real, SEFAZ real, dois monitores, instalação e troca de versão. Marque `[x]` ao passar. Se falhar, anote a versão, o passo e a mensagem da tela.

**Antes de começar**
- Use **homologação** (o app mostra "Homologação" em F8 › Nota fiscal). Não teste em produção.
- Servidor: StarChef **v3.2.2** ou mais novo. No cadastro fiscal da loja, provedor **Manual**; senão saem duas notas por venda.
- Servidor de teste neste computador: `http://127.0.0.1:18080/api/v1`, usuários `admin` e `caixa.maria`, senha `admin12345` (só dados de demonstração). Ele é o v3.1.25: serve para venda e comanda, **não** para guardar ou cancelar nota.

| Bloco | Precisa de | Obrigatório antes de produção |
|---|---|---|
| 1. Fiscal | Certificado A1, CSC, internet | Sim |
| 2. Quedas e contingência | Poder desligar a internet | Sim |
| 3. Balança | Balança real | Se vender por peso |
| 4. Impressora e gaveta | Impressora térmica | Sim |
| 5. Leitor | Leitor real | Sim |
| 6. Cozinha | Impressora de cozinha | Se usar |
| 7. Comandas e pedidos | Dois computadores | Se usar |
| 8. Caixa e permissões | Usuários de perfis diferentes | Sim |
| 9. Visor do cliente | Segundo monitor | Se usar |
| 10. Instalação e atualização | Máquina limpa | Sim |
| 11. Tela e uso | Tela de toque, resoluções | Sim |

---

## 1. Fiscal (SEFAZ de homologação)
Nenhuma nota deste projeto foi autorizada pela SEFAZ real até agora.

- [ ] 1.0 Instalação nova, sem comunicador à parte: F8 › Nota fiscal › Comunicador Fiscal mostra **O do StarChef (vem instalado)**, "Funcionando", a versão e a porta. No Gerenciador de Tarefas, `AcbrFiscal.exe` está aberto; fechá-lo à força: em segundos o PDV o abre de novo. **Reparar** reinicia. Fechar o PDV fecha o comunicador junto.
- [ ] 1.0a Certificado do StarChef (StarChef 3.2.21+, A1 cadastrado na loja): entrar como **caixa** num PC novo mostra "Falta um gerente entrar neste caixa". Entrar como **gerente**: em até 1 min aparece "Certificado A1 do StarChef: recebido", com a validade, sem escolher arquivo nem digitar senha. No StarChef, a auditoria mostra `desktop_certificate_delivered` com o terminal. Trocar o A1 no StarChef e clicar **Baixar do StarChef**: o novo vale. Em `%APPDATA%\StarChef Desktop` não aparece o .pfx nem a senha.
- [ ] 1.0b2 Comunicador à parte (quem já usava): **Outro, instalado à parte**, endereço da tela Acesso dele (normalmente `http://127.0.0.1:8030`), colar o token, **Salvar e testar**. Esperado: "Conectado"; o do StarChef fecha. Fechar o comunicador: em até 10 s aparece "Comunicador desconectado"; venda feita assim fica na fila e sai sozinha ao abrir de novo. Token errado: "recusou o token". Atualizando um PDV que já tinha token salvo, ele continua no comunicador à parte.
- [ ] 1.0b Com "SEFAZ simulada" ligada no comunicador: aparece a etiqueta vermelha "SEFAZ SIMULADA" e a nota **não** vai ao StarChef. Desligue antes de testar com a SEFAZ.
- [ ] 1.1 F8 › Nota fiscal: escolher o A1, senha, CSC, série própria e ligar. Esperado: "A1 até …", "CSC guardado", "Fiscal: ok".
- [ ] 1.2 Senha errada e certificado de outro CNPJ. Esperado: recusa com o motivo, nada salvo.
- [ ] 1.3 Cabeçalho mostra "SEFAZ: ok" em até 5 minutos.
- [ ] 1.4 Venda em dinheiro com troco. Esperado: autorizada, DANFE com QR Code que abre no celular.
- [ ] 1.5 Venda com CPF (Ctrl+U).
- [ ] 1.6 Venda em PIX, crédito, débito e voucher, uma de cada. Esperado: nenhuma rejeição **391**.
- [ ] 1.7 Dois pagamentos na mesma venda.
- [ ] 1.7a **Troco em cartão** (StarChef › Restaurante › "Permitir troco em cartão, PIX e voucher" ligado, Sincronizar): venda de R$ 50,00 paga com PIX de R$ 100,00 mostra "Troco R$ 50,00"; a nota sai com vTroco e o caixa espera R$ 50,00 a menos na gaveta. Desligado e Sincronizar: o mesmo PIX é recusado com "Este restaurante dá troco só em dinheiro: receba no máximo R$ 50,00". Cobrança integrada (TEF) nunca passa do restante. O recibo da venda paga só no PIX mostra "Troco R$ 50,00" logo abaixo do PIX; o Relatório (F8) e o papel do fechamento mostram Dinheiro −R$ 50,00 (o que saiu da gaveta), e a soma das formas fecha com o total vendido.
- [ ] 1.7b **Emissão ao confirmar a impressão** (StarChef › Restaurante › Emissão da NFC-e = "Emitir ao confirmar a impressão", Sincronizar; nota por este PDV): ao concluir, aparece "Emitir e imprimir a NFC-e?". Enter emite e o DANFE sai quando ficar pronto; Esc imprime o recibo e a venda vai ao StarChef sem nota (F8 › Nota fiscal não mostra número gasto). O próximo "sim" usa o número seguinte, sem buraco. "Nunca emitir": nenhuma pergunta nem nota; o botão Nota fiscal do pedido emite (normal, não em contingência) e o DANFE sai quando ficar pronto.
- [ ] 1.7c Venda que ficou sem nota (Esc no 1.7b, ou "Nunca emitir"): no StarChef o pedido aparece como nota do terminal; "Emitir nota" lá não emite na nuvem: o PDV, ligado, emite na próxima sincronização (até 1 min) e o pedido recebe a nota. Uma nota só.
- [ ] 1.7d **Emissão ligada com venda ainda na fila** (loja que emite sempre): com F8 › "Emitir pelo Comunicador local" desligado e sem rede, vender; ligar a emissão e voltar a rede. A venda sobe sem a marca do terminal e a nuvem emite a nota dela; o botão Nota fiscal do pedido recusa com "a NFC-e dela é da nuvem" (não sai uma segunda nota).
- [ ] 1.8 Produto por peso, com desconto e com acréscimo.
- [ ] 1.9 Produto de cada perfil tributário que a loja usa (ICMS normal e ST). Os não suportados devem **bloquear com motivo**, nunca emitir errado.
- [ ] 1.9b Loja com **IBS/CBS ligado**: venda com os perfis usados; o grupo aparece em cada item e no total do XML.
- [ ] 1.10 Produto com NCM inválido. Esperado: "Recusada" com o motivo; corrigir no StarChef, esperar 5 min, **Refazer**. Esperado: autorizada no mesmo número.
- [ ] 1.11 No StarChef, a nota aparece com chave, série, total, CPF e XML, e **não há segunda nota**.
- [ ] 1.12 Cancelar (F2) em até 30 min com a senha do restaurante. Esperado: nota cancelada na SEFAZ, pedido estornado no StarChef, dinheiro fora do esperado do caixa.
- [ ] 1.13 Cancelar depois do prazo. Esperado: recusa da SEFAZ e a venda continua de pé.
- [ ] 1.14 Cancelar com senha de caixa comum. Esperado: recusado antes de ir à SEFAZ.
- [ ] 1.15 Exportar XMLs do mês (F8 › Nota fiscal): nota, **evento de cancelamento** (`-canc.xml`) e inutilização. Abrir no validador da SEFAZ ou com o contador.
- [ ] 1.15b **Inutilização:** pular um número de propósito (próximo número +1), emitir uma nota e inutilizar o pulado em F8 › Nota fiscal. Esperado: protocolo. Tentar inutilizar número usado: não é oferecido.
- [ ] 1.15c Inutilizar o número de uma nota recusada e depois **Refazer**: sai com outro número.
- [ ] 1.15d Nota de comanda com taxa de 10%: total da nota igual ao cobrado.
- [ ] 1.16 Venda de **entrega**: conferir com o contador se "operação presencial" está correto.
- [ ] 1.17 Fechar e abrir o app: continua emitindo sem digitar senha, e o número segue a sequência.

- [ ] 1.12 F8 › Nota fiscal › Pasta dos XMLs: escolher a pasta. Esperado: as notas já emitidas aparecem em `pasta\MMAAAA\dia`; a próxima nota entra sozinha; o cancelamento aparece ao lado (`-canc.xml`).

## 2. Quedas e contingência
- [ ] 2.1 Desligar a internet e vender. Esperado: nota em contingência, **duas vias**, "Contingência: 23 h" no cabeçalho.
- [ ] 2.2 Religar. Esperado: transmite sozinha e vira "Autorizada"; o StarChef recebe venda e nota.
- [ ] 2.3 Deixar uma contingência perto do prazo. Esperado: aviso vermelho com menos de 6 h.
- [ ] 2.4 Servidor StarChef fora, internet ok. Esperado: nota **normal** autorizada; venda fica "A enviar".
- [ ] 2.5 Puxar o cabo de rede **no meio** da emissão. Esperado: "Conferindo"; consulta antes de reenviar; nunca duas notas.
- [ ] 2.6 Desligar o computador da tomada com itens na venda. Esperado: a venda volta.
- [ ] 2.7 Desligar da tomada logo após "Finalizar". Esperado: uma venda e uma nota, sem duplicar.
- [ ] 2.8 Entrar sem internet com usuário que já entrou: entra. Com outro: recusa.
- [ ] 2.9 Puxar o cabo durante um cancelamento e repetir. Esperado: continua de onde parou.

## 3. Balança
- [ ] 3.1 F8 › Equipamentos → Balança: porta, protocolo, velocidade; "Salvar e testar peso" bate com o visor.
- [ ] 3.2 Bipar produto por kg. Esperado: pesagem abre sozinha e mostra **qual balança** está em uso.
- [ ] 3.3 Mexer no prato: instável não confirma. Parado: confirma e calcula certo.
- [ ] 3.4 Prato vazio e peso negativo (tirar a tara): não confirma.
- [ ] 3.5 Soltar o cabo durante a pesagem e religar. Esperado: avisa, reconecta, não usa peso antigo.
- [ ] 3.6 Confirmação automática ligada: adiciona **uma** vez.
- [ ] 3.7 Modo ativo e passivo, conforme a balança.
- [ ] 3.8 Bipar outro produto durante a pesagem: avisa e não lança.
- [ ] 3.9 Protocolo genérico: conferir se número sem vírgula vem em kg ou g (herdado do Flutter).
- [ ] 3.10 Etiqueta impressa por balança: cadastrar o formato e conferir peso e preço.

- [ ] 3.10 Origem da balança "do StarChef": porta e protocolo travados com os do cadastro; mude o cadastro no StarChef e, depois de Ctrl+R, o PDV usa o novo. Personalizada: editável.
- [ ] 3.11 "Confirmar sozinho quando o peso ficar estável" ligado: o peso entra sozinho depois do tempo parado (também em Toledo).

## 3b. Balança Rápida (F8 › Mais › Balança Rápida)
- [ ] 3b.1 Balança do StarChef com produto por quilo no cadastro: a tela já abre com ele; o rodapé mostra o nome da balança e os tempos da loja.
- [ ] 3b.2 Mexer no prato: "Aguardando o peso parar". Parado pelo tempo da loja: bipa, mostra peso, preço do kg e total, e pede o cartão.
- [ ] 3b.3 Passar o cartão (leitor USB e serial) no prazo: "Lançado na comanda N", etiqueta com o número da comanda sai; o item aparece na comanda (F4) e no StarChef, no histórico da balança.
- [ ] 3b.4 Deixar o prato na balança depois de lançado: "Retire o prato"; passar outro cartão não lança nada. Tirar o prato: volta a "Coloque o prato".
- [ ] 3b.5 Não passar o cartão: no fim do prazo bipa grave, descarta e pesa de novo.
- [ ] 3b.6 Cartão que não existe: "Não lançado"; passar o certo leva a MESMA pesagem (um item só).
- [ ] 3b.7 Sem rede: com a comanda já sincronizada, lança e imprime; volta a rede e o item chega uma vez (F9).
- [ ] 3b.8 Mudar no StarChef o prazo do cartão e o tempo de peso parado; Sincronizar; a tela usa os novos.
- [ ] 3b.9 Sem impressora: o prato entra e aparece o aviso "a etiqueta não saiu".
- [ ] 3b.10 Balança que só transmite quando o peso muda, com o tempo de peso parado da loja em 5 s ou mais: o prato parado é pesado (a tela pede a leitura sozinha se a balança emudecer).
- [ ] 3b.11 Leitor de cartão USB (teclado), serial e o que cola na área de transferência: os três lançam.
- [ ] 3b.12 **Prato que sai antes do cartão:** pesar, e com "Passe o cartão da comanda" na tela tirar o prato: a pesagem é descartada (bipe grave, "O prato saiu da balança antes do cartão") e o cartão do próximo cliente não leva o prato do anterior. Trocar o prato por outro sem passar pelo zero: o prato novo é pesado de novo. O mesmo depois de uma recusa ("Não lançado: passe o cartão de novo"): tirar o prato descarta; sem tirar, o cartão pode ser lido de novo até o fim do prazo (pelo menos 15 s depois da recusa), e depois disso a pesagem é descartada.

## 4. Impressora e gaveta
- [ ] 4.1 Teste de impressão em cada conexão usada: USB/Windows, rede, serial.
- [ ] 4.2 Papel 80 e 58 mm: nada cortado na lateral; acentos legíveis (saem sem acento).
- [ ] 4.3 Corte e gaveta (só abre com dinheiro).
- [ ] 4.4 Sem papel: a venda conclui, avisa, e Ctrl+P reimprime.
- [ ] 4.5 QR Code do DANFE lido pelo celular.

- [ ] 4.10 Origem da impressora "do StarChef" ou Personalizada, como na balança.
- [ ] 4.11 Cupom de venda igual ao recibo do StarChef: cabeçalho com CNPJ e endereço, "Pedido nº", Serviço/Desconto/Entrega e as formas com o nome do cadastro.

## 5. Leitor de código
- [ ] 5.1 USB: bipar vários seguidos, rápido, inclusive o mesmo produto. Conta todas.
- [ ] 5.2 Bipar com o foco fora do campo: entra.
- [ ] 5.3 Bipar com desconto ou CPF aberto: barrado, e o que foi digitado fica.
- [ ] 5.4 F8 › Equipamentos → Leitor → **Testar leitura**: mostra o produto e não lança nada.
- [ ] 5.5 Leitor por área de transferência: ligar em F8 › Equipamentos e ler. Copiar um texto comum: ignorado. *(nunca testado com a área de transferência real)*
- [ ] 5.6 Leitor serial: conectar, ler, soltar o cabo, religar.
- [ ] 5.7 Dentro da tela de comandas (F4): lê cartão e produto.

## 6. Cozinha (F8 › Cozinha)
- [ ] 6.1 Venda imprime no setor certo, com observação.
- [ ] 6.2 Sem internet: imprime igual.
- [ ] 6.3 Dois terminais com "Fila do StarChef" ligada: cada cupom sai **uma** vez.
- [ ] 6.4 Impressora desligada e religada: o cupom sai depois, sem repetir.

## 7. Comandas, pedidos e entrega
- [ ] 7.1 Lançar no celular do garçom e cobrar no desktop.
- [ ] 7.2 Dois caixas com a mesma comanda: o segundo é recusado **antes** de receber.
- [ ] 7.3 Cobrar parte e depois o resto. Dividir por pessoa (Pagamento → Dividir por): soma fecha no centavo.
- [ ] 7.4 Trocar de mesa e transferir mesa.
- [ ] 7.4b **Sem internet:** abrir a comanda pelo número, lançar e mandar à cozinha (sai aqui). Religar: aparece no StarChef uma vez, e só então dá para cobrar.
- [ ] 7.5 Produto por kg na comanda usa a balança.
- [ ] 7.6 F2: acha pedido por número, cliente, mesa e comanda; "Só a receber".
- [ ] 7.7 Cliente no balcão (F5, diálogo): buscar, ↑ ↓ e Enter; cadastrar ali mesmo. O pedido sai com o cliente no StarChef.
- [ ] 7.7b F3 Mesas e F4 Comandas: cartões ocupados em laranja, livres em cinza; mesa com comanda abre a comanda; tema escuro legível.
- [ ] 7.7c Comanda aberta é tela de venda: cartões dos produtos (também no layout Mercado), setas + Espaço lançam; à direita os itens, **Enviar à cozinha** (Ctrl + E) e **Ir para pagamento** (leva os marcados para a venda e abre o pagamento). "Só incluir" leva sem pagar.
- [ ] 7.7d Na comanda o produto entra direto (só variação obrigatória pergunta). Observação: lápis na linha, só antes de ir para a cozinha; **sem internet** também, e o cupom impresso aqui já sai com ela. Enter com o campo vazio vai ao pagamento; Enter dobrado do leitor logo após lançar não vai.
- [ ] 7.7e Venda: **Enviar para os setores** imprime por setor, a venda vira **Rascunho · Nos setores** no F2 e o caixa fica livre; clicar no rascunho volta para a venda. Tudo também **sem internet** (nada vai ao StarChef até concluir a venda).
- [ ] 7.7f Impressoras e balanças: só as do restaurante vinculado ao login (conta com duas lojas: a outra não aparece).
- [ ] 7.7g Botão **Sincronizar** (Ctrl + R) ao lado da leitura: com internet traz produto, impressora, balança, comanda, mesa e cliente mudados no StarChef e esvazia a fila; **sem internet** avisa e o terminal segue vendendo com o guardado. O aviso diz o que não veio e por quê.
- [ ] 7.7h F8 › Equipamentos › **Impressoras do StarChef**: gerente/admin cadastra a impressora USB escolhendo na lista do Windows, testa neste PC e salva no StarChef; aparece com o setor na lista e o cupom do setor sai nela. Caixa comum só vê. Lista de produtos (F7) e cartões mostram o setor de cada produto.
- [ ] 7.7i **Pedido de mesa, sem comanda** (F3): clicar numa mesa livre abre a tela da mesa (cartões + barra lateral). Ajustar **Pessoas** (− / +) preenche as cadeiras na barra e no mapa ("2 pessoas · 4 lugares"); a mesa fica **Ocupada** no StarChef e nos outros terminais com o primeiro item ou as pessoas. Abrir e sair sem nada não ocupa.
- [ ] 7.7j Mesa: lançar, observação (lápis, só antes da cozinha), **Enviar à cozinha** imprime "MESA N" com as pessoas nas impressoras dos setores. Item já na cozinha: não muda quantidade (lance de novo); cancelar vai ao StarChef e sai o cupom de **CANCELAMENTO** no setor. Cancelar item na mesa **e na comanda** (enviado ou não) abre sempre o diálogo padrão **Cancelar item**: motivo obrigatório, **sem senha**.
- [ ] 7.7k Mesa **sem internet**: abrir, pessoas, lançar, cozinha (impresso aqui) e cobrar; ao voltar a conexão o StarChef recebe a mesa, os itens e a rodada uma vez só (F9 sem recusa), sem imprimir de novo.
- [ ] 7.7l Mesa › **Ir para pagamento** (ou Enter com o campo vazio): a conta vira a venda ("Mesa 5 · 2 pessoas" no resumo), com a taxa de serviço da loja como na comanda; com outra venda aberta, pede para terminar/guardar antes. **Voltar à mesa** devolve a conta (o caixa fica livre). Concluída: no StarChef o pedido fecha pago e a mesa fica **Livre**.
- [ ] 7.7m Mesa aberta em **outro terminal**: aparece ocupada com pessoas e total ("outro terminal"); abrir aqui traz os itens de lá como já na cozinha. Mesa com comanda abre a comanda. **Liberar mesa** só sem consumo (aberta por engano).
- [ ] 7.7n **F9 com mais de 100 itens:** abre em Pendentes (ou Todas, sem pendência); 50 por página com primeira/anterior/próxima/última; Enviadas e Todas; "Mais recentes/Mais antigas primeiro" ordena pela data.
- [ ] 7.7o **Venda presa em caixa fechado:** venda recusada (ou de outro operador) com o caixa dela já fechado aqui: com um caixa aberto, aparece **Enviar no caixa aberto** → Confirmar; ela chega ao StarChef no turno aberto, e a venda, o cupom e o fechamento do turno antigo aqui não mudam.
- [ ] 7.7p **Abertura recusada pelo StarChef** (estação inativa, por exemplo): as vendas dele aparecem Recusadas com o motivo da abertura, não "Na fila" para sempre. Resolvido lá, **Reenviar** a abertura leva as vendas juntas. Fechado o caixa e as vendas enviadas no caixa aberto, a abertura e o fechamento dele podem ser **Descartados**.
- [ ] 7.7q **Voucher:** venda paga com voucher chega ao StarChef (F9 sem recusa) quando: a forma tem tipo Voucher; tem outro tipo mas o nome diz Voucher/Vale/Ticket/Alelo...; foi criada ou recriada no StarChef depois do login (o envio baixa as formas de novo). Sem nenhuma no restaurante, a recusa diz o que cadastrar; cadastrada, **Reenviar** vai.
- [ ] 7.7r **Reenviar tudo (F9):** com recusadas e sem conexão, **Reenviar tudo** → Confirmar: a lista vai para Pendentes, mais antigas primeiro, e anda em ordem até zerar (mais de 200 sem parar no meio). As de outro operador ficam para quando ele entrar.
- [ ] 7.7r3 **Venda de outro operador num turno já fechado** (StarChef 3.2.20+): operador A abre o caixa com rede, tira a rede, vende, fecha o caixa e sai; B entra neste PDV com rede. A venda de A vai sozinha no turno de A (não no de B): no StarChef o turno de A tem a venda e o esperado/diferença refeitos; a F9 não diz mais "Será enviada quando o operador que a fez entrar". O fechamento de A continua esperando A. Com StarChef antigo: a venda fica Recusada pedindo para atualizar, com "Enviar no caixa aberto" (não muda de gaveta sozinha).
- [ ] 7.7r2 **Reenvio automático no horário:** na F9, ligar "Reenviar sozinho, todo dia…" (vem 18:00) e pôr o horário 2 min à frente; com recusadas e sem conexão, em até 1 min depois do horário elas voltam à fila sozinhas e aparece "Último: … · N operação(ões) de volta à fila". Não repete no mesmo dia. Fechar o PDV antes do horário e abrir depois: reenvia ao abrir. Na F8 › Nota fiscal › Com erro, ligar "Refazer sozinho…": as recusadas e bloqueadas são refeitas no mesmo horário (o horário é um só para os dois).
- [ ] 7.7s **Preço mudou no caminho** (StarChef 3.2.16+): vender sem internet, mudar o preço do produto no StarChef, voltar a conexão: a venda entra com o preço cobrado aqui (sem "O total mudou"); no StarChef o item guarda o preço do cadastro e a auditoria registra a diferença.
- [ ] 7.7t **Venda assinada pelo terminal** (StarChef 3.2.16+): logado como operador de caixa (não gerente), vender com desconto e com cupom; antes de a venda subir, no StarChef subir o valor mínimo do cupom acima da venda. Ao sincronizar, a venda entra paga com o valor cobrado aqui: o desconto aparece como "Venda assinada pelo terminal", o cupom recusado vira desconto do mesmo valor, e a auditoria do pedido registra `order_coupon_from_terminal` / `order_total_from_terminal`. Em Terminais do StarChef, a instalação tem a chave pública gravada; revogada, a venda volta às regras de sempre. Com o garçom lançando no mesmo pedido de mesa (inclusive o mesmo produto) depois de o caixa abrir a conta, a venda NÃO vira desconto: fica recusada com "O total mudou" até o caixa cobrar o que falta. O mesmo quando parte da comanda foi cobrada em outro caixa antes de a venda subir: recusada, sem virar troco.
- [ ] 7.7u **Cancelar item fora do prazo, pela fila** (StarChef 3.2.16+): com o prazo de cancelamento do restaurante curto (ex.: 3 min) e o caixa aberto, cancelar com motivo um item da mesa e um da comanda que já foram à cozinha há mais tempo: no F9 os dois ficam "Enviada" (sem senha) e no StarChef o item sai da conta. Trocar a observação de um item que este PDV já mandou à cozinha é recusado na hora.
- [ ] 7.7v **Configurações do restaurante (depois de Sincronizar):** (a) "Comandas por mesa" = 1: vincular uma segunda comanda à mesma mesa é recusado na hora, com a mesma mensagem do StarChef, também sem internet; (b) "Imprimir comprovante de cancelamento" ligado: cancelar uma venda concluída imprime o comprovante na impressora do cupom deste PDV (desligado: não imprime); (c) Fiscal › "Recusar emissão com perfil incompleto" ligado: produto com perfil sem NCM fica com a nota bloqueada e o motivo; desligado: a nota sai com o perfil padrão e o aviso.
- [ ] 7.7c F2 › pedido: "Recibo não fiscal" e "Nota fiscal (NFC-e)" saem na impressora; "Editar" abre o pedido na tela de venda só para ver, imprimir e cancelar; Esc volta à venda que estava em andamento.
- [ ] 7.8 Entrega com cliente novo e endereço.
- [ ] 7.9 **Taxa de 10%:** entra ao cobrar a comanda, dá para tirar no pagamento, e o total confere no StarChef. A de entrega continua pelo acréscimo.

## 8. Caixa e permissões
- [ ] 8.1 F6 (página do caixa): abrir, sangria (Alt + 2), suprimento (Alt + 1) e fechar (Alt + 3), cada um com comprovante na impressora. Com senha do restaurante na loja: sangria e suprimento pedem justificativa e a senha e chegam **aprovados** no StarChef; fechamento com diferença acima da margem da loja pede a autorização na hora (o diálogo só sai autorizando). Só o administrador vê o valor da gaveta; a diferença aparece para todos no aviso de divergência.
- [ ] 8.1a **Fundo de troco sem internet:** fechar o caixa contando R$ 100,00, tirar o cabo de rede e abrir com R$ 90,00: o PDV bloqueia na hora pedindo a autorização, mostrando "Diferença: −R$ 10,00 (falta)", e não deixa vender até autorizar. Abrir com R$ 100,00 não pede nada. Com rede, o fechamento feito em OUTRO terminal no mesmo caixa vale depois de entrar ou Sincronizar.
- [ ] 8.1b **Margem do restaurante:** com "tolerância de fechamento" de R$ 2,00 no StarChef (e Sincronizar), fechar com R$ 1,50 a menos não pede autorização; com R$ 8,50 a menos pede, mostra a diferença, e o bloqueio continua depois de fechar e abrir o PDV até autorizar.
- [ ] 8.1b Sem internet: sangria autorizada aqui; ao voltar, aparece aprovada no StarChef.
- [ ] 8.1c Reimprimir: última abertura, sangria, suprimento e fechamento; e abertura/fechamento de um turno antigo na lista. Sai "2a VIA".
- [ ] 8.1d Abertura com valor diferente do último fechamento: aviso na página do caixa e autorização com a senha do restaurante.
- [ ] 8.1e F5 Clientes: lista; clicar abre os detalhes; Editar salva no StarChef (nome, telefone, e-mail, CPF, observação, endereço principal). "Usar na venda" põe o cliente na venda.
- [ ] 8.1f **Loja sem senha do restaurante, caixa comum:** abrir com fundo diferente do último fechamento. A tela de bloqueio diz que só um gerente autoriza (sem campo nem botão Autorizar). Aprovar no StarChef: o PDV libera sozinho em seguida. Fechar com diferença: o botão é "Deixar para o gerente" e o caixa fecha aguardando a aprovação no StarChef. Na F6, as pendências mostram "Só um gerente autoriza" em vez do botão. Com um gerente entrando no mesmo PDV, o Autorizar volta.
- [ ] 8.2 Usuário sem permissão de sangria, suprimento, abrir ou fechar: recusado no app.
- [ ] 8.3 Gerente: desconto direto. Caixa comum: pede a **senha do restaurante** (cadastro da loja no StarChef); com ela, o pedido chega ao StarChef com o desconto. Sem senha cadastrada, o desconto é recusado.
- [ ] 8.3a Caixa fechado: o PDV fica bloqueado com "Abra o caixa para iniciar"; leitura e atalhos de venda não passam; Enter abre o caixa; F8 (equipamentos, nota) continua.
- [ ] 8.3a2 Mesmo produto lido duas vezes: uma linha com 2 unidades. Por peso e item de comanda continuam em linhas separadas.
- [ ] 8.3b Cancelar item (Delete): só o motivo, sem senha. Cancelar venda (Ctrl + N): motivo obrigatório; caixa comum digita a senha do restaurante se a loja tiver uma. Funciona sem internet.
- [ ] 8.3c Cancelar venda concluída (F2) e item de comanda já na cozinha: só com a senha do restaurante (não há mais usuário e senha). Senha errada não toca a SEFAZ. Loja sem senha cadastrada e sem "Cancelar item e pedido sem senha": a janela não pede senha, diz que o cancelamento é pelo StarChef (ou depois de o gerente cadastrar a senha ou ligar a opção) e o botão fica desligado.
- [ ] 8.3d Trocar a senha do restaurante no StarChef: depois de Ctrl + R (ou 5 min), a antiga não vale mais aqui.
- [ ] 8.4 Desativar um usuário no StarChef: depois de reconectar, ele não entra mais offline.
- [ ] 8.5 Conferir os perfis personalizados da loja: se algum caixa ficar **bloqueado indevidamente**, o código da permissão falta no perfil dele.
- [ ] 8.6 Trocar de loja: nada da anterior aparece.

## 9. Visor do cliente
- [ ] 9.1 F8 › Equipamentos → Visor: ligar com dois monitores. Aparece no **outro** monitor e não tira o foco do caixa.
- [ ] 9.2 Item, total, "a pagar" e troco corretos; "Seja bem-vindo" ao começar.
- [ ] 9.3 Desligar o segundo monitor e religar: some e volta.
- [ ] 9.4 Fechar o app: o visor fecha junto.

## 10. Instalação e atualização
- [ ] 10.1 Instalar em Windows limpo (10 e 11) e em Linux (Ubuntu 22.04+, pelo .deb), sem nada de desenvolvimento. Abre, e o Comunicador Fiscal que veio junto sobe sozinho (F8 › Nota fiscal: "Funcionando").
- [ ] 10.1b Com outro programa já na porta 8031: o comunicador do StarChef sobe na próxima porta livre e o PDV conecta.
- [ ] 10.2 Antivírus da loja não bloqueia (sem assinatura digital, pode acusar).
- [ ] 10.3 Desinstalar e reinstalar: vendas e configurações continuam.
- [ ] 10.4 Ligar a atualização (`05-atualizacao.md`) e ir de uma versão para outra: pede para terminar a venda; abre na nova com os dados.
- [ ] 10.4b Durante a instalação aparece a janela **Atualizando o StarChef Desktop para a versão X** com a etapa; dar dois cliques no atalho nesse meio-tempo só avisa "Atualização em andamento" e não atrapalha. Ao terminar, a janela some e o PDV abre sozinho, uma vez só.
- [ ] 10.5 **Volta de versão:** em máquina de teste, com uma 3ª versão que fecha ao abrir. Na 4ª abertura deve reinstalar a anterior, e não tentar a ruim de novo. Só volta se a anterior também veio por atualização automática e se a nova **não** mudou o banco.
- [ ] 10.6 Cópia diária aparece em `backups` e abre como em `03-instalacao.md`.
- [ ] 10.b1 **Bandeja:** com o PDV aberto e uma venda ainda não enviada, fechar a janela pelo "x". O ícone fica na bandeja (Windows: aviso "Continua na bandeja…" uma vez), a dica do ícone diz "1 envio pendente" e, com a internet de volta, passa a "Tudo enviado ao StarChef" sem abrir a janela. Clique no ícone (ou abrir pelo atalho): volta a mesma janela, sem segundo PDV.
- [ ] 10.b2 Reiniciar o computador: o PDV abre sozinho, escondido na bandeja, e continua enviando. Botão direito › Sair do StarChef com envio pendente pergunta antes de fechar.
- [ ] 10.b3 F8 › Atualização › desmarcar "Continuar na bandeja": fechar a janela fecha o app e ele não abre mais com o computador. Linux: o mesmo, pelo arquivo ~/.config/autostart/starchef-desktop.desktop (aparece e some com a opção).

- [ ] 10.c1 **Comunicador se atualiza sozinho:** com o PDV na versão X e o comunicador 1.3.3, publicar no app-fiscal-acbr um Release estável 1.3.4 (assinado). Em até 6 h (ou F8 › Nota fiscal › Verificar atualização), a F8 mostra "Comunicador atualizado para a 1.3.4", sem pedir A1, CSC, porta nem token, e a próxima venda sai com nota. Com uma nota indo à SEFAZ na hora, a troca espera (ou fica para a próxima busca).
- [ ] 10.c2 Release sem `SHA256SUMS.txt.sig`, com assinatura de outra chave ou pré-lançamento: nada é instalado e a F8 diz o motivo. Release 2.0.0: a F8 avisa que chega numa atualização do StarChef Desktop.

- [ ] 10.c4 **Envelope assinado e troca em duas etapas** (StarChef com `STARCHEF_A1_ENVELOPE_KEY` e comunicador 1.3.3): trocar o A1 no StarChef e entrar como gerente no caixa durante uma venda com nota indo à SEFAZ. A troca espera a nota (ou fica para a próxima conferência, em até 15 min); depois a F8 mostra o A1 novo e a auditoria diz "cifrado para este comunicador". Sem a variável no servidor, o A1 chega como antes. Encerrar o PDV à força no meio da troca: ao abrir, o A1 em uso continua o antigo e a troca recomeça sozinha.
- [ ] 10.c3 **A1 cifrado para o comunicador** (StarChef com o envelope e comunicador 1.3.3): gerente entra no caixa; F8 › Nota fiscal mostra o A1 conferido e a auditoria do PDV diz "cifrado para este comunicador". No StarChef, a auditoria da configuração fiscal registra a entrega com `cifrado: true`. Com o comunicador antigo (sem `/v1/config/identidade`), o A1 continua chegando, aberto, como antes.

- [ ] 10.d1 **Painel de revisões** (StarChef com `/pdv-terminals/report/`): entrar no caixa com internet. Em StarChef › Terminais do PDV, a linha do caixa mostra Regras "Em dia", a versão do PDV, a do comunicador e o último relatório. Mudar algo em Restaurantes (por exemplo o troco em cartão): a linha passa a "Desatualizado" com o motivo; Sincronizar no caixa (ou esperar até 15 min) volta a "Em dia". Com venda recusada na F9, o Motivo diz quantos envios esperam alguém.

- [ ] 10.e1 **Rede da loja, três PCs** (PDV 01 com a Balança Rápida, 02 e 03 caixas; os três entraram uma vez com internet, depois de atualizar o StarChef): F9 de cada um mostra "Rede da loja" com os outros dois "conectado". Tirar a internet (cabo do roteador para fora, rede local ligada). No 01, pesar 650 g na comanda 150: em segundos, a comanda 150 no 02 e no 03 mostra o prato "No PDV 01", e a lista mostra o total com ele.
- [ ] 10.e2 Com o prato só no 01 (sem internet), tentar cobrar a comanda 150 no 03: a tela diz "Há 1 item lançado em PDV 01 que este caixa ainda não tem…" e não deixa marcar nada para cobrar. Uma comanda sem item de outro caixa continua sendo cobrada sem internet, como antes.
- [ ] 10.e3 No 02, lançar uma bebida de R$ 8,00 na 150: aparece no 01 e no 03. Desligar o 01 (prato ainda sem ir ao StarChef) e ligar o 03 só depois: o 03 recebe o prato pelo 02. Voltar a internet e ligar o 01: o StarChef recebe o prato e a bebida, uma vez cada; o aviso some e a 150 é cobrada em qualquer caixa por R$ 59,94.
- [ ] 10.e4 Cancelar no 01 um item ainda sem internet: some no 02 e no 03. Um PC de fora da loja (ou terminal revogado no StarChef) na mesma rede não aparece na F9 e não recebe nada.
- [ ] 10.e5 Firewall: instalado "para todos os usuários", nenhuma pergunta do Windows e a regra "StarChef Desktop - rede da loja" existe em Firewall › Regras de entrada. Instalado "só para mim", o Windows pergunta na primeira vez (permitir em redes privadas).

- [ ] 10.f1 **Diagnóstico da F8:** F8 › Nota fiscal mostra série e próximo número, quantas notas estão sem resolver e a mais antiga (venda, número, situação e desde quando), e a hora do último "comunicador ok" e da última consulta à SEFAZ. "Revalidar configuração" lista o que conferiu: cadastro fiscal baixado (ou "vale o guardado" sem internet), comunicador, A1 e SEFAZ.

- [ ] 10.f2 **XML guardado no comunicador** (comunicador 1.3.3): vender e, no instante em que a nota sai (antes do DANFE), encerrar o PDV à força pelo Gerenciador de Tarefas e tirar a internet. Abrir de novo: a nota aparece autorizada, com o XML (exportar o mês traz o arquivo), sem precisar da SEFAZ. Em `%APPDATA%\StarChef Desktop\comunicador\recibos` o arquivo some depois que a nota fica gravada.

- [ ] 10.g1 **Exemplo de aceite do doc 10 (três PCs, sem internet):** a Balança Rápida do PDV 01 registra 650 g a R$ 79,90/kg na comanda 150; o PDV 02 lança uma bebida de R$ 8,00. Desligar o PDV 01. No PDV 03, abrir a 150: aparece "Reservar para cobrar"; reservar, os dois itens ficam marcáveis; cobrar R$ 59,94. No PDV 02, a 150 mostra "Comanda em cobrança no PDV 03" e não cobra. Voltar a internet e ligar o PDV 01: o StarChef recebe o prato (com o operador do PDV 01 como autor), a bebida e UMA venda; o PDV 01 não repete nada.
- [ ] 10.g2 Abrir a mesma comanda nos PDVs 02 e 03 e tocar em Reservar ao mesmo tempo: só um consegue; o outro diz em qual caixa está. Com dois PCs desligados, Reservar diz "sem a maioria dos caixas da loja (2 de 3)".
- [ ] 10.g3 Durante a cobrança no 03, lançar uma sobremesa na 150 no 02: ela não entra nesta cobrança; depois do pagamento, aparece na 150 com "Conferir: chegou durante a cobrança".
- [ ] 10.g4 Reservar no 03 e desligar o 03 no meio do TEF: no 02, a 150 continua "em cobrança no PDV 03" (não libera sozinha). Gerente: "Liberar (o outro caixa não responde)" — só depois de conferir que o 03 não cobrou. "Liberar comanda" no próprio 03 devolve a comanda aos outros.

- [ ] 10.g5 **Venda com internet também avisa o grupo:** com os três PCs ligados e com internet, cobrar a 150 no PDV 02. Tirar a internet e, no PDV 03, abrir a 150 e reservar: nada da conta anterior volta (a reserva diz 0 itens). Uma venda recusada no 02 (ex.: troco em cartão numa loja que não deixa) não deixa a 150 "em cobrança".
- [ ] 10.g6 **Fechada pelo app do garçom:** lançar na 150 pelo PDV 01, deixar subir ao StarChef, fechar a 150 pelo app do garçom (ou pela web). Com internet, abrir a lista de comandas em qualquer PDV. Tirar a internet: no 03, reservar a 150 não traz o item fechado.
- [ ] 10.g7 **"Liberar comanda" logo depois de cobrar:** sem internet, cobrar a 150 no 03 e, em seguida, tocar em Liberar comanda: o PDV diz que ela já foi cobrada; no 02, a 150 aparece livre e sem os itens pagos.
- [ ] 10.g8 **PDV reinstalado:** reinstalar o PDV 03 (ou apagar a pasta de dados). Entrar como operador de caixa: a F9 diz que um gerente precisa entrar nele. Entrar como gerente com internet: em até 1 min a rede volta a reconhecer o 03. Em StarChef › Terminais, a troca da chave fica na auditoria.
- [ ] 10.g9 **Queda de energia:** com os três conectados, tirar da tomada o PDV 01: em até 1 min, a F9 dos outros mostra "PDV 01: sem contato desde …" e a reserva de comanda continua (2 de 3).

- [ ] 10.g10 **Cancelar e cobrar de novo:** cobrar a 150 sem internet no 03 (fechamento da loja), voltar a internet, cancelar a venda no 03 (F3 › Cancelar). A 150 volta a mostrar os itens em todos os caixas e dá para cobrar de novo.

- [ ] 10.h1 **Terminal revogado:** em StarChef › Terminais do PDV, desativar o PDV 03. Com internet, em até 15 min o 03 mostra na F8 "Este terminal foi revogado": a emissão fica desligada, o certificado sai do comunicador (F8 não mostra mais o A1) e nenhuma venda nova ganha nota; as notas antigas e a fila continuam. Reativar o terminal e ligar a emissão: volta a emitir (o A1 vem de novo quando um gerente entrar).

## 11. Tela e uso
- [ ] 11.1 Arrastar pela barra, minimizar, maximizar, encaixar nos lados, F11.
- [ ] 11.2 1024×600, 1366×768 e 1920×1080; escala do Windows em 125% e 150%; com "SEFAZ" e "Contingência" aparecendo juntos.
- [ ] 11.3 Toque: menu lateral e botões.
- [ ] 11.4 Uma venda completa só com teclado e leitor.
- [ ] 11.4b Entrar e sair 20 vezes e navegar por todas as telas: anotar se alguma vez a tela **congela** ou fica branca (há uma falha intermitente não explicada nos testes automáticos).
- [ ] 11.5 Um turno inteiro no computador mais lento da loja.
- [ ] 11.6 Tema claro e escuro.

## 12. Operação com 3 PDVs (automático, pela tela)
Dois testes dirigem três PDVs de verdade pela tela (cliques e teclas), na mesma máquina e na mesma rede da loja, contra um StarChef de teste no Docker. Cada PDV fala com o StarChef por um repassador próprio: desligá-lo é a internet daquele PDV cair, sem cortar a rede da loja.

**Backend.** Precisa de um StarChef com a rede da loja e a venda assinada (3.2.21+). Enquanto essa versão não está publicada, use a pasta `backend/` de um checkout local que a tenha:
```
STARCHEF_BACKEND=../../starchef/backend docker compose -f dev/backend-3pdv.compose.yml up -d --build
docker compose -f dev/backend-3pdv.compose.yml exec backend python manage.py seed_demo --migrate
docker compose -f dev/backend-3pdv.compose.yml exec -T backend python manage.py shell -c "$(cat dev/backend-teste-dados.py)"
```
Os testes preparam o resto a cada rodada: comandas novas, cupons, caixas abertos de antes liberados e terminais de rodadas anteriores desativados (senão contariam na maioria da loja). Não é preciso apagar o banco entre uma rodada e outra.

- [ ] 12.1 `npm run test:e2e:3pdv`: Balança Rápida (garçom João) pesando pratos nas comandas e dois caixas (Maria e admin) lançando bebidas e cobrando com cupons e várias formas de pagamento. Fases: tudo online; StarChef fora do ar; cada PDV sem internet por vez; erros de propósito (cartão e produto que não existem, pagar menos, Enter a mais, fechar o caixa com venda aberta); queda de energia no meio do pagamento; abertura e fechamento de caixa (com divergência deixada para o gerente). O dia a dia: suprimento sem internet e sangria (antes, uma maior que a gaveta, recusada); item lançado errado e cancelado na comanda; cliente que não paga a taxa; conta dividida em duas cobranças; venda de balcão com leitor (3*código), desconto no item e CPF (antes um inválido); venda guardada e retomada; mesa pelo F3; venda concluída cancelada pelo F2 (a loja sem senha não deixa e a tela diz por quê; com "cancelar sem senha" ligado no StarChef, cancela). No fim confere no StarChef: cada comanda sem item em aberto, cada venda (comanda, balcão e mesa) com o valor, os itens, os pagamentos e o CPF, a venda cancelada cancelada lá, o total igual ao plano feito no início e a diferença de cada caixa igual à do PDV (vendas em dinheiro, suprimento e sangria). Cerca de 8 min.
- [ ] 12.2 `npm run test:e2e:sync`: resposta perdida (o StarChef grava e a resposta não volta), internet piscando, PDV reiniciado sem internet com a fila cheia, item cancelado sem internet e cobrado por outro caixa, garçom lançando pelo StarChef com o caixa sem internet, preço mudado no StarChef, cupom de uso único em dois caixas com o servidor fora do ar e fechamento de caixa sem internet. No fim: nada duplicado, nada perdido, total igual ao cobrado. Cerca de 6 min.

O que der errado no sistema sem parar o teste aparece como "achado" no fim. Com `MANTER=1` os PDVs ficam abertos depois do teste. Os perfis ficam em `%TEMP%\starchef-3pdv` (capturas `pdvN-falha.png` quando falha).

**Testes antigos contra este backend.** `real.e2e`, `envio-real`, `comanda-real` e `tela-morre` foram escritos para o servidor de teste em 18080, e `nota-real` para o 18081. Também passam neste (18090): os dados de teste já trazem o token do CSC fictício e o perfil fiscal padrão vinculado à loja (StarChef 3.2+ só entrega o perfil às lojas vinculadas). Repasse a porta 18080 para 18090 (qualquer repassador TCP local) e rode:
```
STARCHEF_TEST_CONTAINER=starchef-teste-3pdv-backend-1 node tests/e2e/real.e2e.mjs
STARCHEF_TEST_CONTAINER=starchef-teste-3pdv-backend-1 STARCHEF_API=http://127.0.0.1:18090/api/v1 node --no-warnings tests/e2e/nota-real.e2e.mjs
```
Cada um abre o caixa pela tela e, se o troco não confere com o último fechamento, o gerente aprova pelo StarChef; no fim libera o que abriu.

---

## Não testar ainda (não existe nesta versão)
TEF/PIX integrado, consumo interno. Ver `08-pendencias.md`.
