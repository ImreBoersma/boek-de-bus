/**
 * The `Repository`, over real Postgres.
 *
 * Every mutation here is a *single statement*, which is what lets the whole
 * thing run without an interactive transaction — the schema's constraints do the
 * work that would otherwise need one:
 *
 *   - `consumeLoginToken` spends a token in one `UPDATE … WHERE consumed_at IS
 *     NULL AND expires_at > now`, so two requests racing on the same link cannot
 *     both come away with a session.
 *   - `approveTrip` leans on `trips_no_overlap` (an exclusion constraint) to
 *     refuse a colliding approval, rather than checking first and hoping nothing
 *     changes in between. A caller-side check cannot win that race; the database
 *     can.
 *
 * Queries go through a `QueryFn` rather than a driver, so the same SQL runs on
 * Neon's HTTP endpoint in production and on an ordinary Postgres in the tests.
 *
 * No `server-only` marker: the integration tests import this directly. The guard
 * lives on `./index.ts`, which is what application code imports.
 */

import type { QueryFn, Row } from "./query";
import type {
  ApproveResult,
  NewLoginToken,
  RejectResult,
  Repository,
} from "./repository";
import type { NewTrip, Role, TripStatus, TripWithUser, User } from "./types";
import { fromDateString, toDateString } from "./types";

/** Postgres raises on a malformed uuid rather than returning no rows. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** SQLSTATE 23P01 — `exclusion_violation`, i.e. `trips_no_overlap` fired. */
const EXCLUSION_VIOLATION = "23P01";

function isOverlap(error: unknown): boolean {
  if ((error as { code?: unknown })?.code === EXCLUSION_VIOLATION) return true;
  return String((error as Error)?.message ?? "").includes("trips_no_overlap");
}

function toUser(row: Row): User {
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    role: String(row.role) as Role,
  };
}

/**
 * `date` columns are selected as text on purpose.
 *
 * Left to the driver, a `date` becomes a JS `Date` at *local* midnight — which
 * in any timezone behind UTC is the day before, silently shifting every booking
 * by one. Going through `::text` and `fromDateString` keeps a day meaning the
 * same thing in the database, on the server, and in the browser.
 */
function toTrip(row: Row): TripWithUser {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    start: fromDateString(String(row.start_date)),
    end: fromDateString(String(row.end_date)),
    destination: (row.destination as string | null) ?? "",
    note: (row.note as string | null) ?? "",
    status: String(row.status) as TripStatus,
    createdAt: new Date(row.created_at as string),
    decidedAt: row.decided_at ? new Date(row.decided_at as string) : null,
    decidedBy: (row.decided_by as string | null) ?? null,
    user: {
      id: String(row.user_id),
      name: String(row.user_name),
      email: String(row.user_email),
    },
  };
}

/** Shared projection, so every trip read maps through `toTrip` identically. */
const TRIP_COLUMNS = `
  t.id, t.user_id, t.start_date::text AS start_date,
  t.end_date::text AS end_date, t.destination, t.note, t.status,
  t.created_at, t.decided_at, t.decided_by,
  u.name AS user_name, u.email AS user_email`;

const SELECT_TRIP = `SELECT ${TRIP_COLUMNS} FROM trips t JOIN users u ON u.id = t.user_id`;

/** The same projection over a CTE that has just written the row. */
const returning = (cte: string) => `
  WITH ${cte}
  SELECT ${TRIP_COLUMNS} FROM changed t JOIN users u ON u.id = t.user_id`;

