/**
 * Applies `src/lib/db/schema.sql` to the database in `DATABASE_URL`.
 *
 *   bun run db:migrate
 *
 * Idempotent: every statement in the schema is `IF NOT EXISTS` or a drop-then-add
 * pair, so re-running it is safe and is the intended way to pick up a change.
 *
 * Statements are executed one at a time rather than as one blob, because the
 * HTTP driver takes a single statement per request — and because it means a
 * failure names the statement that failed instead of the whole file.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { closePools, createQuery } from "../src/lib/db/query";

const url = process.env.DATABASE_URL?.trim();
if (!url) {
  console.error(
    "DATABASE_URL is not set.\n" +
      "  Provision Postgres:  vercel install neon\n" +
      "  Pull the variables:  vercel env pull .env.local",
  );
  process.exit(1);
}

const schemaPath = join(
  import.meta.dir,
  "..",
  "src",
  "lib",
  "db",
  "schema.sql",
);

/**
 * Strip `--` comments, including trailing ones, without touching a `--` that
 * happens to sit inside a string literal. Comments go first so that a `;` in
 * one cannot split a statement in two.
 */
function stripComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => {
      let quoted = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === "'") quoted = !quoted;
        else if (!quoted && line[i] === "-" && line[i + 1] === "-") {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

/**
 * Split the file into statements.
 *
 * The schema is plain DDL with no dollar-quoted bodies, so splitting on `;` is
 * sound. Adding a function or a `DO` block would need a real parser — this is
 * deliberately the simplest thing that is correct for the file it reads, not a
 * general-purpose SQL splitter.
 */
function statements(sql: string): string[] {
  return stripComments(sql)
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

const query = createQuery(url);
const all = statements(readFileSync(schemaPath, "utf8"));

console.log(`Applying ${all.length} statements from schema.sql …`);

for (const [index, statement] of all.entries()) {
  const label = statement.replace(/\s+/g, " ").slice(0, 68);
  try {
    await query(statement);
    console.log(`  ${String(index + 1).padStart(2)}. ✓ ${label}`);
  } catch (error) {
    console.error(`  ${String(index + 1).padStart(2)}. ✗ ${label}`);
    console.error(`\n${(error as Error).message}\n`);
    process.exit(1);
  }
}

await closePools();
console.log("\nSchema applied.");
