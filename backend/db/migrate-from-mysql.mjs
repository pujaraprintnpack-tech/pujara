// One-time copy of the old MySQL database into Neon Postgres.
//   node db/migrate-from-mysql.mjs
// Reads MySQL from DB_HOST, DB_PORT, DB_USER, DB_PASSWORD and DB_NAME, and writes to
// DATABASE_URL_UNPOOLED (the direct connection, which schema changes need).
// MySQL is only read. Everything on Neon happens in one transaction, and the script
// stops if any of the tables already exist there.
import "dotenv/config";
import fs from "fs";
import mysql from "mysql2/promise";
import pg from "pg";

const schema = fs.readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const tables = [...schema.matchAll(/^CREATE TABLE (\w+)/gm)].map((match) => match[1]);

if (!process.env.DATABASE_URL_UNPOOLED) throw new Error("DATABASE_URL_UNPOOLED is not set");

const source = await mysql.createConnection({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME,
  // Keep calendar dates as text so a time zone cannot shift them by a day.
  dateStrings: ["DATE"],
});
const target = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED });
await target.connect();

try {
  const { rows: existing } = await target.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)",
    [tables],
  );
  if (existing.length) throw new Error(`Already on Neon: ${existing.map((row) => row.table_name).join(", ")}`);

  await target.query("BEGIN");
  await target.query(schema);
  for (const table of tables) {
    const [rows] = await source.query("SELECT * FROM ??", [table]);
    for (const row of rows) {
      const columns = Object.keys(row);
      const values = columns.map((column) =>
        row[column] !== null && typeof row[column] === "object" && !(row[column] instanceof Date)
          ? JSON.stringify(row[column])
          : row[column],
      );
      await target.query(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
        values,
      );
    }
    const { rows: [{ count }] } = await target.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
    if (count !== rows.length) throw new Error(`${table}: ${rows.length} rows in MySQL but ${count} on Neon`);

    // Continue numbering after the highest copied id.
    const { rows: [{ seq }] } = await target.query(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'id' AND is_identity = 'YES')
       THEN pg_get_serial_sequence($1, 'id') END AS seq`,
      [table],
    );
    if (seq && count > 0) await target.query(`SELECT setval($1, (SELECT MAX(id) FROM ${table}))`, [seq]);
    console.log(`${table}: ${count}`);
  }
  await target.query("COMMIT");
  console.log("Done: all tables copied.");
} catch (error) {
  await target.query("ROLLBACK").catch(() => {});
  console.error("Nothing was copied:", error.message);
  process.exitCode = 1;
} finally {
  await source.end();
  await target.end();
}
