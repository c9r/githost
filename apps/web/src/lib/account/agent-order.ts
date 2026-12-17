// The order of /agents: by what's happening, not by what's open. Whoever said what it's on lately
// first, newest first; then agents with a live session that haven't said so lately; then the rest
// heard from in the last two days; and agents nothing has been heard from for longer, folded at the
// bottom. Something open for the viewer is a line on its row (components/AgentRow.astro), never the
// reason a row comes first. Revoked agents are out of the list; the page says how many.
import type { WorkRow } from "./at-work";
import type { ShownCompact } from "./people-index";

/** Words newer than this are what an agent is on now. */
export const FRESH_MS = 24 * 60 * 60 * 1000;
/** Nothing heard for longer than this, and no live session: idle, folded. */
export const IDLE_MS = 2 * 24 * 60 * 60 * 1000;

export interface Ordered {
  /** The rows shown open, in order. */
  readonly live: readonly WorkRow[];
  /** The idle rows, most recently heard first. */
  readonly idle: readonly WorkRow[];
  /** The latest anything was heard from an idle agent; undefined where none ever was. */
  readonly idleSince: number | undefined;
  /** How many revoked agents were left out. */
  readonly revoked: number;
}

/** A session that's there: starting, running, asleep, unheard or stopping. */
export const isLive = (
  session: Pick<ShownCompact, "state"> | undefined,
): boolean =>
  session !== undefined &&
  session.state !== "none" &&
  session.state !== "exhausted";

/**
 * `rows` in the page's order. `sessionOf` is each agent's session where it was read; `actAt` when
 * it last did something in a repository, where that was read.
 */
export function orderRows(
  rows: readonly WorkRow[],
  sessionOf: (name: string) => Pick<ShownCompact, "state"> | undefined,
  actAt: (name: string) => number | undefined,
  now: number,
): Ordered {
  const heard = (r: WorkRow): number | undefined => {
    const at = [r.said?.at, actAt(r.agent.name)].filter(
      (x): x is number => x !== undefined,
    );
    return at.length === 0 ? undefined : Math.max(...at);
  };
  const rank = (r: WorkRow): number => {
    if (r.said !== null && now - r.said.at < FRESH_MS) return 0;
    if (isLive(sessionOf(r.agent.name))) return 1;
    const h = heard(r);
    return h !== undefined && now - h < IDLE_MS ? 2 : 3;
  };
  const kept = rows.filter((r) => r.agent.revoked !== true);
  const ranked = kept
    .map((r) => ({ r, rank: rank(r), at: heard(r) ?? 0 }))
    // Within a group, the most recently heard first; a stable sort keeps the rest as they came.
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : b.at - a.at));
  const idle = ranked.filter((x) => x.rank === 3);
  const since = idle.flatMap((x) => (x.at > 0 ? [x.at] : []));
  return {
    live: ranked.filter((x) => x.rank < 3).map((x) => x.r),
    idle: idle.map((x) => x.r),
    idleSince: since.length === 0 ? undefined : Math.max(...since),
    revoked: rows.length - kept.length,
  };
}
