/**
 * Seeds the household from `OWNER_EMAILS` and `GUEST_EMAILS`.
 *
 *   bun run db:seed
 *
 * The `users` table is the invitation list — there is no self-signup, so a row
 * here is what lets somebody sign in. This script is how that list is
 * maintained: adjust the env vars and re-run.
 *
 * Idempotent, and deliberately additive. An address already present has its role
 * corrected but keeps its id and its name, so nobody's existing trips are
 * detached. Removing an address from the list does **not** delete the person:
 * that would cascade to their trips, which is not something a seed script should
 * do silently. Revoking access is a deliberate `DELETE`.
 */

import { closePools, createQuery } from "../src/lib/db/query";
import { nameFromEmail } from "../src/lib/db/types";

const url = process.env.DATABASE_URL?.trim();
if (!url) {
  console.error("DATABASE_URL is not set. Run `vercel env pull .env.local`.");
  process.exit(1);
}

function parse(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

const owners = parse(process.env.OWNER_EMAILS);
const guests = parse(process.env.GUEST_EMAILS);

if (owners.length === 0) {
  console.error(
    "OWNER_EMAILS is empty. Without an owner nobody can approve a request.",
  );
  process.exit(1);
}

const overlap = owners.filter((email) => guests.includes(email));
if (overlap.length > 0) {
  console.error(
    `These addresses are in both OWNER_EMAILS and GUEST_EMAILS: ${overlap.join(", ")}`,
  );
  process.exit(1);
}

const query = createQuery(url);
const people = [
  ...owners.map((email) => ({ email, role: "owner" as const })),
  ...guests.map((email) => ({ email, role: "guest" as const })),
];

for (const { email, role } of people) {
  const rows = (await query(
    `INSERT INTO users (email, name, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role
     RETURNING id, name, role, (xmax = 0) AS inserted`,
    [email, nameFromEmail(email), role],
  )) as Array<{ name: string; role: string; inserted: boolean }>;

  const row = rows[0];
  console.log(
    `  ${row?.inserted ? "+" : "="} ${email.padEnd(32)} ${row?.role}` +
      `${row?.inserted ? "" : "  (already present, name kept)"}`,
  );
}

const [{ count }] = (await query(
  "SELECT count(*)::int AS count FROM users",
)) as Array<{ count: number }>;

console.log(`\n${people.length} seeded, ${count} in the household.`);

const extra = (await query(
  `SELECT email, role FROM users WHERE email <> ALL($1)`,
  [people.map((p) => p.email)],
)) as Array<{ email: string; role: string }>;

if (extra.length > 0) {
  console.log(
    `\nStill present but not in the env lists (left alone — delete by hand if ` +
      `access should be revoked):`,
  );
  for (const row of extra) console.log(`  ? ${row.email}  ${row.role}`);
}

await closePools();
