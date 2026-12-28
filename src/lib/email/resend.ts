/**
 * The `Transport`, over Resend.
 *
 * Only delivery lives here. Subjects, copy, and both MIME parts stay in
 * `./index.ts`, so changing provider never touches a word of what is written.
 *
 * A failure is returned, not thrown. Sending happens partway through server
 * actions that have already written to the database — a request has been filed,
 * a trip approved — and throwing there would turn "we could not send the mail"
 * into "the whole operation failed", after the part that mattered already
 * succeeded. The caller decides what a delivery failure means.
 *
 * No `server-only` marker: the tests import this directly. The guard lives on
 * `./index.ts`, which is what application code imports.
 */

import { Resend } from "resend";
import type { Email, SendResult, Transport } from "./transport";

/**
 * Resend rejects any `from` outside a domain you have verified, with one
 * exception: `onboarding@resend.dev` works immediately but will only deliver to
 * the address that owns the Resend account. That makes it fine for a first
 * smoke test and useless for a household, since nobody else would receive
 * anything — hence the warning rather than silent acceptance.
 */
export const RESEND_SANDBOX_FROM = "onboarding@resend.dev";

function describe(error: unknown): string {
  if (error && typeof error === "object") {
    const { name, message } = error as { name?: string; message?: string };
    if (message) return name ? `${name}: ${message}` : message;
  }
  return String(error);
}

export function createResendTransport(apiKey: string, from: string): Transport {
  const client = new Resend(apiKey);

  if (from.includes(RESEND_SANDBOX_FROM)) {
    console.warn(
      `[email] EMAIL_FROM is Resend's sandbox address. Mail will only reach the ` +
        `address that owns the Resend account; everyone else silently gets ` +
        `nothing. Verify a domain and set EMAIL_FROM to it before real use.`,
    );
  }

  return {
    async send(email: Email): Promise<SendResult> {
      try {
        const { error } = await client.emails.send({
          from,
          to: [...email.to],
          subject: email.subject,
          text: email.text,
          html: email.html,
        });
        // The SDK reports API-level refusals in `error` rather than throwing.
        if (error) return { ok: false, error: describe(error) };
        return { ok: true };
      } catch (thrown) {
        // Network failure, DNS, timeout — never reached the API.
        return { ok: false, error: describe(thrown) };
      }
    },
  };
}
