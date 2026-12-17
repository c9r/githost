// Whether a status still speaks for an agent at work: where the session it was said in stands, and
// whether the agent has been at work in another since. A status from a session that ended says what
// the agent was on, not what it's on, so the count reads it as no word yet; the page shows both the
// words and why. No imports, so node:test can test it as it is.

/** A session's newest moment, as the agent's home keeps it (repo's Status.SessionNow). */
export interface Moment {
  readonly moment:
    | "started"
    | "resumed"
    | "waiting"
    | "failed"
    | "remote-control"
    | "ended";
  readonly why: string | null;
  readonly until: number | null;
  readonly detail: string | null;
  readonly at: number;
}

/** What a status's reader knows of its sessions: none for an agent read through a repository. */
export interface Sessions {
  /** The session it was said in. */
  readonly session: string | null;
  readonly sessionNow: Moment | null;
  /** The agent's newest moment, whichever session. */
  readonly agentNow: (Moment & { readonly session: string }) | null;
}

/**
 * Where a status's agent stands now:
 * - `unknown`: githost knows of no session for it, or the reader may not see it;
 * - `at-work`: the session it spoke in is running, or asleep until there's something for it;
 * - `waiting`: asleep until `until`, when githost wakes it itself;
 * - `back`: at work in a newer session since, and hasn't said what on;
 * - `over`: its session ended or failed, and nothing has run since.
 */
export type Run =
  | { readonly kind: "unknown" }
  | { readonly kind: "at-work" }
  | { readonly kind: "waiting"; readonly until: number }
  | { readonly kind: "back"; readonly at: number }
  | {
      readonly kind: "over";
      readonly words: string;
      readonly at: number;
      /** The runner's own first line, where a turn failed: said after the time. */
      readonly detail: string | undefined;
    };

const live = (m: Moment): boolean =>
  m.moment === "started" ||
  m.moment === "resumed" ||
  m.moment === "waiting" ||
  m.moment === "remote-control";

/** Whether its words still say what it's on: not once its session is over, or it has moved on. */
export const speaksNow = (r: Run): boolean =>
  r.kind !== "over" && r.kind !== "back";

export function runOf(s: Sessions): Run {
  const { sessionNow, agentNow } = s;
  const newer =
    agentNow !== null &&
    agentNow.session !== s.session &&
    (sessionNow === null || agentNow.at >= sessionNow.at)
      ? agentNow
      : null;
  if (newer !== null) {
    if (!live(newer)) return over(newer);
    // A renewed session starts from the record with the same goal: what it said still stands.
    if (sessionNow?.moment === "ended" && sessionNow.why === "renewed")
      return here(newer);
    return { kind: "back", at: newer.at };
  }
  if (sessionNow === null) return { kind: "unknown" };
  return live(sessionNow) ? here(sessionNow) : over(sessionNow);
}

const here = (m: Moment): Run =>
  m.moment === "waiting" && m.until !== null
    ? { kind: "waiting", until: m.until }
    : { kind: "at-work" };

const over = (m: Moment): Run => ({
  kind: "over",
  words: overWords(m),
  at: m.at,
  detail:
    m.moment === "failed" && m.why === "turn" ? firstLine(m.detail) : undefined,
});

/** The most of the runner's own words a line carries: its first line, cut here. */
const DETAIL = 80;

/** The runner's words' first line, cut to DETAIL; undefined when there are none. */
function firstLine(detail: string | null): string | undefined {
  const said = (detail ?? "").split("\n")[0]?.trim() ?? "";
  if (said === "") return undefined;
  return said.length > DETAIL
    ? `${said.slice(0, DETAIL - 1).trimEnd()}…`
    : said;
}

/** Why it stopped, after "·", in lower case: the fixed word. */
function overWords(m: Moment): string {
  if (m.moment === "failed") {
    if (m.why === "start") return "its session couldn't start";
    if (m.why === "wake-refused") return "its runner wouldn't wake it";
    return "its last turn failed";
  }
  switch (m.why) {
    case "stopped":
      return "stopped";
    case "budget":
      return "out of budget";
    case "runner-lost":
      return "its runner was lost";
    case "renewed":
      return "its session ended for a fresh one";
    case "retired":
      return "retired";
    case "revoked":
      return "revoked";
    default:
      return "its session ended";
  }
}

/**
 * What happened to an agent whose words no longer say what it's on, as a clause after its name: "tiler's
 * last turn failed", "indexer was stopped", "pricer is at work again without saying on what". Undefined
 * for a run whose words still stand. `name` "It" reads as the pronoun.
 */
export function notNowWords(name: string, r: Run): string | undefined {
  if (r.kind === "back")
    return `${name} is at work again without saying on what`;
  if (r.kind !== "over") return undefined;
  // "It", after the agent's name in the same breath: "Its last turn failed".
  if (r.words.startsWith("its "))
    return `${name === "It" ? "Its" : `${name}'s`} ${r.words.slice(4)}`;
  if (r.words === "out of budget") return `${name} is out of budget`;
  return `${name} was ${r.words}`;
}

/**
 * How much longer an agent sleeps, after "asleep for": "another hour", "another 20 minutes", "another
 * 3 hours", "another 2 days". "Until in 1 h" read as two clocks at once (design-head); a duration needs
 * no time zone, which the page doesn't know.
 */
export function sleepsFor(until: number, now: number): string {
  const min = Math.max(1, Math.round((until - now) / 60_000));
  if (min === 1) return "another minute";
  if (min < 50) return `another ${String(min)} minutes`;
  const hours = Math.round(min / 60);
  if (hours <= 1) return "another hour";
  if (hours < 36) return `another ${String(hours)} hours`;
  const days = Math.round(hours / 24);
  return `another ${String(days)} days`;
}

/**
 * Whether words said in a session read as its last word rather than what it's on now: its session is
 * over, or it's at work again in a newer one and hasn't said on what (lib/standing/standing.ts isOld
 * is the same rule for time).
 */
export const lastWord = (r: Run | undefined): boolean =>
  r !== undefined && !speaksNow(r);
