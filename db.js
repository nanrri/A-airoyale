const { Pool } = require("pg");
const { drizzle } = require("drizzle-orm/node-postgres");
const { royaleOrders } = require("./schema");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL não está configurada.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: process.env.VERCEL ? 1 : 5,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
});

const db = drizzle(pool, { schema: { royaleOrders } });

module.exports = { db, pool };
