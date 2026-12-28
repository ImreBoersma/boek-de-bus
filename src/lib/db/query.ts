/**
 * The one thing the repository needs from a database driver.
 *
 * Keeping this to a single function means the SQL is written once and runs
 * anywhere: Neon's HTTP endpoint in production, an ordinary Postgres connection
 * locally and in the integration tests. Without it the repository would be
 * pinned to Neon's HTTP driver, which cannot talk to a plain Postgres — so the
 * queries could only ever be exercised against the live database, which is to
 * say not exercised at all before deploying.
 */

export type Row = Record<string, unknown>;

/** Runs one parameterised statement and returns its rows. */
export type QueryFn = (text: string, params?: unknown[]) => Promise<Row[]>;

const NEON_HOST = /\.neon\.tech(:|\/|$)/i;

/**
 * Neon's HTTP mode: one stateless request per query, so nothing to pool and
 * nothing to leak when a serverless instance is frozen. Only valid against Neon.
 */
export function neonQuery(connectionString: string): QueryFn {
  // Imported lazily so a self-hosted deployment never loads it.
  const { neon } =
    require("@neondatabase/serverless") as typeof import("@neondatabase/serverless");
  const sql = neon(connectionString);
  return async (text, params = []) => (await sql.query(text, params)) as Row[];
}

/**
 * An ordinary Postgres connection. Used for local development, the integration
 * tests, and any non-Neon host.
 *
 * The pool is created once per connection string and never closed: on a warm
 * serverless instance the whole point is that the next request reuses it, and in
 * a script the process exits anyway.
 */
const pools = new Map<string, import("pg").Pool>();

export function pgQuery(connectionString: string): QueryFn {
  return async (text, params = []) => {
    let pool = pools.get(connectionString);
    if (!pool) {
      const { Pool } = require("pg") as typeof import("pg");
      pool = new Pool({
        connectionString,
        // A local server has no TLS; anything else must present a valid
        // certificate. An `sslmode` in the URL overrides this.
        ssl: /localhost|127\.0\.0\.1/.test(connectionString)
          ? undefined
          : true,
        max: 4,
      });
      pools.set(connectionString, pool);
    }
    const result = await pool.query(text, params);
    return result.rows as Row[];
  };
}

/**
 * Picks the driver from the connection string, because the choice is not a
 * preference: Neon's HTTP endpoint exists only for Neon hosts, and the wire
 * protocol works everywhere including Neon.
 */
export function createQuery(connectionString: string): QueryFn {
  return NEON_HOST.test(connectionString)
    ? neonQuery(connectionString)
    : pgQuery(connectionString);
}

/** Closes pooled connections so a script can exit promptly. */
export async function closePools(): Promise<void> {
  await Promise.all([...pools.values()].map((pool) => pool.end()));
  pools.clear();
}
