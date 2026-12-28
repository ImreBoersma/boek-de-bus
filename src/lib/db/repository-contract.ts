/**
 * The `Repository` contract, as an executable suite.
 *
 * Both implementations run it. That is the point: the stub is what the app
 * develops against and Postgres is what it ships on, so anywhere they disagree
 * is a bug that would only ever surface in production. Everything asserted here
 * is an invariant `schema.sql` enforces — single-use tokens, no overlapping
 * approved trips, case-insensitive email — which is exactly the set the stub has
 * to imitate faithfully to be worth developing against.
 *
 * Not a `.test.ts` file itself: it is imported by `stub.test.ts` and
 * `postgres.test.ts`, each supplying its own harness.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { day } from "@/lib/boek-de-bus/schedule";
import type { Repository } from "./repository";
import type { NewTrip, User } from "./types";

export const SEED = {
  owners: ["jan@example.com", "els@example.com"],
  guests: ["sanne@example.com", "tom@example.com"],
} as const;

export type Harness = {
  /** Shown in the test names. */
  name: string;
  repo: Repository;
  /** Leave the store empty of trips and tokens, with exactly `SEED` present. */
  reset: () => Promise<void>;
};

const NOW = new Date("2026-08-06T12:00:00.000Z");
const D = (date: number) => day(2026, 7, date);

