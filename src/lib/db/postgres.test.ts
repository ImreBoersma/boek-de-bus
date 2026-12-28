import { afterAll, describe, test } from "bun:test";
import { createPostgresRepository } from "./postgres";
import { closePools, createQuery } from "./query";
import { runRepositoryContract, SEED } from "./repository-contract";
import { nameFromEmail } from "./types";

/**
 * The Postgres implementation, against the same contract the stub satisfies.
 *
 * Gated on `TEST_DATABASE_URL` rather than `DATABASE_URL`, and the difference is
 * deliberate: `reset()` empties every table. Reading the app's own connection
 * string here would mean a stray `bun test` wipes real bookings. Two separate
 * variable names is the cheapest guard against that, and it has to be set on
 * purpose.
 *
 *   bun run db:test        # starts a throwaway Postgres, migrates, runs these
 *
 * Without it the suite reports a skip rather than passing quietly, so "the
 * Postgres tests are green" can never mean "they never ran".
 */

const url = process.env.TEST_DATABASE_URL?.trim();

if (!url) {
  describe("Repository contract — Postgres", () => {
    test.skip("skipped: TEST_DATABASE_URL is not set (run `bun run db:test`)", () => {});
  });
} else {
  const query = createQuery(url);

  runRepositoryContract({
    name: "Postgres",
    repo: createPostgresRepository(query),
    async reset() {
      // Order matters: trips and login_tokens both reference users.
      await query("DELETE FROM trips");
      await query("DELETE FROM login_tokens");
      await query("DELETE FROM users");

      for (const [emails, role] of [
        [SEED.owners, "owner"],
        [SEED.guests, "guest"],
      ] as const) {
        for (const email of emails) {
          await query(
            "INSERT INTO users (email, name, role) VALUES ($1, $2, $3)",
            [email, nameFromEmail(email), role],
          );
        }
      }
    },
  });

  afterAll(closePools);
}
