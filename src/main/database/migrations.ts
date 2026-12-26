/**
 * Migrations versionadas (SQL embutido no bundle: não dependem de arquivos em disco).
 * Regra: NUNCA editar uma migration já publicada; criar a próxima versão.
 * Dinheiro em centavos (INTEGER), quantidade/peso em milésimos (INTEGER). Sem REAL.
 */
export type Migration = { version: number; name: string; sql: string };

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "base-operacional",
    sql: `
CREATE TABLE settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE cash_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  opening_cents INTEGER NOT NULL CHECK (opening_cents >= 0),
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  counted_cents INTEGER CHECK (counted_cents IS NULL OR counted_cents >= 0),
  expected_cents INTEGER,
  difference_cents INTEGER,
  operator_id TEXT,
  terminal_id TEXT NOT NULL
) STRICT;
-- no máximo UM caixa aberto por terminal
CREATE UNIQUE INDEX ux_cash_one_open ON cash_sessions(terminal_id) WHERE status = 'open';

CREATE TABLE cash_movements (
  id TEXT PRIMARY KEY NOT NULL,
  cash_session_id TEXT NOT NULL REFERENCES cash_sessions(id),
  kind TEXT NOT NULL CHECK (kind IN ('withdrawal','supply')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  operator_id TEXT
) STRICT;
CREATE INDEX ix_cash_movements_session ON cash_movements(cash_session_id);

CREATE TABLE sales (
  id TEXT PRIMARY KEY NOT NULL,
  number INTEGER NOT NULL,
  terminal_id TEXT NOT NULL,
  cash_session_id TEXT NOT NULL REFERENCES cash_sessions(id),
  status TEXT NOT NULL CHECK (status IN ('completed','cancelled')),
  document TEXT,
  subtotal_cents INTEGER NOT NULL,
  discount_cents INTEGER NOT NULL,
  surcharge_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  paid_cents INTEGER NOT NULL,
  change_cents INTEGER NOT NULL,
  operator_id TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  UNIQUE (terminal_id, number)
) STRICT;
CREATE INDEX ix_sales_session ON sales(cash_session_id);
CREATE INDEX ix_sales_completed_at ON sales(completed_at);

CREATE TABLE sale_items (
  id TEXT PRIMARY KEY NOT NULL,
  sale_id TEXT NOT NULL REFERENCES sales(id),
  seq INTEGER NOT NULL,
  code TEXT NOT NULL,
  description TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('UN','KG')),
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
  unit_cents INTEGER NOT NULL CHECK (unit_cents >= 0),
  discount_cents INTEGER NOT NULL CHECK (discount_cents >= 0),
  surcharge_cents INTEGER NOT NULL CHECK (surcharge_cents >= 0),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  cancelled INTEGER NOT NULL CHECK (cancelled IN (0,1)),
  UNIQUE (sale_id, seq)
) STRICT;
CREATE INDEX ix_sale_items_sale ON sale_items(sale_id);

CREATE TABLE payments (
  id TEXT PRIMARY KEY NOT NULL,
  sale_id TEXT NOT NULL REFERENCES sales(id),
  method TEXT NOT NULL CHECK (method IN ('cash','pix','credit','debit')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0)
) STRICT;
CREATE INDEX ix_payments_sale ON payments(sale_id);

-- rascunhos: venda em andamento ('current') e suspensas ('suspended'); sobrevivem a queda/reinício
CREATE TABLE sale_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('current','suspended')),
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_one_current_draft ON sale_drafts(kind) WHERE kind = 'current';

-- Transactional Outbox (gravada na MESMA transação da operação comercial)
CREATE TABLE sync_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  seq INTEGER NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  store_id TEXT,
  terminal_id TEXT NOT NULL,
  operator_id TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','blocked')) DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  next_attempt_at TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_outbox_pending ON sync_outbox(status, next_attempt_at);

CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  operator_id TEXT,
  detail TEXT NOT NULL DEFAULT ''
) STRICT;
`,
  },
  {
    version: 2,
    name: "catalogo",
    sql: `
CREATE TABLE products (
  id TEXT PRIMARY KEY NOT NULL,
  code TEXT NOT NULL,
  ean TEXT NOT NULL,
  name TEXT NOT NULL,
  search TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('UN','KG')),
  unit_cents INTEGER NOT NULL CHECK (unit_cents >= 0),
  category TEXT NOT NULL,
  requires_variation INTEGER NOT NULL CHECK (requires_variation IN (0,1)),
  counter INTEGER NOT NULL CHECK (counter IN (0,1)),
  synced_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_products_ean ON products(ean) WHERE ean <> '';
CREATE INDEX ix_products_code ON products(code) WHERE code <> '';
ALTER TABLE sale_items ADD COLUMN product_id TEXT;
`,
  },
  {
    version: 3,
    name: "fiscal",
    sql: `
ALTER TABLE products ADD COLUMN fiscal_profile_id TEXT;
CREATE TABLE fiscal_sequences (
  environment TEXT NOT NULL CHECK (environment IN ('1','2')),
  series INTEGER NOT NULL CHECK (series BETWEEN 1 AND 889),
  next_number INTEGER NOT NULL CHECK (next_number >= 1),
  PRIMARY KEY (environment, series)
) STRICT;
CREATE TABLE fiscal_documents (
  id TEXT PRIMARY KEY NOT NULL,
  sale_id TEXT NOT NULL UNIQUE REFERENCES sales(id),
  model TEXT NOT NULL CHECK (model = '65'),
  environment TEXT NOT NULL CHECK (environment IN ('1','2')),
  series INTEGER NOT NULL,
  number INTEGER,
  cnf TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','authorized','contingency','uncertain','rejected','blocked')),
  tp_emis TEXT NOT NULL CHECK (tp_emis IN ('1','9')),
  access_key TEXT,
  previous_key TEXT,
  protocol TEXT,
  xml TEXT,
  qrcode TEXT,
  message TEXT NOT NULL,
  issued_at TEXT,
  contingency_at TEXT,
  attempts INTEGER NOT NULL,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (environment, series, number)
) STRICT;
CREATE INDEX ix_fiscal_due ON fiscal_documents(status, next_attempt_at);
`,
  },
  {
    version: 4,
    name: "envio-e-impressao",
    sql: `
ALTER TABLE cash_sessions ADD COLUMN station_id TEXT;
ALTER TABLE cash_sessions ADD COLUMN remote_id TEXT;
ALTER TABLE cash_sessions ADD COLUMN remote_note TEXT;
ALTER TABLE sales ADD COLUMN remote_number TEXT;
ALTER TABLE fiscal_documents ADD COLUMN printed_at TEXT;
CREATE INDEX ix_outbox_type ON sync_outbox(event_type, status);
`,
  },
  {
    version: 5,
    name: "nota-com-operador",
    sql: `
-- a nota sobe em nome de quem fez a venda; antes o evento nascia sem operador e nunca seria enviado
UPDATE sync_outbox SET operator_id = (SELECT s.operator_id FROM fiscal_documents d JOIN sales s ON s.id = d.sale_id WHERE d.id = sync_outbox.entity_id)
WHERE event_type = 'fiscal_document.updated' AND operator_id IS NULL;
`,
  },
  {
    version: 6,
    name: "variacoes-e-adicionais",
    sql: `
ALTER TABLE products ADD COLUMN options TEXT NOT NULL DEFAULT '{"variations":[],"addons":[],"notes":false}';
ALTER TABLE sale_items ADD COLUMN options TEXT;
`,
  },
  {
    version: 7,
    name: "cancelamento",
    sql: `
ALTER TABLE sales ADD COLUMN cancelled_at TEXT;
ALTER TABLE sales ADD COLUMN cancel_reason TEXT;
CREATE TABLE fiscal_documents_v7 (
  id TEXT PRIMARY KEY NOT NULL,
  sale_id TEXT NOT NULL UNIQUE REFERENCES sales(id),
  model TEXT NOT NULL CHECK (model = '65'),
  environment TEXT NOT NULL CHECK (environment IN ('1','2')),
  series INTEGER NOT NULL,
  number INTEGER,
  cnf TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','authorized','contingency','uncertain','rejected','blocked','cancelled')),
  tp_emis TEXT NOT NULL CHECK (tp_emis IN ('1','9')),
  access_key TEXT, previous_key TEXT, protocol TEXT, xml TEXT, qrcode TEXT,
  message TEXT NOT NULL,
  issued_at TEXT, contingency_at TEXT,
  attempts INTEGER NOT NULL,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  printed_at TEXT,
  cancel_protocol TEXT, cancel_reason TEXT, cancel_state TEXT,
  UNIQUE (environment, series, number)
) STRICT;
INSERT INTO fiscal_documents_v7 (id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,previous_key,protocol,xml,qrcode,message,issued_at,contingency_at,attempts,next_attempt_at,created_at,updated_at,printed_at) SELECT id,sale_id,model,environment,series,number,cnf,snapshot,status,tp_emis,access_key,previous_key,protocol,xml,qrcode,message,issued_at,contingency_at,attempts,next_attempt_at,created_at,updated_at,printed_at FROM fiscal_documents;
DROP TABLE fiscal_documents;
ALTER TABLE fiscal_documents_v7 RENAME TO fiscal_documents;
CREATE INDEX ix_fiscal_due ON fiscal_documents(status, next_attempt_at);
`,
  },
  {
    version: 8,
    name: "voucher_e_referencia",
    sql: `
CREATE TABLE payments_v8 (
  id TEXT PRIMARY KEY NOT NULL,
  sale_id TEXT NOT NULL REFERENCES sales(id),
  method TEXT NOT NULL CHECK (method IN ('cash','pix','credit','debit','voucher')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  reference TEXT
) STRICT;
INSERT INTO payments_v8 (id,sale_id,method,amount_cents) SELECT id,sale_id,method,amount_cents FROM payments;
DROP TABLE payments;
ALTER TABLE payments_v8 RENAME TO payments;
CREATE INDEX ix_payments_sale ON payments(sale_id);
`,
  },
  {
    version: 9,
    name: "tef",
    sql: `
CREATE TABLE tef_transactions (
  id TEXT PRIMARY KEY NOT NULL,
  sale_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('pix','credit','debit','voucher')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  status TEXT NOT NULL CHECK (status IN ('started','approved','declined','confirming','confirmed','undoing','undone')),
  nsu TEXT NOT NULL, approval TEXT, message TEXT NOT NULL,
  operator_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_tef_sale ON tef_transactions(sale_id, status);
ALTER TABLE payments ADD COLUMN tef_id TEXT;
`,
  },
  {
    version: 10,
    name: "cozinha",
    sql: `
ALTER TABLE products ADD COLUMN sector_id TEXT;
ALTER TABLE products ADD COLUMN sector_name TEXT NOT NULL DEFAULT '';
CREATE TABLE kitchen_batches (
  sale_id TEXT PRIMARY KEY NOT NULL REFERENCES sales(id),
  batch_id TEXT NOT NULL,
  printed_here INTEGER NOT NULL CHECK (printed_here IN (0,1))
) STRICT;
CREATE TABLE kitchen_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  remote INTEGER NOT NULL CHECK (remote IN (0,1)),
  printer TEXT NOT NULL, printer_name TEXT NOT NULL, content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','printing','printed','done','failed')),
  attempts INTEGER NOT NULL, message TEXT NOT NULL,
  next_attempt_at TEXT, claimed_at TEXT, created_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_kitchen_jobs ON kitchen_jobs(status, created_at);
`,
  },
  {
    version: 11,
    name: "versao_do_cadastro_fiscal",
    sql: `
CREATE TABLE fiscal_kit_versions (
  version INTEGER PRIMARY KEY NOT NULL,
  hash TEXT NOT NULL, content TEXT NOT NULL, changed TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
ALTER TABLE fiscal_documents ADD COLUMN kit_version INTEGER;
`,
  },
  {
    version: 12,
    name: "taxa_de_servico_e_inutilizacao",
    sql: `
ALTER TABLE sales ADD COLUMN fee_bp INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fiscal_documents ADD COLUMN cancel_xml TEXT;
CREATE TABLE fiscal_voids (
  id TEXT PRIMARY KEY NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('1','2')),
  series INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL CHECK (last >= first), year INTEGER NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending','done','rejected')),
  protocol TEXT, xml TEXT, message TEXT NOT NULL,
  operator_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_fiscal_voids ON fiscal_voids(environment, series, first, last);
`,
  },
  {
    version: 13,
    name: "indices",
    sql: `
CREATE INDEX ix_outbox_entity ON sync_outbox(entity_id, event_type);
CREATE INDEX ix_outbox_seq_status ON sync_outbox(status, seq);
CREATE INDEX ix_fiscal_created ON fiscal_documents(created_at);
CREATE INDEX ix_sales_terminal_number ON sales(terminal_id, number);
`,
  },
  {
    version: 14,
    name: "caixa-autorizado",
    sql: `
-- justificativa de quem autorizou com a senha do restaurante (vai no comprovante e na reimpressão)
ALTER TABLE cash_movements ADD COLUMN approval TEXT;
ALTER TABLE cash_movements ADD COLUMN remote_id TEXT;
ALTER TABLE cash_sessions ADD COLUMN open_approval TEXT;
ALTER TABLE cash_sessions ADD COLUMN close_approval TEXT;
ALTER TABLE cash_sessions ADD COLUMN operator_name TEXT;
`,
  },
  {
    version: 15,
    name: "pasta-xml",
    sql: `
-- o que já está gravado na pasta de XMLs escolhida (situação:cancelamento); muda = grava de novo
ALTER TABLE fiscal_documents ADD COLUMN xml_saved TEXT;
ALTER TABLE fiscal_voids ADD COLUMN xml_saved INTEGER;
`,
  },
  {
    version: 16,
    name: "caixa-ocupado-espera",
    sql: `
-- recusa "o caixa já está aberto" vinha do turno anterior deste terminal ainda no StarChef: agora espera; o que travou volta à fila
UPDATE sync_outbox SET status='pending', failure_reason=NULL, next_attempt_at=NULL
WHERE status='blocked' AND event_type IN ('sale.completed','cash.closed','cash.withdrawal','cash.supply','cash.opened') AND failure_reason LIKE '%já está aberto por%';
`,
  },
  {
    version: 17,
    name: "cupom",
    sql: `
-- cupom conferido no StarChef: o desconto dele já está em discount_cents; aqui o código e a parte dele (nota, reimpressão)
ALTER TABLE sales ADD COLUMN coupon_code TEXT;
ALTER TABLE sales ADD COLUMN coupon_cents INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 18,
    name: "nota-da-nuvem",
    sql: `
-- nota emitida pela nuvem (StarChef), pedida pelo envio da venda: {"state","number","message","at"}
ALTER TABLE sales ADD COLUMN cloud_fiscal TEXT;
`,
  },
  {
    version: 19,
    name: "fila-com-prioridade",
    sql: `
-- "Enviar agora" na fila: maior vai primeiro na sua pista; 0 = ordem normal
ALTER TABLE sync_outbox ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 20,
    name: "fila-por-data",
    sql: `
-- F9 em páginas, ordenada pela data em que aconteceu
CREATE INDEX ix_outbox_created ON sync_outbox(created_at, seq);
`,
  },
  {
    version: 21,
    name: "fundo-esperado-na-abertura",
    sql: `
-- o fundo esperado na abertura (o contado no último fechamento deste caixa, aqui ou no StarChef); NULL = primeira abertura
ALTER TABLE cash_sessions ADD COLUMN open_expected_cents INTEGER;
`,
  },
  {
    version: 22,
    name: "rede-da-loja",
    sql: `
-- Rede local entre os PDVs (lan/): cada operação de comanda de cada caixa, assinada pela origem. (origin, seq) é a
-- operação; rev cresce a cada mudança de estado (local → cloud | removed) e é o cursor que os colegas pedem.
CREATE TABLE lan_events (
  origin TEXT NOT NULL,
  seq INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  type TEXT NOT NULL,
  command TEXT NOT NULL,
  item TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL,
  at TEXT NOT NULL,
  sig TEXT NOT NULL,
  received_at TEXT NOT NULL,
  -- só nas operações DESTE caixa: o id da linha na fila do StarChef (a seq da fila pode se repetir quando uma linha sai)
  ref TEXT,
  PRIMARY KEY (origin, seq)
);
CREATE INDEX ix_lan_rev ON lan_events(origin, rev);
CREATE INDEX ix_lan_command ON lan_events(command);
CREATE INDEX ix_lan_ref ON lan_events(ref);
`,
  },
  {
    version: 23,
    name: "fechamento-na-loja",
    sql: `
-- Fechamento da comanda entre os PDVs sem internet (lan/closing.ts, Entrega 7). Cada decisão do grupo (quem cobra a
-- vez k da comanda; como ela terminou) é um Paxos de uma decisão só: aqui fica o que ESTE caixa prometeu, aceitou e
-- soube que foi decidido. Durável: reiniciar não esquece promessa (é o que impede duas decisões).
CREATE TABLE lan_paxos (
  key TEXT PRIMARY KEY,
  command TEXT NOT NULL,
  promised TEXT,
  promised_at TEXT,
  accepted TEXT,
  value TEXT,
  decided TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_lan_paxos_command ON lan_paxos(command);
-- Os lançamentos que este caixa ACEITOU para o grupo (fora de um fechamento em andamento): é o que ele conta a quem fecha.
ALTER TABLE lan_events ADD COLUMN acked INTEGER NOT NULL DEFAULT 0;
-- Quantos caixas confirmaram cada operação DESTE caixa ("confirmado na loja" = maioria).
CREATE TABLE lan_acks (origin TEXT NOT NULL, seq INTEGER NOT NULL, member TEXT NOT NULL, PRIMARY KEY (origin, seq, member));
`,
  },
  {
    version: 24,
    name: "indices-das-notas-abertas",
    sql: `
-- Só as notas que ainda faltam: as conferências que rodam a cada 15 s não percorrem mais as notas de anos.
-- A pasta dos XMLs (fiscal/folder.ts): com 60 mil notas, achar as que faltam copiar lia o XML de todas (xml_saved
-- fica depois dele na linha) e segurava o processo principal 1,7 s a cada venda e a cada 15 s. A condição é a MESMA
-- de WANTED em folder.ts: mudou lá, muda aqui (numa migração nova).
CREATE INDEX ix_fiscal_xml_todo ON fiscal_documents(id) WHERE access_key IS NOT NULL AND status IN ('authorized','contingency','cancelled') AND coalesce(xml_saved,'') <> status || ':' || (cancel_xml IS NOT NULL) || ':' || (xml IS NOT NULL) || ':' || access_key;
-- As notas que não terminaram (contagem da F8 › Nota fiscal).
CREATE INDEX ix_fiscal_open ON fiscal_documents(sale_id) WHERE status NOT IN ('authorized','cancelled');
-- As últimas notas da nuvem (estado fiscal, pedido pela tela da venda a cada mudança de nota): o caixa que emite sozinho
-- não tem nenhuma, e a busca percorria todas as vendas.
CREATE INDEX ix_sales_cloud_fiscal ON sales(completed_at) WHERE cloud_fiscal IS NOT NULL;
-- Busca da F8 › notas pelo número da nota ou da venda (relida a cada 2 s com a busca aberta).
CREATE INDEX ix_fiscal_number ON fiscal_documents(number);
CREATE INDEX ix_sales_number ON sales(number);
-- Usos do cupom ainda não conhecidos pela cópia (services/coupons.ts): conferido a cada cupom sugerido enquanto digita.
CREATE INDEX ix_sales_coupon ON sales(coupon_code);
-- Os lançamentos de comanda dos últimos dias (lan/store.ts › captureOwn, a cada 2 s com a rede da loja).
CREATE INDEX ix_outbox_type_created ON sync_outbox(event_type, created_at);
-- Os lançamentos de um cartão de comanda (services/commands.ts › pendingOf, na lista sem internet): o cartão é reusado
-- todo dia e só os da fila e os enviados depois da cópia contam. Com o estado e o envio no índice, a busca pula o resto.
DROP INDEX ix_outbox_entity;
CREATE INDEX ix_outbox_entity ON sync_outbox(entity_id, event_type, status, last_attempt_at);
-- As vendas com comanda cobradas aqui (services/commands.ts › chargedHere, na lista sem internet): as da fila e as
-- enviadas nos últimos dias, sem abrir as do ano todo.
DROP INDEX ix_outbox_type;
CREATE INDEX ix_outbox_type ON sync_outbox(event_type, status, last_attempt_at);
`,
  },
];
