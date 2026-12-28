# Instalação e primeiro uso

1. Baixe da release da versão no GitHub (gerada pelo workflow **Build** a cada tag `v*`):
   - **Windows:** `StarChef-Desktop-Setup-x.y.z.exe` (instalador) ou `StarChef-Desktop-x.y.z-win-x64-portatil.zip` (descompacte e abra `StarChef Desktop.exe`). Sem assinatura digital, o Windows avisa "editor desconhecido": confira a origem do arquivo.
   - **Linux:** `StarChef-Desktop-x.y.z-linux-amd64.deb` (`sudo apt install ./arquivo.deb`) ou `StarChef-Desktop-x.y.z-linux-x64-portatil.zip` (descompacte e abra `starchef-desktop`). No Linux não há a fila de impressão do Windows: use impressora de rede ou serial.
2. Na tela de entrada, confira o servidor em **Configurar servidor**. O primeiro acesso precisa de internet; depois vale offline por 7 dias.
3. O operador precisa estar vinculado a um caixa no StarChef. Abra o caixa com **F6**.
4. **F8 › Equipamentos**: balança, impressora, gaveta e leitor (ver `04-equipamentos.md`).
5. **F8 › Nota fiscal**: o Comunicador Fiscal vem no instalador e o PDV o abre sozinho (porta 8031 ou a próxima livre, só neste PC). Na primeira vez que um **gerente** entra neste caixa, o PDV baixa o certificado A1 cadastrado no StarChef e o grava no comunicador; o CSC e o resto também vêm do StarChef. Sem gerente, F8 mostra "Falta um gerente entrar neste caixa". Precisa do StarChef 3.2.21 ou mais novo; num mais antigo, escolha o A1 e a senha à mão. Quem usa um comunicador instalado à parte escolhe **Outro, instalado à parte** e informa endereço e token. Sem comunicador, a nota é pedida à nuvem do StarChef.
6. **F8 › Cozinha**: cozinha, se este terminal imprimir pedidos.

Os dados ficam em `%APPDATA%` e não são apagados ao desinstalar. Antes de cada mudança de banco e uma vez por dia é feita uma cópia em `backups`, na pasta da loja.

Ficam as cópias dos últimos 7 dias: a mais nova como `diario-AAAA-MM-DD.sqlite` e as anteriores compactadas (`diario-AAAA-MM-DD.sqlite.gz`, de 4 a 6 vezes menores).

**Recuperar uma cópia:** feche o app; na pasta da loja, guarde à parte `starchef.sqlite`, `-wal` e `-shm`; copie o `diario-AAAA-MM-DD.sqlite` como `starchef.sqlite` e abra. Para uma cópia mais antiga, descompacte antes o `.sqlite.gz` (7-Zip no Windows; `gunzip` no Linux) e use o `.sqlite` que sair dele. Vendas e **números de nota** posteriores à cópia somem daqui: antes de vender, confira em F8 › Nota fiscal se o próximo número é maior que o último emitido.

## Requer no servidor
- StarChef v3.2.1 ou mais novo para guardar e cancelar as notas do desktop. Em versão mais antiga a nota espera e o cancelamento é recusado.
