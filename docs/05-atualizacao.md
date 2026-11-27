# Atualização automática

Vem **desligada**. Para ligar:
1. `node scripts/assinar-versao.mjs chave <pasta fora do projeto>`: cria o par. Guarde a chave privada com cópia; perdê-la obriga a reinstalar os terminais à mão.
2. Em `src/main/update/index.ts`, preencha `FEED` (https do `latest.json`) e `PUBLIC_KEY`.
3. A cada versão: suba `version` no `package.json`, `npm run dist`, `node scripts/assinar-versao.mjs <privada.pem> dist/<instalador>.exe https://…/<instalador>.exe` e publique o exe e o `dist/latest.json`.

O terminal consulta ao abrir e a cada 6 h, baixa e confere assinatura, tamanho e SHA-256. Só instala quando o operador clica e não há venda, nota, TEF ou impressão em andamento. Nunca instala versão menor; banco mais novo que o app é recusado.

**Se a versão nova não abrir** três vezes, a anterior é reinstalada sozinha e a ruim não é tentada de novo. Só quando o instalador anterior está guardado (veio por atualização automática) e a nova não chegou a mudar o banco; fora disso, reinstale à mão a versão corrigida. Falha tão cedo que o programa nem inicia não é percebida.
