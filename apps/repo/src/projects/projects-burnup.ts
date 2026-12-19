// GitHub's burn-up (Insights' default chart): how many of a Project's items are open, completed, not
// planned or closed, at the end of each day (or week) of a range. Pure: it walks back from what each
// item is now through the changes kept since the range began (projects-sql.ts selectStates).
import type { StateRow } from "./projects-sql.ts";
import * as Projects from "./projects.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const DAYS: Readonly<Record<Exclude<Projects.BurnupRange, "max">, number>> = {
  "2w": 14,
  "1m": 30,
  "3m": 90,
};

/** Where a range begins: for everything, the oldest item's add (`now` when there's none). */
function rangeFrom(
  range: Projects.BurnupRange,
  items: readonly Projects.ItemVal[],
  now: number,
): number {
  if (range !== "max") return now - DAYS[range] * DAY;
  let from = now;
  for (const i of items) if (i.createdAt < from) from = i.createdAt;
  return from;
}

interface BurnupInput {
  /** The items counted: live, readable to the caller, and kept by the filter. */
  readonly items: readonly Projects.ItemVal[];
  /** The changes after `from`, newest first (selectStates): any item's, the rest skipped. */
  readonly states: readonly StateRow[];
  readonly from: number;
  readonly to: number;
}

type Counts = Record<Projects.ItemState, number>;

const zero = (): Counts => ({
  open: 0,
  completed: 0,
  not_planned: 0,
  closed: 0,
});

/**
 * One point a day from `from` to `to` (a week past BURNUP_DAILY_DAYS), the last at `to`. Each item
 * walks back from its state now: a change after `from` undoes to the state it left, and an add (`was`
 * null) to not being there. What it was then is counted at `from`, and each change from its time on.
 * An item with no change kept but added after `from` (before its history began) counts from its add.
 */
function burnupPoints(input: BurnupInput): {
  readonly step: "day" | "week";
  readonly points: Projects.BurnupPoint[];
} {
  const { from, to } = input;
  const byItem = new Map<number, StateRow[]>();
  for (const r of input.states) {
    const rows = byItem.get(r.item_id);
    if (rows === undefined) byItem.set(r.item_id, [r]);
    else rows.push(r);
  }
  const start = zero();
  const deltas: {
    at: number;
    add: Projects.ItemState | null;
    drop: Projects.ItemState | null;
  }[] = [];
  for (const i of input.items) {
    if (i.content.type === "Redacted") continue;
    let now: Projects.ItemState | null = Projects.itemStateOf(i.content);
    const rows = byItem.get(i.itemId) ?? [];
    for (const r of rows) {
      // Newest first: before this change the item was `r.was` (null: not yet added).
      if (r.at <= from) break;
      deltas.push({ at: r.at, add: now, drop: r.was });
      now = r.was;
    }
    if (rows.length === 0 && i.createdAt > from) {
      deltas.push({ at: i.createdAt, add: now, drop: null });
      now = null;
    }
    if (now !== null) start[now] += 1;
  }
  deltas.sort((a, b) => a.at - b.at);
  const step = to - from > Projects.BURNUP_DAILY_DAYS * DAY ? "week" : "day";
  const every = step === "week" ? WEEK : DAY;
  const n = Math.max(0, Math.floor((to - from) / every));
  const counts = start;
  const points: Projects.BurnupPoint[] = [];
  let d = 0;
  for (let k = n; k >= 0; k -= 1) {
    const at = to - k * every;
    for (; d < deltas.length && (deltas[d]?.at ?? Infinity) <= at; d += 1) {
      const change = deltas[d];
      if (change === undefined) break;
      if (change.add !== null) counts[change.add] += 1;
      if (change.drop !== null) counts[change.drop] -= 1;
    }
    points.push({
      at,
      open: counts.open,
      completed: counts.completed,
      notPlanned: counts.not_planned,
      closed: counts.closed,
    });
  }
  return { step, points };
}

export type { BurnupInput };
export { rangeFrom, burnupPoints, DAY };
