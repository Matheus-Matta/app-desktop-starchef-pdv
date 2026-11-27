# Diagnóstico inicial — StarChef Desktop (Electron)

Fonte: leitura dos três repositórios (clone raso, 24/11/2026) e do `planejamento.md`.
> **Correção (24/11/2026).** A primeira versão foi feita sobre a `main` do StarChef, parada em 17/08/2026. A base atual é
> a **`release/v3.0.0`** (tag `v3.1.25`, 23/11/2026). As seções 1, 6–8 e 11–13 foram refeitas sobre ela. As seções 5, 9 e 16 ainda
> descrevem a `main` e precisam ser relidas antes de usar (o desktop Flutter da v3 está em `pdv_desktop/`, não em `flutter/`).

Legenda: **[confirmado]** visto no código/doc; **[adaptar]**; **[implementar]**; **[não confirmado]**.

## 1. Arquitetura atual do StarChef
- **[confirmado]** Backend Django 5 + DRF + SimpleJWT + Channels + Celery, API em `/api/v1/`; frontend Vue; desktop Flutter (`flutter/`).
- **[confirmado]** Multi-tenant `Account → Restaurant → Branch`; dados operacionais carregam restaurante e filial (`TenantModel`).
- **[confirmado]** Auth: `POST /auth/login/`, `/auth/refresh/` (cookie), `/auth/me/`, `/auth/logout/`.
- **[confirmado]** Rotas (router DRF): `menu/products|categories|variations|addons`, `orders` (+ `open-table`, `open-command`, `items`, `pay`, `close`, `cancel`, `print`), `payments/methods`, `cash-register` (`open`, `current`, `close`, `withdrawal`, `supply`), `cash-stations`, `tables`, `commands`, `customers`, `fiscal/config`, `fiscal/profiles`, `invoices` (`emit`, `print`, `cancel`), `printers`, `print-jobs`, `scales`, `scales/readings`.
- **[confirmado]** Idempotência: `IdempotencyMiddleware` genérico por `Idempotency-Key` (docs/PDV_OFFLINE_SCALE_ARCHITECTURE.md §Limitações 5).

- **[confirmado, v3]** A loja pode ter um **backend local** que sincroniza com a nuvem por WSS (`apps/synchronization`); o PDV v3 fala com esse backend. O plano deste projeto (SQLite no próprio desktop) é outra arquitetura: as duas precisam conviver.
- **[confirmado, v3]** `PdvTerminal` nasce sozinho na primeira operação, pelo cabeçalho `X-Terminal-Id` (UUID da instalação).

## 2. Arquitetura do STARRP Desktop (`STARRP/desktop`)
- **[confirmado]** electron-vite (`main`/`preload`/`renderer`) + React 19 + Tailwind 4 + TanStack Query; `shared/ipc.ts` define o contrato tipado da ponte `window.starrp`.
- **[confirmado]** Segurança: `contextIsolation`, `sandbox`, sem Node no renderer, DevTools só em dev, permissões do navegador negadas, navegação bloqueada, instância única, Electron Fuses (`electron-builder.yml`).
- **[confirmado]** Testes: scripts Node (`test-rules`, `test-security`) encadeados no `npm run build`.
- **[confirmado]** O STARRP **não usa SQLite** (arquivos JSON/cifrados em `main/files.ts`, `local.ts`, `sync.ts`). SQLite/Drizzle é novo neste projeto.
- **[confirmado]** O STARRP **não tem barra de título customizada**: janela em tela cheia, `autoHideMenuBar`, StatusBar fina de 44 px. O plano pede barra de título custom → decisão pendente (ver §21).
- **[confirmado]** `shared/fiscal/{engine,transport,types,document}.ts` (667 linhas): núcleo fiscal já pronto que fala com o comunicador ACBr local.

## 3. Componentes visuais reaproveitáveis
Tokens CSS claro/escuro (`styles.css`: ardósia/zinco, brand azul `#2563eb`, Plus Jakarta Sans + JetBrains Mono), `@theme inline` do Tailwind, `ui/index.tsx` (Button, IconButton, Kbd, Dialog com `data-dialog`, Field, Input, Select, Segmented, MoneyInput, Tag, Toaster, Toggle), `StatusBar`, `Rail`, PrimeIcons. **[adaptar]** copiados e ajustados; com o ícone do StarChef Flutter.

