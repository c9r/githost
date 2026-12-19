// An agent's state as its page says it (journeys 3 and 6): running, asleep, stopped, failed and the
// rest, from what the page already read (its compact state, its newest session, its budget). The
// header says it in a line; the "On" card says why it isn't working and offers the one next act.
import * as Ending from "@githost/auth/ending";
import { onMachine } from "@githost/auth/machine";
import type { AgentSession, AsleepWhy, Budget, Compact } from "../sessions";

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
  /** Since when nothing has taken its messages, though it's running: said beside Working. */
  readonly unheard?: number;
  /** Who stopped it, for a stop someone chose; null otherwise. */
  readonly by: string | null;
  /** Why it isn't working, in a person's words (a sentence); null when it's working or was stopped. */
  readonly why: string | null;
  /** When githost starts it again by itself (its Claude usage is back); absent when it won't. */
  readonly until?: number | null;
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
   * if that was under FUNDED_WORKING_MS ago: its session is being woken, so it reads Working
   * until it reports in, never Asleep beside a Wake that invites a second press (journey 6).
   * It reads Working: it is, from the person's side (githost#145).
   */
  readonly fundedAt?: number | null;
  readonly now?: number;
}

/**
 * How fast an agent answers when it's reached (githost#145, product-head's promise; the numbers
 * are read from projects/architecture/liveness.md, and change here only): its first act within
 * `typicalMs` typically, `worstMs` at worst. A note past the first reads "on its way"; past the
 * second, githost failed to bring it back, and says so.
 */
export const REACH = { typicalMs: 15_000, worstMs: 60_000 } as const;

/** How long a resumed fund reads as Working before the session's own state is believed again. */
export const FUNDED_WORKING_MS = 2 * 60_000;

/** A resumed fund at `fundedAt` still reads as Working at `now`. */
export const fundedRecently = (fundedAt: number | null, now: number): boolean =>
  fundedAt !== null && now - fundedAt < FUNDED_WORKING_MS;

/**
 * Its session runs but nothing takes what's sent to it: githost failing it, not one message it has yet
 * to read ("Not heard yet", which the message says itself). A list has room for this one word; the
 * agent's page says it beside Working. Renew (under More) is the act.
 */
export const UNHEARD = "Not getting messages";

/** An asleep agent's state and word by what starts it again: funds, its Claude usage, or a person. */
const AGAINST: Readonly<
  Record<AsleepWhy["next"], Pick<AgentState, "state" | "label">>
> = {
  fund: { state: "exhausted", label: undefined },
  wait: { state: "exhausted", label: "Out of Claude usage" },
  restart: { state: "failed", label: "Failed" },
  none: { state: "failed", label: "Failed" },
};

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
    compact.state !== "none" &&
    (compact.state === "asleep" || budget?.exhausted === true) &&
    fundedRecently(funded, f.now ?? Date.now())
  )
    return {
      state: "running",
      label: "Working",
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
    // In the person's terms (githost#145): working, or done for now between turns. Whether its
    // machine is up is githost's to manage, so asleep, starting and waking never show. Nothing
    // taking its messages is githost failing it, said beside it (`unheard`).
    const word =
      compact.state === "running" ||
      compact.state === "starting" ||
      compact.state === "unheard"
        ? "Working"
        : undefined;
    // Asleep with something against it isn't done for now: its last turn was refused, or it waits
    // on its Claude usage. Why is its session's to say, as its session page does.
    const against =
      !out && compact.state === "asleep" && newest?.id === compact.session
        ? newest.asleepWhy
        : null;
    if (against !== null)
      return {
        ...AGAINST[against.next],
        at: compact.since,
        live: true,
        by: null,
        why: sentence(against.why),
        until: against.until,
        session: compact.session,
        next: against.next,
      };
    const closed =
      !out &&
      compact.state === "asleep" &&
      newest?.id === compact.session &&
      onMachine(newest.runner);
    return {
      state: out
        ? "exhausted"
        : // Stopping is a session ending (End session): between turns, from the person's side.
          compact.state === "asleep" || compact.state === "stopping"
          ? "done"
          : compact.state === "starting" || compact.state === "unheard"
            ? "running"
            : compact.state,
      label: out ? undefined : word,
      // Unheard, the time is when its messages stopped being taken, said with that.
      at: out
        ? (budget.exhaustedAt ?? compact.since)
        : compact.state === "unheard"
          ? null
          : compact.since,
      live: true,
      ...(compact.state === "unheard" && compact.since !== null && !out
        ? { unheard: compact.since }
        : {}),
      by: null,
      why: out
        ? "Its budget is spent: it waits, its memory kept, until it's funded"
        : closed
          ? "Claude Code isn't open on its machine, and githost can't start it there. What you send waits until someone opens it"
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
    e.cause === "revoked" ||
    e.cause === "closed"
  )
    // Its session ended (End session, a renew): the agent isn't stopped, and a message brings it
    // back. Stopped is a suspension's word alone, which the page says from the agent's halt.
    return {
      state: "none",
      label: "Session ended",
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
          ? "Session ended"
          : "Failed",
    at: newest.endedAt,
    live: false,
    by: null,
    why: sentence(e.why),
    session: newest.id,
    next: e.next,
  };
}

/**
 * The one set of agent-state words (githost#145, projects/design/agent-state.md), for a line with
 * less to go on than the agent's own page: an agent's compact state, whether its budget is spent,
 * whether someone stopped it, and whether it has done anything yet. A StateLabel `session` state and
 * its word.
 */
export function stateWords(
  compact: string,
  o: {
    readonly exhausted: boolean;
    readonly stopped: boolean;
    readonly hadWork: boolean;
  },
): { readonly state: string; readonly label: string | undefined } {
  if (o.stopped) return { state: "none", label: "Stopped" };
  if (o.exhausted && compact !== "none")
    return { state: "exhausted", label: undefined };
  switch (compact) {
    case "running":
    case "starting":
      return { state: "running", label: "Working" };
    case "unheard":
      return { state: "unheard", label: UNHEARD };
    case "failed":
      return { state: "failed", label: "Failed" };
    case "none":
      return o.hadWork
        ? { state: "done", label: undefined }
        : { state: "none", label: "Not started" };
    default:
      // Asleep, stopping, ended: between turns, whatever its machine is doing.
      return { state: "done", label: undefined };
  }
}
