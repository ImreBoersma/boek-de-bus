# Boek de Bus

A household tool for sharing one camper van. Pick a period on the calendar and
either book it outright or put in a request; Jan and Els approve or reject, and
everyone gets told by email.

Dutch-language UI, built with Next.js 16 (App Router, Turbopack, React Compiler),
React 19, Tailwind 4, and Biome.

## Running it

```bash
bun install
bun dev
```

Then open <http://localhost:3000>.

There is no self-signup — the app is an invitation list. In development the
seeded household is `jan@example.com` and `els@example.com` as owners, plus
`sanne@example.com` and `tom@example.com` as guests. Override with
`OWNER_EMAILS` / `GUEST_EMAILS`; see [`.env.example`](.env.example).

**Signing in locally:** email delivery is stubbed, so the sign-in link is printed
to the terminal running `bun dev` rather than sent. Enter one of the seeded
addresses on `/login`, then copy the `/auth/verify?token=…` URL out of the log.

## Checks

```bash
bun run verify      # biome + tsc + tests
bun test            # unit tests (Postgres suite skips unless db:test)
bun run db:test     # integration tests against a throwaway Postgres
bun run typecheck
bun run lint
bun run build
```

> **A green build does not mean the pages render.** Every route here is dynamic
> (`ƒ` in the build output), so none of them is rendered during a build —
> a broken import or an illegal export surfaces only on the first request. After
> changing anything under `lib/actions/` or `lib/db/`, load the app, not just the
> build.
>
> The sharpest edge is that a `"use server"` module may export **only** async
> functions. Its exports become the server-action registry and the transform
> emits a runtime reference for each exported name — including a type-only one
> TypeScript has already erased, which then throws
> `ReferenceError: X is not defined` at module evaluation and takes down every
> page importing it. `tsc`, Biome, and `next build` all pass on that.
> `src/lib/actions/use-server.test.ts` reads the source and fails instead.

## How it fits together

```
src/
  app/                        routes
    page.tsx                  the calendar, per-person
    login/                    request a sign-in link
    auth/verify/route.ts      redeem one
    aanvragen/                the owner queue
  components/boek-de-bus/     UI
  lib/
    boek-de-bus/
      schedule.ts             pure calendar domain: days, months, availability
      booking.ts              the rules for booking and deciding
      trips.ts                stored trips -> calendar shapes
    actions/                  "use server" entry points (thin)
    auth/                     sessions, sign-in tokens, authorization
    db/                       schema, repository interface, stub
    email/                    messages and transport
  proxy.ts                    optimistic auth routing
```

Two ideas run through it:

**The domain is pure and the clock is injected.** `schedule.ts` reads no clock
and does no I/O — "today" is always a parameter. That is what makes the calendar
testable, and it is also a correctness requirement: a module-level `Date.now()`
would freeze "today" at process start for the lifetime of the server.

**Rules are separated from the server-action wrapper.** `booking.ts` takes its
repository, notifier, and clock as arguments, so the rules are tested against a
real repository and an observable notifier rather than only through HTTP. The
`"use server"` functions in `lib/actions/` just supply the session and the live
dependencies.

### Authorization

Server actions are reachable by direct POST, not only through the UI, so every
one re-derives permission from the session and re-checks the period against
stored data. `proxy.ts` also redirects signed-out traffic, but it only verifies
the cookie signature and is a convenience for the address bar, not a control.
The checks that matter are in `lib/auth/dal.ts` and `lib/boek-de-bus/booking.ts`.

Sessions are HMAC-SHA256-signed cookies (`httpOnly`, `sameSite=lax`, 30 days).
Sign-in links are single-use, expire in 15 minutes, and only their SHA-256 is
stored, so a database dump cannot be turned back into working links.

## Storage and email

Both have a real implementation and a development fallback, chosen by whether the
corresponding environment variable is set:

|          | Real                                                                          | Fallback (no env var)                       |
| -------- | ----------------------------------------------------------------------------- | ------------------------------------------- |
| Database | Postgres ([`postgres.ts`](src/lib/db/postgres.ts)) when `DATABASE_URL` is set | In-memory ([`stub.ts`](src/lib/db/stub.ts)) |
| Email    | Resend ([`resend.ts`](src/lib/email/resend.ts)) when `RESEND_API_KEY` is set  | Written to the server log                   |

**Production refuses to run on either fallback.** The in-memory store loses
every booking on a cold start and disagrees with itself across instances; the log
transport means nobody can sign in without shell access. Both fail quietly, so
they are turned into loud errors on first use. `ALLOW_LOG_EMAIL=1` accepts the
email one deliberately. The check is deferred to first use rather than import
because `next build` evaluates route modules while collecting page data, and the
build should not need production secrets.

Both implementations run the _same_ test suite
([`repository-contract.ts`](src/lib/db/repository-contract.ts)). CI runs it
against the stub only; run `bun run db:test` to check Postgres agrees.

### Setting it up on Vercel

```bash
vercel link
vercel install neon                  # Postgres
vercel install resend/resend-email   # email
vercel env pull .env.local           # DATABASE_URL, RESEND_API_KEY land here

bun run db:migrate                   # apply src/lib/db/schema.sql
bun run db:seed                      # create the household from OWNER_EMAILS/GUEST_EMAILS
```

Then set `SESSION_SECRET` (`openssl rand -base64 32`), `APP_URL`, and
`EMAIL_FROM` on an address whose domain is verified in Resend.

`db:seed` is additive and idempotent: re-running corrects roles but never deletes
anyone, because deleting a user cascades to their trips. Revoking access is a
deliberate `DELETE`.

### Portability

Queries go through a one-function [`QueryFn`](src/lib/db/query.ts) rather than a
driver. Neon hosts use Neon's HTTP endpoint (stateless, nothing to pool on a
serverless instance); anything else uses an ordinary Postgres connection. That is
what lets the integration tests run against a local Postgres instead of only
against the live database — and it means any Postgres 14+ works, not just Neon.

Every mutation is a single statement, so no interactive transaction is needed:
the schema's constraints do that work. `trips_no_overlap` is what makes
double-booking impossible under concurrency, which application-level checks
cannot achieve — hence `approveTrip` reporting a `conflict` rather than returning
a trip.

## Known limits

- **Sign-in throttling is per-process** (`lib/actions/auth.ts`), so it softens
  rather than enforces across more than one instance. Wants shared storage
  (Upstash Redis, or the Vercel runtime cache).
- The bookable window is a rolling 12 months (`BOOKABLE_MONTHS`).
