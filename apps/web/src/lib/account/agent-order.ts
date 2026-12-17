// The groups of /agents, by what's happening (program projects/design/journeys, j3-agents):
// - **Ready for you:** something for the person, when they choose: a budget to fund, or a review
//   they were asked for (design-head on program#393).
// - **Working:** a live session, or words in the last day where no session was read (another
//   owner's agent); the newest word first.
// - **Asleep:** a session waiting for its next message.
// - **Not running:** no session.
// Within each, whoever was heard from last first. Revoked agents are out of the list; the page says
// how many.
import type { WorkRow } from "./at-work";
import type { ShownCompact } from "./people-index";

/** Words newer than this count as working where no session was read. */
export const FRESH_MS = 24 * 60 * 60 * 1000;

export interface Grouped {
  readonly ready: readonly WorkRow[];
  readonly working: readonly WorkRow[];
  readonly asleep: readonly WorkRow[];
  readonly idle: readonly WorkRow[];
  /** How many revoked agents were left out. */
  readonly revoked: number;
}

type Session = Pick<ShownCompact, "state"> | undefined;
type Group = "ready" | "working" | "asleep" | "idle";

/** Which group a row is in, by its session (where read) and its words. */
export function groupOf(r: WorkRow, session: Session, now: number): Group {
  const state = session?.state;
  // Something for the person: a budget to fund, or a review they were asked for (journey 5).
  if (state === "exhausted" || r.open.length > 0) return "ready";
  if (state === "asleep") return "asleep";
  if (state !== undefined && state !== "none") return "working";
  if (state === undefined && r.said !== null && now - r.said.at < FRESH_MS)
    return "working";
  return "idle";
}

/**
 * `rows` in the page's groups. `sessionOf` is each agent's session where it was read; `actAt` when
 * it last did something in a repository, where that was read.
 */
export function groupRows(
  rows: readonly WorkRow[],
  sessionOf: (name: string) => Session,
  actAt: (name: string) => number | undefined,
  now: number,
): Grouped {
  const heard = (r: WorkRow): number =>
    Math.max(r.said?.at ?? 0, actAt(r.agent.name) ?? 0);
  const kept = rows.filter((r) => r.agent.revoked !== true);
  // The most recently heard first; a stable sort keeps the rest as they came.
  const sorted = kept
    .map((r) => ({
      r,
      at: heard(r),
      g: groupOf(r, sessionOf(r.agent.name), now),
    }))
    .sort((a, b) => b.at - a.at);
  const of = (g: Group): WorkRow[] =>
    sorted.filter((x) => x.g === g).map((x) => x.r);
  return {
    ready: of("ready"),
    working: of("working"),
    asleep: of("asleep"),
    idle: of("idle"),
    revoked: rows.length - kept.length,
  };
}
