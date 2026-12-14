// A pull request's mergeability and size, kept current on write (docs/API.md, the review index).
// Its head moving is checked by the collab consumer's head check (pulls/consumer.ts headCheck). Its
// base moving, or the pull request being retargeted, is checked here: the Repo DO emits one
// `collab.mergeable` step, which the collab queue's consumer applies one envelope per invocation:
// - `page`: the next MERGEABLE_PAGE open pull requests into the base, by number, each one `pull`
//   step, and the page after them as one more `page` step (Repo DO 1);
// - `pull`: one pull request against its base's tip (Repo DO 1, engine 1, Repo DO 1 = 3).
// - `auto`: the next AUTO_MERGE_SCAN pull requests set to auto-merge that a change touches, each
//   reconsidered (pulls/automerge.ts autoMergeDueWhere), and the rest as one more `auto` step;
// - `head`: the next 20 open pull requests whose head is a commit whose checks changed, each
//   refreshed and reconsidered (pulls/store.ts headChecksChanged), and the rest as one more step.
// So no invocation grows with the number of pull requests a base has; the queue carries the pages.
import type { SqlStorage } from "@cloudflare/workers-types";
import { actorOf, emit as emitRaw, type EventActor } from "../events/emit";
import type { Actor } from "../repo";
import { ZERO_ID } from "../wire";

/** Pull requests one `page` step queues a check for. */
export const MERGEABLE_PAGE = 25;

/** The event type of a step (internal: kept out of feeds, events/feed.ts NOT_IN_FEED). */
export const MERGEABLE = "collab.mergeable";

export type MergeableStep =
  /** Open pull requests into `base` numbered above `after`, while the base is still at `tip`. */
  | { op: "page"; base: string; tip: string; after: number }
  /** Pull request `number`, against its base's tip now. */
  | { op: "pull"; number: number }
  /** Pull requests set to auto-merge that `where` touches, numbered above `after`. */
  | {
      op: "auto";
      where: "all" | { target: string } | { head: string };
      after: number;
    }
  /** Open pull requests whose head is `sha`, numbered above `after`: its checks changed. */
  | { op: "head"; sha: string; after: number };

function emitStep(
  sql: SqlStorage,
  a: Pick<Actor, "name" | "kind" | "id">,
  step: MergeableStep,
  now: number,
): void {
  emitActorStep(sql, actorOf(a.name, a.kind, a.id ?? null), step, now);
}

/** Queue one step as `actor` (a continuation's: whoever's change it pages, or githost's own). */
export function emitActorStep(
  sql: SqlStorage,
  actor: EventActor,
  step: MergeableStep,
  now: number,
): void {
  emitRaw(sql, {
    type: MERGEABLE,
    action: step.op,
    actor,
    payload: step,
    at: now,
  });
}

/**
 * `base` moved to `tip`: if open pull requests target it, queue the first page of their checks
 * (one event, one indexed read). A deleted base has nothing to check against.
 */
export function baseMoved(
  sql: SqlStorage,
  a: Actor,
  base: string,
  tip: string,
  now: number,
): void {
  if (tip === ZERO_ID || !base.startsWith("refs/heads/")) return;
  const any = sql
    .exec<{ id: number }>(
      "SELECT id FROM reviews WHERE target = ? AND state NOT IN ('merged', 'closed') LIMIT 1",
      base,
    )
    .toArray();
  if (any.length > 0)
    emitStep(sql, a, { op: "page", base, tip, after: 0 }, now);
}

/** Pull request `n` has a new base: check it against that base. */
export function retargeted(
  sql: SqlStorage,
  a: Actor,
  n: number,
  now: number,
): void {
  emitStep(sql, a, { op: "pull", number: n }, now);
}

/**
 * A `page` step: one `pull` step for each of the next MERGEABLE_PAGE open pull requests into
 * `base` above `after`, and a `page` step for the rest. Nothing when the base has moved on since
 * (its newer move queued its own pages). Returns how many pull requests it queued.
 */
export function mergeablePage(
  sql: SqlStorage,
  a: Pick<Actor, "name" | "kind" | "id">,
  step: Extract<MergeableStep, { op: "page" }>,
  now: number,
): number {
  const cur =
    sql
      .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", step.base)
      .toArray()[0]?.oid ?? ZERO_ID;
  if (cur !== step.tip) return 0;
  const ids = sql
    .exec<{ id: number }>(
      "SELECT id FROM reviews WHERE target = ? AND state NOT IN ('merged', 'closed') AND id > ? ORDER BY id LIMIT ?",
      step.base,
      step.after,
      MERGEABLE_PAGE + 1,
    )
    .toArray()
    .map((r) => r.id);
  const page = ids.slice(0, MERGEABLE_PAGE);
  for (const n of page) emitStep(sql, a, { op: "pull", number: n }, now);
  const last = page.at(-1);
  if (ids.length > MERGEABLE_PAGE && last !== undefined)
    emitStep(sql, a, { ...step, after: last }, now);
  return page.length;
}
