/** Tipagem Drizzle das tabelas (fonte da verdade do DDL: `migrations.ts`; `database.test.ts` confere as colunas). */
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(), value: text("value").notNull(), updatedAt: text("updated_at").notNull(),
});

export const cashSessions = sqliteTable("cash_sessions", {
  id: text("id").primaryKey(), status: text("status", { enum: ["open", "closed"] }).notNull(),
  openingCents: integer("opening_cents").notNull(), openedAt: text("opened_at").notNull(), closedAt: text("closed_at"),
  countedCents: integer("counted_cents"), expectedCents: integer("expected_cents"), differenceCents: integer("difference_cents"),
  operatorId: text("operator_id"), terminalId: text("terminal_id").notNull(),
  stationId: text("station_id"), remoteId: text("remote_id"), remoteNote: text("remote_note"),
  openApproval: text("open_approval"), closeApproval: text("close_approval"), operatorName: text("operator_name"),
  openExpectedCents: integer("open_expected_cents"),
});

export const cashMovements = sqliteTable("cash_movements", {
  id: text("id").primaryKey(), cashSessionId: text("cash_session_id").notNull(),
  kind: text("kind", { enum: ["withdrawal", "supply"] }).notNull(), amountCents: integer("amount_cents").notNull(),
  reason: text("reason").notNull(), createdAt: text("created_at").notNull(), operatorId: text("operator_id"),
  approval: text("approval"), remoteId: text("remote_id"),
});

export const sales = sqliteTable("sales", {
  id: text("id").primaryKey(), number: integer("number").notNull(), terminalId: text("terminal_id").notNull(),
  cashSessionId: text("cash_session_id").notNull(), status: text("status", { enum: ["completed", "cancelled"] }).notNull(),
  document: text("document"), subtotalCents: integer("subtotal_cents").notNull(), discountCents: integer("discount_cents").notNull(),
  surchargeCents: integer("surcharge_cents").notNull(), totalCents: integer("total_cents").notNull(),
  paidCents: integer("paid_cents").notNull(), changeCents: integer("change_cents").notNull(),
  operatorId: text("operator_id"), createdAt: text("created_at").notNull(), completedAt: text("completed_at").notNull(), remoteNumber: text("remote_number"), cancelledAt: text("cancelled_at"), cancelReason: text("cancel_reason"), feeBp: integer("fee_bp").notNull(),
  couponCode: text("coupon_code"), couponCents: integer("coupon_cents").notNull().default(0), cloudFiscal: text("cloud_fiscal"),
}, (t) => [index("ix_sales_session").on(t.cashSessionId)]);

export const saleItems = sqliteTable("sale_items", {
  id: text("id").primaryKey(), saleId: text("sale_id").notNull(), seq: integer("seq").notNull(), code: text("code").notNull(),
  description: text("description").notNull(), unit: text("unit", { enum: ["UN", "KG"] }).notNull(),
  qtyMilli: integer("qty_milli").notNull(), unitCents: integer("unit_cents").notNull(),
  discountCents: integer("discount_cents").notNull(), surchargeCents: integer("surcharge_cents").notNull(),
  totalCents: integer("total_cents").notNull(), cancelled: integer("cancelled").notNull(), productId: text("product_id"), options: text("options"),
});

export const products = sqliteTable("products", {
  id: text("id").primaryKey(), code: text("code").notNull(), ean: text("ean").notNull(), name: text("name").notNull(), search: text("search").notNull(),
  unit: text("unit", { enum: ["UN", "KG"] }).notNull(), unitCents: integer("unit_cents").notNull(), category: text("category").notNull(),
  requiresVariation: integer("requires_variation").notNull(), counter: integer("counter").notNull(), syncedAt: text("synced_at").notNull(), fiscalProfileId: text("fiscal_profile_id"), options: text("options").notNull(), sectorId: text("sector_id"), sectorName: text("sector_name").notNull(),
});

export const payments = sqliteTable("payments", {
  id: text("id").primaryKey(), saleId: text("sale_id").notNull(),
  method: text("method", { enum: ["cash", "pix", "credit", "debit", "voucher"] }).notNull(), amountCents: integer("amount_cents").notNull(), reference: text("reference"), tefId: text("tef_id"),
});

export const saleDrafts = sqliteTable("sale_drafts", {
  id: text("id").primaryKey(), kind: text("kind", { enum: ["current", "suspended"] }).notNull(),
  payload: text("payload").notNull(), updatedAt: text("updated_at").notNull(),
});

export const syncOutbox = sqliteTable("sync_outbox", {
  id: text("id").primaryKey(), seq: integer("seq").notNull(), eventType: text("event_type").notNull(),
  eventVersion: integer("event_version").notNull(), entityType: text("entity_type").notNull(), entityId: text("entity_id").notNull(),
  storeId: text("store_id"), terminalId: text("terminal_id").notNull(), operatorId: text("operator_id"), payload: text("payload").notNull(),
  status: text("status", { enum: ["pending", "sending", "sent", "failed", "blocked"] }).notNull(), attempts: integer("attempts").notNull(),
  lastAttemptAt: text("last_attempt_at"), nextAttemptAt: text("next_attempt_at"), failureReason: text("failure_reason"),
  createdAt: text("created_at").notNull(), priority: integer("priority").notNull().default(0),
});

export const auditLogs = sqliteTable("audit_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }), at: text("at").notNull(), action: text("action").notNull(),
  entityType: text("entity_type"), entityId: text("entity_id"), operatorId: text("operator_id"), detail: text("detail").notNull(),
});
