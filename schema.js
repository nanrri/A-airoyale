const { bigserial, integer, jsonb, pgTable, text, timestamp } = require("drizzle-orm/pg-core");

const royaleOrders = pgTable("royale_orders", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  customerName: text("customer_name").notNull(),
  customerContact: text("customer_contact").notNull(),
  items: jsonb("items").notNull(),
  totalCents: integer("total_cents").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  paymentStatus: text("payment_status").notNull(),
  orderStatus: text("order_status").notNull(),
  publicTokenHash: text("public_token_hash"),
});

module.exports = { royaleOrders };
