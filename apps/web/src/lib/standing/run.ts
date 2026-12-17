// Whether a status still speaks for an agent at work: where the session it was said in stands, and
// whether the agent has been at work in another since. A status from a session that ended says what
// the agent was on, not what it's on, so the count reads it as no word yet; the page shows both the
// words and why, in the one table's words (@githost/auth/ending, program#393).
import * as Ending from "@githost/auth/ending";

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
      /** Why, as a person reads it (Ending.why): "lost contact with its computer". */
      readonly words: string;
      /** The same thing as a fixed key, for grouping one cause over many agents. */
      readonly cause: Ending.Cause;
      /** The one act beside it. */
      readonly next: Ending.Next;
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

function over(m: Moment): Run {
  const e = Ending.momentEnding({
    moment: m.moment,
    why: m.why,
    until: m.until,
    detail: m.detail,
    by: null,
  });
  return {
    kind: "over",
    words: e?.why ?? "its session ended",
    cause: e?.cause ?? "ended",
    next: e?.next ?? "restart",
    at: m.at,
    detail:
      m.moment === "failed" && m.why === "turn"
        ? firstLine(m.detail)
        : undefined,
  };
}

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

/**
 * What happened to an agent whose words no longer say what it's on, as a clause after its name: "tiler's
 * last turn failed", "indexer was stopped", "pricer is at work again without saying on what". Undefined
 * for a run whose words still stand. `name` "It" reads as the pronoun.
 */
export function notNowWords(name: string, r: Run): string | undefined {
  if (r.kind === "back")
    return `${name} is at work again without saying on what`;
  if (r.kind !== "over") return undefined;
  return afterName(name, r.words);
}

/**
 * Ending's sentence after an agent's name: "tiler's last turn failed", "tiler was stopped",
 * "tiler is out of Claude usage", "tiler lost contact with its computer", or, for a sentence with a
 * subject of its own, "tiler: no machine was free to run it". `name` "It" reads as the pronoun.
 */
function afterName(name: string, words: string): string {
  // "It", after the agent's name in the same breath: "Its last turn failed".
  if (words.startsWith("its ") && !/^its \S+ (was|is) /.test(words))
    return `${name === "It" ? "Its" : `${name}'s`} ${words.slice(4)}`;
  if (/^(stopped|retired|ended)\b/.test(words)) return `${name} was ${words}`;
  if (/^out of /.test(words)) return `${name} is ${words}`;
  if (/^(lost|ran|couldn't|wasn't)\b/.test(words)) return `${name} ${words}`;
  return `${name}: ${words}`;
}
