import pg from "pg";
import dotenv from "dotenv";
dotenv.config();

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not set");
}

// Postgres returns bigint (ids, COUNT(*)) as text by default; the API returns numbers.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
});

// Neon closes idle connections when the database goes to sleep. Without this handler,
// that would crash the whole server.
pool.on("error", (error) => {
  console.error("Idle database connection closed:", error.message);
});

// Queries in this project use "?" for values and read the rows from the first array item.
// Postgres uses $1, $2, ..., so translate here.
const db = {
  async query(sql, params = []) {
    let index = 0;
    const result = await pool.query(sql.replace(/\?/g, () => `$${++index}`), params);
    return [result.rows, result];
  },
  end: () => pool.end(),
};

export default db;