export function runRepositoryContract({ name, repo, reset }: Harness) {
  const trip = (over: Partial<NewTrip> & Pick<NewTrip, "userId">): NewTrip => ({
    start: D(10),
    end: D(12),
    destination: "",
    note: "",
    status: "pending",
    decidedBy: null,
    ...over,
  });

  async function who(email: string): Promise<User> {
    const user = await repo.findUserByEmail(email);
    if (!user) throw new Error(`seed missing: ${email}`);
    return user;
  }

  describe(`Repository contract — ${name}`, () => {
    beforeEach(reset);

    describe("users", () => {
      test("the seed is the invitation list", async () => {
        expect((await who("jan@example.com")).role).toBe("owner");
        expect((await who("sanne@example.com")).role).toBe("guest");
        expect(await repo.findUserByEmail("stranger@example.com")).toBeNull();
      });

      test("email matching ignores case and surrounding space", async () => {
        const jan = await who("jan@example.com");
        expect((await repo.findUserByEmail("  JAN@Example.COM  "))?.id).toBe(
          jan.id,
        );
      });

      test("a user can be found by id, and an unknown id is not an error", async () => {
        const jan = await who("jan@example.com");
        expect((await repo.findUserById(jan.id))?.email).toBe(
          "jan@example.com",
        );
        expect(
          await repo.findUserById("2f1c8b3e-0000-4000-8000-000000000000"),
        ).toBeNull();
        // A syntactically invalid id must not throw either.
        expect(await repo.findUserById("not-an-id")).toBeNull();
      });

      test("owners are who gets notified", async () => {
        const owners = await repo.listOwners();
        expect(owners.map((o) => o.email).sort()).toEqual(
          [...SEED.owners].sort(),
        );
      });
    });

    describe("sign-in tokens", () => {
      test("a token can be spent exactly once", async () => {
        const sanne = await who("sanne@example.com");
        await repo.createLoginToken({
          tokenHash: "hash-1",
          userId: sanne.id,
          expiresAt: new Date(NOW.getTime() + 60_000),
        });

        expect((await repo.consumeLoginToken("hash-1", NOW))?.id).toBe(
          sanne.id,
        );
        // The whole point: following the same link twice gets nothing.
        expect(await repo.consumeLoginToken("hash-1", NOW)).toBeNull();
      });

      test("an expired token is refused, at the boundary", async () => {
        const sanne = await who("sanne@example.com");
        const expiresAt = new Date(NOW.getTime() + 60_000);
        await repo.createLoginToken({
          tokenHash: "h",
          userId: sanne.id,
          expiresAt,
        });

        expect(await repo.consumeLoginToken("h", expiresAt)).toBeNull();
        // Still unspent, so a moment earlier it works.
        expect(
          (await repo.consumeLoginToken("h", new Date(expiresAt.getTime() - 1)))
            ?.id,
        ).toBe(sanne.id);
      });

      test("an unknown hash is refused", async () => {
        expect(await repo.consumeLoginToken("never-issued", NOW)).toBeNull();
      });
    });

    describe("trips", () => {
      test("a guest's trip lands pending and undecided", async () => {
        const sanne = await who("sanne@example.com");
        const created = await repo.createTrip(trip({ userId: sanne.id }));
        expect(created.status).toBe("pending");
        expect(created.decidedAt).toBeNull();
        expect(created.decidedBy).toBeNull();
        expect(created.user.name).toBe("Sanne");
        expect(created.user.email).toBe("sanne@example.com");
      });

      test("an owner's trip lands approved and decided", async () => {
        const jan = await who("jan@example.com");
        const created = await repo.createTrip(
          trip({ userId: jan.id, status: "approved", decidedBy: jan.id }),
        );
        expect(created.status).toBe("approved");
        expect(created.decidedAt).not.toBeNull();
        expect(created.decidedBy).toBe(jan.id);
      });

      test("dates survive the round trip unchanged", async () => {
        const jan = await who("jan@example.com");
        const created = await repo.createTrip(
          trip({ userId: jan.id, start: D(10), end: D(12) }),
        );
        // The classic failure is a `date` read back as local midnight, landing a
        // day early for anyone behind UTC.
        expect(created.start).toBe(D(10));
        expect(created.end).toBe(D(12));
        expect((await repo.findTripById(created.id))?.start).toBe(D(10));
      });

      test("free text survives, including quotes and newlines", async () => {
        const sanne = await who("sanne@example.com");
        const created = await repo.createTrip(
          trip({
            userId: sanne.id,
            destination: "Texel 'noord'",
            note: 'regel 1\nregel 2 met "aanhalingstekens"',
          }),
        );
        const found = await repo.findTripById(created.id);
        expect(found?.destination).toBe("Texel 'noord'");
        expect(found?.note).toBe('regel 1\nregel 2 met "aanhalingstekens"');
      });

      test("approved trips may not overlap", async () => {
        const jan = await who("jan@example.com");
        await repo.createTrip(
          trip({ userId: jan.id, status: "approved", decidedBy: jan.id }),
        );
        await expect(
          repo.createTrip(
            trip({
              userId: jan.id,
              start: D(12),
              end: D(14),
              status: "approved",
              decidedBy: jan.id,
            }),
          ),
        ).rejects.toThrow("trips_no_overlap");
      });

      test("adjacent approved trips are fine — only overlap is refused", async () => {
        const jan = await who("jan@example.com");
        await repo.createTrip(
          trip({
            userId: jan.id,
            start: D(10),
            end: D(12),
            status: "approved",
            decidedBy: jan.id,
          }),
        );
        const next = await repo.createTrip(
          trip({
            userId: jan.id,
            start: D(13),
            end: D(15),
            status: "approved",
            decidedBy: jan.id,
          }),
        );
        expect(next.status).toBe("approved");
      });

      test("pending requests may overlap each other freely", async () => {
        const sanne = await who("sanne@example.com");
        const tom = await who("tom@example.com");
        await repo.createTrip(trip({ userId: sanne.id }));
        await repo.createTrip(
          trip({ userId: tom.id, start: D(11), end: D(13) }),
        );
        expect(await repo.listPendingTrips()).toHaveLength(2);
      });

      test("approving settles it and records who decided", async () => {
        const sanne = await who("sanne@example.com");
        const jan = await who("jan@example.com");
        const created = await repo.createTrip(trip({ userId: sanne.id }));

        const result = await repo.approveTrip(created.id, jan.id, NOW);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.trip.status).toBe("approved");
        expect(result.trip.decidedBy).toBe(jan.id);
        expect(result.trip.decidedAt?.getTime()).toBe(NOW.getTime());
        expect(await repo.listPendingTrips()).toHaveLength(0);
      });

      test("approving a request whose days were taken meanwhile is a conflict", async () => {
        const sanne = await who("sanne@example.com");
        const jan = await who("jan@example.com");
        const request = await repo.createTrip(trip({ userId: sanne.id }));
        await repo.createTrip(
          trip({
            userId: jan.id,
            start: D(11),
            end: D(11),
            status: "approved",
            decidedBy: jan.id,
          }),
        );

        expect(await repo.approveTrip(request.id, jan.id, NOW)).toEqual({
          ok: false,
          reason: "conflict",
        });
        // Still pending, so it can be rejected deliberately rather than vanish.
        expect(await repo.listPendingTrips()).toHaveLength(1);
      });

      test("a decision cannot be made twice", async () => {
        const sanne = await who("sanne@example.com");
        const jan = await who("jan@example.com");
        const created = await repo.createTrip(trip({ userId: sanne.id }));
        expect((await repo.approveTrip(created.id, jan.id, NOW)).ok).toBe(true);

        expect(await repo.approveTrip(created.id, jan.id, NOW)).toEqual({
          ok: false,
          reason: "already-decided",
        });
        expect(await repo.rejectTrip(created.id, jan.id, NOW)).toEqual({
          ok: false,
          reason: "already-decided",
        });
      });

      test("deciding on something that does not exist says so", async () => {
        const jan = await who("jan@example.com");
        const missing = "2f1c8b3e-0000-4000-8000-000000000000";
        expect(await repo.approveTrip(missing, jan.id, NOW)).toEqual({
          ok: false,
          reason: "not-found",
        });
        // A malformed id is 'not-found', not an exception.
        expect(await repo.approveTrip("not-an-id", jan.id, NOW)).toEqual({
          ok: false,
          reason: "not-found",
        });
        expect(await repo.rejectTrip("not-an-id", jan.id, NOW)).toEqual({
          ok: false,
          reason: "not-found",
        });
      });

      test("a rejected trip leaves no mark on the calendar", async () => {
        const sanne = await who("sanne@example.com");
        const jan = await who("jan@example.com");
        const created = await repo.createTrip(trip({ userId: sanne.id }));
        await repo.rejectTrip(created.id, jan.id, NOW);

        expect(await repo.listTripsFrom(D(1))).toHaveLength(0);
        expect(await repo.listPendingTrips()).toHaveLength(0);
        // And the days are free again.
        await repo.createTrip(
          trip({ userId: jan.id, status: "approved", decidedBy: jan.id }),
        );
        expect(await repo.listTripsFrom(D(1))).toHaveLength(1);
      });

      test("the calendar query drops trips that have finished", async () => {
        const jan = await who("jan@example.com");
        await repo.createTrip(
          trip({
            userId: jan.id,
            start: D(1),
            end: D(3),
            status: "approved",
            decidedBy: jan.id,
          }),
        );
        await repo.createTrip(
          trip({ userId: jan.id, start: D(20), end: D(22) }),
        );

        expect(await repo.listTripsFrom(D(10))).toHaveLength(1);
        // A trip still running today has not finished.
        expect(await repo.listTripsFrom(D(3))).toHaveLength(2);
      });

      test("the calendar query is ordered by start date", async () => {
        const jan = await who("jan@example.com");
        await repo.createTrip(
          trip({ userId: jan.id, start: D(20), end: D(21) }),
        );
        await repo.createTrip(
          trip({ userId: jan.id, start: D(10), end: D(11) }),
        );
        expect((await repo.listTripsFrom(D(1))).map((t) => t.start)).toEqual([
          D(10),
          D(20),
        ]);
      });

      test("the pending queue is oldest first", async () => {
        const sanne = await who("sanne@example.com");
        const tom = await who("tom@example.com");
        const first = await repo.createTrip(
          trip({ userId: sanne.id, start: D(20), end: D(21) }),
        );
        const second = await repo.createTrip(
          trip({ userId: tom.id, start: D(10), end: D(11) }),
        );
        expect((await repo.listPendingTrips()).map((t) => t.id)).toEqual([
          first.id,
          second.id,
        ]);
      });

      test("an unknown trip id is null, not an exception", async () => {
        expect(
          await repo.findTripById("2f1c8b3e-0000-4000-8000-000000000000"),
        ).toBeNull();
        expect(await repo.findTripById("not-an-id")).toBeNull();
      });
    });
  });
}
