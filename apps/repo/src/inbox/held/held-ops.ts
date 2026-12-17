// An agent whose other acts are refused may still message whoever answers for it (githost#77): its
// owner, and up its chain through who made it, read from the directory at the call. The refusals
// held for this are the ones about its authority, never its credential: suspended (`agent-stopped`),
// a grant that hasn't reached its home (`no-grant`, `grant-pending`), and a fine-grained token on a
// route that takes the full credential. A seal that doesn't verify, has expired, or names a revoked or
// retired agent is refused before anything is held, and the directory's check refuses a retired or
// revoked agent again. `grant-stale` isn't held: the front fetches a fresh seal and asks once more,
// which then passes or is `grant-pending`.
//
// Bounds: RATE sends an hour, across every recipient, counted at the sender's own Inbox before the
// message is taken, so a stuck agent looping on its refusal can't flood its chain or keep waking it.
// Each message says, ahead of its text, what the agent can't do and why; that line goes wherever
// the text does (the recipient's delivery, both timelines), and the answer carries it too.
import { HttpError } from "@githost/lib/http-error";
import type { Stopped as ClaimsStopped } from "@githost/lib/claims";
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";

/** Sends an hour while held, across every recipient. */
const RATE = 10;
const HOUR_MS = 3_600_000;

/** The hour being counted: when it began, and the sends made in it. */
interface Window {
  readonly start: number;
  readonly count: number;
}

/**
 * Each agent's Inbox's hour, by its object's state. In memory: an object that's evicted counts afresh,
 * and one whose agent keeps sending isn't.
 */
const windowBy = new WeakMap<object, Window>();

const iso = (at: number): string =>
  new Date(at).toISOString().replace(/\.\d+Z$/, "Z");

/** What a held refusal says of the agent's state, to whoever it messages. */
function heldOf(
  refusal: HttpError,
  stopped: ClaimsStopped | undefined,
): Inbox.Held {
  switch (refusal.type) {
    case "agent-stopped":
      return {
        state: "suspended",
        why:
          stopped === undefined
            ? "it's suspended"
            : "it was suspended by " + stopped.by + " at " + iso(stopped.at),
      };
    case "no-grant":
    case "grant-pending":
      return {
        state: "grant-not-home",
        why: "its grant hasn't reached its home, so it may do nothing else",
      };
    default:
      return {
        state: "narrowed",
        why: "it's on a fine-grained token, which may not send messages",
      };
  }
}

/** The line ahead of a held message's text. */
const labelOf = (held: Inbox.Held): string =>
  "*Sent while githost refuses this agent's other acts: " +
  held.why +
  ". A message to whoever answers for it still goes through.*\n\n";

/** Whether `refusal` is one held for a message: about the sender's authority, not its credential. */
const holds = (refusal: unknown): refusal is HttpError =>
  refusal instanceof HttpError &&
  (refusal.type === "agent-stopped" ||
    refusal.type === "no-grant" ||
    refusal.type === "grant-pending");

/**
 * `POST /held` at the sender's own Inbox: one more send held in this hour, or 429 with when the next
 * may go.
 */
function take(context: Ctx.Context, now: number): void {
  const w = windowBy.get(context.state);
  const current =
    w !== undefined && w.start + HOUR_MS > now ? w : { start: now, count: 0 };
  if (current.count >= RATE) {
    const retryAfter = Math.ceil((current.start + HOUR_MS - now) / 1000);
    throw new HttpError({
      status: 429,
      type: "held-rate",
      message:
        "This agent has sent " +
        String(RATE) +
        " messages this hour while its other acts are refused; the next may go at " +
        iso(current.start + HOUR_MS),
      retryAfter,
    });
  }
  windowBy.set(context.state, {
    start: current.start,
    count: current.count + 1,
  });
}

export { RATE, heldOf, holds, labelOf, take };