export function createPostgresRepository(query: QueryFn): Repository {
  async function tripById(id: string): Promise<TripWithUser | null> {
    if (!UUID.test(id)) return null;
    const rows = await query(`${SELECT_TRIP} WHERE t.id = $1`, [id]);
    return rows[0] ? toTrip(rows[0]) : null;
  }

  /** Shared by approve and reject: both settle a trip that is still pending. */
  async function settle(
    id: string,
    status: "approved" | "rejected",
    deciderId: string,
    now: Date,
  ): Promise<
    { trip: TripWithUser } | { reason: "not-found" | "already-decided" }
  > {
    const rows = await query(
      returning(`changed AS (
         UPDATE trips
            SET status = $2, decided_at = $3, decided_by = $4
          WHERE id = $1 AND status = 'pending'
         RETURNING *
       )`),
      [id, status, now.toISOString(), deciderId],
    );

    const row = rows[0];
    if (row) return { trip: toTrip(row) };

    // Nothing updated: either the trip is gone, or it was already decided.
    const existing = await tripById(id);
    return { reason: existing ? "already-decided" : "not-found" };
  }

  return {
    async findUserByEmail(email) {
      const rows = await query(
        "SELECT id, email, name, role FROM users WHERE email = $1",
        [email.trim().toLowerCase()],
      );
      return rows[0] ? toUser(rows[0]) : null;
    },

    async findUserById(id) {
      if (!UUID.test(id)) return null;
      const rows = await query(
        "SELECT id, email, name, role FROM users WHERE id = $1",
        [id],
      );
      return rows[0] ? toUser(rows[0]) : null;
    },

    async listOwners() {
      const rows = await query(
        "SELECT id, email, name, role FROM users WHERE role = 'owner' ORDER BY name",
      );
      return rows.map(toUser);
    },

    async createLoginToken(token: NewLoginToken) {
      await query(
        `INSERT INTO login_tokens (token_hash, user_id, expires_at)
         VALUES ($1, $2, $3)`,
        [token.tokenHash, token.userId, token.expiresAt.toISOString()],
      );
    },

    async consumeLoginToken(tokenHash, now) {
      const rows = await query(
        `WITH spent AS (
           UPDATE login_tokens
              SET consumed_at = $2
            WHERE token_hash = $1
              AND consumed_at IS NULL
              AND expires_at > $2
           RETURNING user_id
         )
         SELECT u.id, u.email, u.name, u.role
           FROM spent JOIN users u ON u.id = spent.user_id`,
        [tokenHash, now.toISOString()],
      );
      return rows[0] ? toUser(rows[0]) : null;
    },

    async listTripsFrom(from) {
      const rows = await query(
        `${SELECT_TRIP}
          WHERE t.status <> 'rejected' AND t.end_date >= $1::date
          ORDER BY t.start_date, t.created_at`,
        [toDateString(from)],
      );
      return rows.map(toTrip);
    },

    async listPendingTrips() {
      const rows = await query(
        `${SELECT_TRIP} WHERE t.status = 'pending' ORDER BY t.created_at, t.id`,
      );
      return rows.map(toTrip);
    },

    findTripById: tripById,

    async createTrip(trip: NewTrip) {
      // `trips_decision_complete` wants decided_at and decided_by both set or
      // both null, so the timestamp is derived from the status here rather than
      // being one more thing a caller can get inconsistent.
      const decided = trip.status === "pending";
      try {
        const rows = await query(
          returning(`changed AS (
             INSERT INTO trips
               (user_id, start_date, end_date, destination, note, status,
                decided_at, decided_by)
             VALUES ($1, $2::date, $3::date, $4, $5, $6, $7, $8)
             RETURNING *
           )`),
          [
            trip.userId,
            toDateString(trip.start),
            toDateString(trip.end),
            trip.destination,
            trip.note,
            trip.status,
            decided ? null : new Date().toISOString(),
            decided ? null : trip.decidedBy,
          ],
        );
        const row = rows[0];
        if (!row) throw new Error("createTrip inserted nothing");
        return toTrip(row);
      } catch (error) {
        // The same signal the stub raises, so callers handle one shape.
        if (isOverlap(error)) throw new Error("trips_no_overlap");
        throw error;
      }
    },

    async approveTrip(id, deciderId, now): Promise<ApproveResult> {
      if (!UUID.test(id)) return { ok: false, reason: "not-found" };
      try {
        const result = await settle(id, "approved", deciderId, now);
        return "trip" in result
          ? { ok: true, trip: result.trip }
          : { ok: false, reason: result.reason };
      } catch (error) {
        // The exclusion constraint refused it: someone else holds those days.
        if (isOverlap(error)) return { ok: false, reason: "conflict" };
        throw error;
      }
    },

    async rejectTrip(id, deciderId, now): Promise<RejectResult> {
      if (!UUID.test(id)) return { ok: false, reason: "not-found" };
      const result = await settle(id, "rejected", deciderId, now);
      return "trip" in result
        ? { ok: true, trip: result.trip }
        : { ok: false, reason: result.reason };
    },
  };
}
