# Arquitetura — StarChef Desktop

Decisões tomadas na Fase 1 (base: STARRP Desktop; ver `00-diagnostico.md`). Estrutura detalhada e filas de envio: `09-estrutura-e-filas.md`.

## Processos
- **main** (`src/main`): janela, segurança, IPC. Dono de banco, fiscal, serial, clipboard, impressão, TEF, atualização e sync.
- **preload** (`src/preload`): expõe só `window.starchef` (contrato em `src/shared/ipc.ts`).
- **renderer** (`src/renderer/src`): React. Sem Node, sem acesso a disco/serial/fiscal/segredos.
- **shared** (`src/shared`): TypeScript puro, sem Electron/React → testável com `node --test`.

## Segurança (já ativa)
`contextIsolation`, `sandbox`, `nodeIntegration:false`, DevTools só em dev, permissões do navegador negadas, navegação e `webview` bloqueados, instância única, CSP no `index.html`, IPC só aceita o frame principal da nossa janela e valida o patch (`config.ts: sanitize`). Travas do executável (Electron Fuses) em `electron-builder.yml`.

## Dinheiro e quantidade
Centavos inteiros e milésimos inteiros (`shared/money.ts`); arredondamento half-up; nenhuma operação monetária em ponto flutuante. Regras de venda em `shared/sale.ts` (imutável, sem UI).

## Estrutura (real)
```
src/main/        index.ts ipc.ts config.ts
  database/      migrations, schema Drizzle, abertura
  services/      caixa, venda, cancelamento, comandas, cozinha, pedidos, relatórios, outbox/auditoria
  backend/       cliente da API, sessão, catálogo
  security/      cofre (DPAPI)
  fiscal/        kit, INI, documentos/numeração, comunicador, fila
  hardware/      scales/, printers/, clipboard/, leitor serial, visor do cliente
  sync/          fila comercial    tef/  contrato e transações    update/  atualização e volta de versão
src/preload/     ponte tipada
src/shared/      ipc, money, sale, scale, barcode (puros)
src/renderer/src ui/ lib/ pdv/
tests/           unitários, integração e e2e/
```

## Dependências nativas (N-API, sem rebuild)
better-sqlite3, serialport e koffi (só `GetClipboardSequenceNumber`, para distinguir duas cópias iguais).

## Decisões em aberto (precisam do usuário)
1. Barra de título: resolvido com `titleBarStyle: hidden` e os botões nativos por cima (mantém encaixe, toque e acessibilidade).
2. Backend: `POST /invoices/register/` publicado (v3.2.0 e v3.2.1).