## 4. Componentes arquiteturais reaproveitáveis
Estrutura electron-vite, ponte IPC tipada, `api.ts` (token só no main), `files.ts` (cofre `safeStorage`), lock de instância única, fuses, `rules.ts` + `pdv-rules.cases.json` (regras de cálculo compartilhadas com backend), `shared/fiscal/*`.

## 5. Funcionalidades do Flutter a migrar
PDV principal; Balança Rápida (`features/scale`, `HandsFreeMachine`); agente de impressão (`LocalDeviceAgent`: Windows/TCP 9100/serial, ESC/POS Code 128); `OfflineStore` (cache + outbox); leitor serial de comanda; caixa principal/cliente em rede local.

## 6–8. Balança: protocolos e formatos — **[confirmado, v3]**
Porta **8N1 em todas as famílias**, sem controle de fluxo, **DTR e RTS ligados**; pedido de peso **ENQ (0x05)** em todas, inclusive Urano (a `main` usava 2 stop bits e EOT, e a v3 documenta que isso deixava a Urano muda).
`generic`: último número da linha; sem separador e > 100 é grama. `toledo` (= `toledo_prt2`, `toledo_prix`): STX…ETX, 3 casas implícitas, `I`/`?`/`M` instável. `filizola`: gramas + CR, `S`/`U`/`M`. `urano`: `002845` (3 casas implícitas), `+00.500kg`, `+500g` ou `PESO: 284 g` entre ESC; valor acima de 1000 kg é grama.
Tolerância 2 g, silêncio 4 s, reconexão até 15 s. **[não confirmado]** firmware real: exige homologação física.
O módulo **Balança Rápida não entra nesta versão** (decisão do usuário); fica só o diálogo de produto por peso.

## 9. Leitores
**[confirmado]** leitor serial USB-CDC (CR/LF, buffer 160, vínculo VID/PID/serial). **[não confirmado]** o Flutter não monitora clipboard nem captura HID global → **[implementar]**.

## 10. Comunicador fiscal (app-fiscal-acbr)
**[confirmado]** API HTTP (`/v1/nfe/emitir|transmitir|consultar|cancelar`, `/v1/status-servico`, `/v1/config/*`, `/health`), modo `local` em `127.0.0.1:8030` com Bearer token; A1/CSC guardados no comunicador; contingência `tp_emis:"9"` só assina; **XML não é guardado pelo comunicador** (o desktop precisa persistir); `500 incerto` ⇒ consultar antes de reenviar. Servidor Python (FastAPI) + ACBrLib Windows/Linux + Schemas em `server/windows/lib`; `desktop/` é um Electron JS que o empacota. **[confirmado]** não expõe rota de inutilização na API listada → **[não confirmado]** verificar `API.md` completo. **[mudou em 26/11/2026]** não é empacotado: o operador instala e deixa aberto.

## 11. Produto e dados fiscais — **[confirmado, v3]**
- Código de barras: **`Product.ean`** (texto, único na conta). `gtin` é só compatibilidade. Busca do PDV: `ean` exato, depois `internal_code` exato.
- Preço cobrado: `current_price` (calculado; muda com tabela de desconto sem alterar `updated_at`).
- `FiscalConfig`: uma `series`/`next_number` (loja) e uma `cloud_series`/`cloud_next_number` (nuvem). **Não há série por terminal.**
- Certificado A1 e CSC saem só por `POST /sync/credentials/`, exclusivo de **nó de sincronização** (backend da loja), não de terminal nem de usuário.

## 12–13. Endpoints usados e o que falta
**Em uso:** `/auth/login|refresh|logout/`, `/restaurants/`, `/menu/products/`.
**Disponíveis:** `/payments/methods/`, `/orders/`, `/cash-register/`, `/cash-stations/`, `/cash-movements/`, `/pdv-terminals/`, `/pdv/config/`, `/fiscal/config/for-restaurant/`.
**Decisão do usuário (24/11/2026):** o desktop emite; certificado e senha são digitados no terminal, e o resto vem do backend sempre que possível. A série é escolhida no terminal e recusada se for a da loja ou a da nuvem.
**Ainda falta no backend:** uma rota para receber a NFC-e já autorizada. Até lá as notas ficam no SQLite e na fila local.
**Formato de erro real:** `{"success":false,"status_code":401,"error":{"code":"…","message":{"detail":"…","code":"…"}}}`; usuário desativado responde igual a senha errada.

