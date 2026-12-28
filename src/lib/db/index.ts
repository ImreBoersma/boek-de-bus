/**
 * Binds the app's data access to an implementation.
 *
 * `DATABASE_URL` set means real Postgres; unset means the in-memory stub. The
 * choice is made once, here, and everything else sees only `Repository`.
 *
 * Production without `DATABASE_URL` is an error on first use rather than a silent
 * fallback. The stub is per-process memory: a deployment running on it would
 * appear to work, then lose every booking on the next cold start and disagree
 * with itself across instances. That failure is quiet and slow, which is the
 * worst kind, so it is turned into a loud one.
 */

import "server-only";

import { createPostgresRepository } from "./postgres";
import { createQuery } from "./query";
import type { Repository } from "./repository";
import { stubRepository } from "./stub";

function selectRepository(): Repository {
  const url = process.env.DATABASE_URL?.trim();

  if (url) return createPostgresRepository(createQuery(url));

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "DATABASE_URL is not set. Provision Postgres (`vercel install neon`), " +
        "apply src/lib/db/schema.sql with `bun run db:migrate`, and seed the " +
        "household with `bun run db:seed`. Refusing to start on the in-memory " +
        "stub, which loses every booking on each cold start.",
    );
  }
  return stubRepository;
}

let bound: Repository | undefined;

/**
 * Resolved on first use, not at import: `next build` evaluates route modules
 * while collecting page data, and a build has no business needing secrets.
 */
export const db: Repository = new Proxy({} as Repository, {
  get: (_, key) => {
    bound ??= selectRepository();
    return bound[key as keyof Repository];
  },
});

/** Whether the app is talking to a real database. For diagnostics only. */
export const usingRealDatabase = Boolean(process.env.DATABASE_URL?.trim());

export type { ApproveResult, RejectResult, Repository } from "./repository";
export * from "./types";
