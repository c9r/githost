// An agent's state as its page says it (journeys 3 and 6): running, asleep, stopped, failed and the
// rest, from what the page already read (its compact state, its newest session, its budget). The
// header says it in a line; the "On" card says why it isn't working and offers the one next act.
import * as Ending from "@githost/auth/ending";
import type { AgentSession, Budget, Compact } from "../sessions";

/** Its state as a StateLabel's state and word, since when, and why it isn't working. */
export interface AgentState {
  /** A StateLabel `session` state: running, asleep, exhausted, failed, none… */
  readonly state: string;
  /** The word, where it isn't the state's own ("Stopped", "Failed", "Retired"). */
  readonly label: string | undefined;
  /** Since when, or when it ended; null when nothing says. */
  readonly at: number | null;
  /** It's live: `at` is when it began, read "since". */
  readonly live: boolean;
  /** Who stopped it, for a stop someone chose; null otherwise. */
  readonly by: string | null;
  /** Why it isn't working, in a person's words (a sentence); null when it's working or was stopped. */
  readonly why: string | null;
  /** The session it's about, for a link; null for none. */
  readonly session: string | null;
  /** The one act beside it: start it again, fund it, or nothing (githost wakes it itself). */
  readonly next: "restart" | "fund" | "wait" | "none";
}

export interface AgentStateFacts {
  readonly compact: Compact;
  /** Its newest session, live or ended; undefined where it never had one on githost. */
  readonly newest: AgentSession | undefined;
  readonly budget: Budget | null;
  /** Retired or revoked: what it is now, whatever its last session was. */
  readonly gone: "Retired" | "Revoked" | null;
  /**
   * When the viewer just funded it and auth answered `resumed` (the page's own redirect says so),
   * if that was under FUNDED_STARTING_MS ago: its session is being woken, so it reads Starting
   * until it reports in, never Asleep beside a Wake that invites a second press (journey 6).
   */
  readonly fundedAt?: number | null;
  readonly now?: number;
}

/** How long a resumed fund reads as Starting before the session's own state is believed again. */
export const FUNDED_STARTING_MS = 2 * 60_000;

const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function agentState(f: AgentStateFacts): AgentState {
  const none = {
    at: null,
    live: false,
    by: null,
    why: null,
    session: null,
  } as const;
  if (f.gone !== null)
    return { ...none, state: "none", label: f.gone, next: "none" };
  const { compact, budget, newest } = f;
  const funded = f.fundedAt ?? null;
  if (
    funded !== null &&
    compact.state !== "none" &&
    (compact.state === "asleep" || budget?.exhausted === true) &&
    (f.now ?? Date.now()) - funded < FUNDED_STARTING_MS
  )
    return {
      state: "starting",
      label: undefined,
      at: funded,
      live: true,
      by: null,
      why: null,
      session: compact.session,
      next: "none",
    };
  if (compact.state !== "none") {
    // Out of budget is seen through its live session, as the session card says it.
    const out = budget?.exhausted === true && compact.state !== "stopping";
    return {
      state: out ? "exhausted" : compact.state,
      label: undefined,
      at: out ? (budget.exhaustedAt ?? compact.since) : compact.since,
      live: true,
      by: null,
      why: out
        ? "Its budget is spent: it waits, its memory kept, until it's funded"
        : null,
      session: compact.session,
      next: out ? "fund" : "none",
    };
  }
  if (newest === undefined)
    return { ...none, state: "none", label: undefined, next: "none" };
  // How it ended, in a person's words (@githost/auth/ending); the runner's own text is the stream's.
  const e = Ending.endingOf({
    state: "ended",
    endedWhy: newest.endedWhy,
    wakeRefused: null,
    waitsUntil: null,
    exhausted: false,
    by: newest.endedBy,
  });
  if (
    e === null ||
    e.cause === "stopped" ||
    e.cause === "renewed" ||
    e.cause === "retired" ||
    e.cause === "revoked"
  )
    return {
      state: "none",
      label: "Stopped",
      at: newest.endedAt,
      live: false,
      by: e?.cause === "stopped" ? newest.endedBy : null,
      why: null,
      session: newest.id,
      next: e?.next ?? "restart",
    };
  return {
    state:
      e.cause === "budget"
        ? "exhausted"
        : e.cause === "stop-unconfirmed"
          ? "none"
          : "failed",
    label:
      e.cause === "budget"
        ? undefined
        : e.cause === "stop-unconfirmed"
          ? "Stopped"
          : "Failed",
    at: newest.endedAt,
    live: false,
    by: null,
    why: sentence(e.why),
    session: newest.id,
    next: e.next,
  };
}