## 14. Arquitetura offline-first proposta
SQLite (WAL, `synchronous=FULL` nas tabelas fiscais/financeiras) no processo principal; renderer só vê IPC. Todo comando de domínio executa em transação única: escrita da entidade + linha em `sync_outbox` (+ `fiscal_queue` quando houver NFC-e). Dinheiro em **centavos inteiros** e quantidade/peso em **miligramas/milésimos inteiros** (sem float).

## 15. Persistência
better-sqlite3 + Drizzle (migrations versionadas). Segredos (certificado, senha, CSC, refresh token) via `safeStorage` em arquivo cifrado, nunca no SQLite. Um banco por loja (`%APPDATA%/StarChef/<storeId>/db.sqlite`). Backup antes de migration crítica.

## 16. Sincronização
Transactional Outbox (UUID, tipo, versão, loja, terminal, operador, entidade, payload, status, tentativas, próxima tentativa, erro), backoff exponencial com jitter (reaproveita a política do Flutter: 408/425/429/5xx recuperáveis; 2 s → 2 min), ordenação por dependência de entidade, pull incremental por cursor. Fila comercial e fila fiscal **independentes**.

## 17. Integração fiscal
Emissão sempre local via comunicador. **Mudou em 26/11/2026:** o comunicador é um programa à parte, aberto no PC (como no STARRP), em loopback com o token da tela Acesso dele; não é mais processo filho. Reaproveitar `shared/fiscal/engine.ts` do STARRP, trocando o `kit` pelo bootstrap do StarChef. Estados fiscais e comerciais separados. `incerto` ⇒ consultar. Contingência só para falha de transmissão (503 `sem_comunicacao`), nunca para rejeição.

## 18. Hardware
`HardwareManager` no main com `SerialConnectionManager` (lock por porta), `ScaleService` + adaptadores de protocolo (port. de `scale_protocol.dart`), `BarcodeCaptureService` (teclado, clipboard, serial), `PrinterService` (Windows/TCP/serial, ESC/POS). Renderer só recebe eventos tipados.

## 19. Estrutura de pastas
Ver `docs/01-arquitetura.md`. Segue STARRP (`src/main|preload|renderer|shared`), com módulos de domínio sob `src/main` e `src/shared`.

## 20. Dependências
Base (como STARRP): electron, electron-vite, vite, react, tailwindcss, @tailwindcss/vite, typescript, electron-builder, primeicons. **Fase 3+:** better-sqlite3, drizzle-orm/drizzle-kit, zustand. **Fase 4:** serialport. **Fase 9:** electron-updater. Não adicionar TanStack Query por ora (offline-first via IPC, não HTTP).

## 21. Riscos técnicos
- Módulos nativos (better-sqlite3, serialport) exigem `electron-rebuild`/prebuilds para o Electron usado.
- Versões do STARRP (Electron 45, TS 7, Vite 8) são recentes: validar instalação.
- Captura global de código de barras por teclado exige heurística de tempo entre teclas; clipboard sem evento nativo ⇒ polling.
- Barra de título custom em fullscreen/touch: decidir com o usuário (STARRP não tem).
- Distribuição do ACBrLib (licenças, DLL x86/x64) e do Python do comunicador.

## 22. Riscos fiscais
Numeração/série sem colisão entre terminais; resultado desconhecido; prazo de transmissão de contingência da UF; certificado A1 vencido; reforma tributária (campos novos); homologação obrigatória antes de produção; XML precisa ser persistido localmente (comunicador não guarda).

## 23. Plano de implementação
Seguir as fases 1–9 do `planejamento.md`. Estado e checklist em `docs/02-progresso.md`.

## Não confirmado nos repositórios (precisa de decisão ou leitura adicional)
Protocolo exato de impressão ESC/POS por modelo; baud/paridade reais por balança; rota de inutilização do comunicador; política de expiração de login offline (a definir); formato de etiqueta de balança (nenhum parser no Flutter — **[implementar]**, configurável); regras de TEF.
