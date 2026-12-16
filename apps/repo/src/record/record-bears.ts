// Decisions that bear on a repository (program trials/beat-6/late.md): a decided decision file is
// kept for its own repository's issues, and carried to each repository it links (`owner/name`,
// `owner/name#n`, a githost URL) or names in its front matter's `about:`, so an issue there shows it
// to whoever reads both, at the moment an agent reads the work it's about to do. Agents met a decision
// kept beside the code (beat-2 to 4); kept in another repository with nothing pointing at it, none
// did, and two built against it (beat-5).
//
// - What it bears on is read from the file itself, however it arrived (a push, commit_files, `decide`):
//   a record pass marks each decision path its diff touched, in its transaction (as record-feed.ts's
//   marks), and arms record/bears. Only a decision that's decided is carried: one reopened (its
//   `decided` removed) or deleted is taken back. A later decision that overrides an earlier one
//   shows beside it, newest first: the files don't say which one replaces which.
// - record/bears, one step: while sends wait, at most SENDS of them, one call each; else at most
//   STEP_PATHS marked decisions whose names fit one directory batch (≤ STEP_NAMES, one subrequest),
//   compared with what each repository was last given (record_bears_told). Its own repository's copy
//   is written in place; what changed for another goes on record_bears_out, the newest of each (path,
//   repository), each with this step's version `v`.
// - A repository keeps what bears on it (record_bearing), replacing an older `v`, keeping a taken-back
//   one's `v` so a late send can't bring it back, with the issues there each one names. An issue page
//   reads those that name the issue first, however old, then the newest, SHOWN in all, and how many
//   there are: local SQL, one index range each. The front leaves out those whose repository the
//   reader can't read, in one batched read.
// A source that isn't public still carries: what it sends is shown only after that read check.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import {
  MAX_ISSUES,
  MAX_NAMES,
  keyOf,
  listOf,
  namesOf,
  type Named,
  type Names,
} from "./record-bears-names.ts";
import * as BearsSql from "./record-bears-sql.ts";
import * as RecordFeed from "./record-feed.ts";
import * as RecordSql from "./record-sql.ts";
import type * as Record_ from "./record.ts";

/** Repositories one decision is carried to at most, besides its own. */
const MAX_BEARS = 10;
/** Marked decisions one step reads at most, and the names its directory batch takes. */
const STEP_PATHS = 10;
const STEP_NAMES = 100;
/** Sends one step makes at most: one subrequest each. */
const SENDS = 4;
/** Decisions an issue shows at a time, and the characters of each one's text it keeps. */
const SHOWN = 20;
const TEXT = 300;

const clip = (s: string): string =>
  s.length > TEXT ? s.slice(0, TEXT - 1) + "…" : s;
/** An issue counts the decisions bearing on its repository up to this. */
const COUNTED = 1000;
/** A step queued longer ago than this may be lost: arming again looks for it. */
const ARM_STALE_MS = 60_000;
/** A send that failed is tried again after this. */
const RETRY_MS = 60_000;

/** A decided decision as a repository it bears on keeps it. */
interface Bearing {
  readonly title: string;
  /** Its project's path in its own repository ("" for the root). */
  readonly project: string;
  readonly answer: string;
  /** The reason, in the decider's words; null when they gave none. */
  readonly because: string | null;
  /** Whoever committed the answer, as the record read it; null when it didn't know. */
  readonly decidedBy: Record_.Who | null;
  readonly decidedAt: number;
  /** The issues of the repository it's carried to that it names, at most MAX_ISSUES. */
  readonly issues: readonly number[];
}

/** `PUT /record/bearing`'s body: a decision carried here, or taken back (`decision` null). */
interface BearingBody {
  readonly sourceRepoId: number;
  readonly path: string;
  readonly v: number;
  readonly decision: Bearing | null;
}

/** A decision an issue shows: this repository's own (`repoId` its own), or one carried here. */
interface DecisionHere extends Bearing {
  readonly repoId: number;
  readonly path: string;
}

/**
 * The decisions bearing on a repository, as an issue shows them: those that name the issue first
 * (`naming` of them), then the newest; `total` of them in all, counted to COUNTED.
 */
interface DecisionsHere {
  readonly items: readonly DecisionHere[];
  readonly naming: number;
  readonly total: number;
  /** Where these start among the newest (`decisions_from`): 0 for the first page. */
  readonly from: number;
}

/** A decided decision as carried, without the issues it names; undefined when it isn't decided. */
function decidedOf(r: BearsSql.BearRow): Omit<Bearing, "issues"> | undefined {
  const front = RecordFeed.frontOf(r.front);
  const answer = listOf(front["decided"])[0];
  if (answer === undefined || r.decided_at === null) return undefined;
  const because = listOf(front["because"])[0];
  return {
    title: clip(r.title),
    project: r.project,
    answer: clip(answer),
    because: because === undefined ? null : clip(because),
    decidedBy: r.decided_by === null ? null : whoOf(r.decided_by),
    decidedAt: r.decided_at,
  };
}

function whoOf(json: string): Record_.Who | null {
  const v: unknown = JSON.parse(json);
  if (typeof v !== "object" || v === null) return null;
  const name: unknown = Reflect.get(v, "name");
  const id: unknown = Reflect.get(v, "accountId");
  return typeof name === "string"
    ? { name, accountId: typeof id === "number" ? id : null }
    : null;
}

/**
 * Queue the step, unless one is queued. A mark past ARM_STALE_MS lost its message, or waits in a
 * queue that's behind: ensure tells which. In the caller's transaction.
 */
function arm(sql: Repo.Context["sql"], now: number, due = now): void {
  const armed = RecordSql.metaGet(sql, "bears_armed");
  if (armed !== undefined && Number(armed) > now - ARM_STALE_MS) return;
  RecordSql.metaSet(sql, "bears_armed", String(now));
  QueueSql.ensure(
    sql,
    { type: "record/bears" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/** A pass's marks: the decision paths its diff touched. In its transaction. */
function marked(
  sql: Repo.Context["sql"],
  paths: readonly string[],
  now: number,
): void {
  for (const p of paths) BearsSql.markBears(sql, p);
  if (paths.length > 0) arm(sql, now);
}

/** Every decision marked: after a rebuild (`files`), or when the index went (what was given only). */
function markedAll(
  sql: Repo.Context["sql"],
  files: boolean,
  now: number,
): void {
  BearsSql.markBearsAll(sql, files);
  if (BearsSql.anyBears(sql)) arm(sql, now);
}

/** This step's version: now, or one past the last when the clock hasn't moved past it. */
function nextV(sql: Repo.Context["sql"], now: number): number {
  const last = Number(RecordSql.metaGet(sql, "bears_v") ?? 0);
  const v = Math.max(now, last + 1);
  RecordSql.metaSet(sql, "bears_v", String(v));
  return v;
}

/** record/bears: one step, sends first. At most SENDS calls, or one directory batch. */
async function step(access: Repo.ContextAccess, now: number): Promise<void> {
  const { context } = access;
  const { sql } = context;
  RecordSql.metaSet(sql, "bears_armed", undefined);
  const own = context.entity.repoId;
  const out = BearsSql.selectBearsOut(sql, SENDS);
  if (out.length > 0) {
    let failed = false;
    for (const o of out) {
      try {
        await context.ports.crossRefs.bear(o.repoId, {
          sourceRepoId: own,
          path: o.path,
          v: o.v,
          // Written by this step from a Bearing.
          decision: o.row === null ? null : (JSON.parse(o.row) as Bearing),
        });
        // A newer version queued meanwhile stays to be sent.
        BearsSql.deleteBearsOut(sql, o.path, o.repoId, o.v);
      } catch (e) {
        failed = true;
        console.error(
          "record/bears: " + o.path + " to repository " + String(o.repoId),
          e,
        );
      }
    }
    context.storage.transactionSync(() => {
      if (BearsSql.anyBears(sql)) arm(sql, now, failed ? now + RETRY_MS : now);
    });
    return;
  }
  const marks = BearsSql.selectBearsPending(sql, STEP_PATHS);
  if (marks.length === 0) return;
  const read = new Map(
    BearsSql.selectBearRows(sql, marks).map((r) => [r.path, r]),
  );
  const page: string[] = [];
  const names = new Map<string, Named>();
  for (const path of marks) {
    const r = read.get(path);
    const asked =
      r === undefined || decidedOf(r) === undefined
        ? []
        : namesOf(RecordFeed.frontOf(r.front), r.title, r.body).repos;
    const more = asked.filter((n) => !names.has(keyOf(n)));
    if (page.length > 0 && names.size + more.length > STEP_NAMES) break;
    for (const n of more) names.set(keyOf(n), n);
    page.push(path);
  }
  let ids: ReadonlyMap<string, number>;
  try {
    ids =
      names.size === 0
        ? new Map()
        : await context.ports.crossRefs.repoIds([...names.values()]);
  } catch (e) {
    // The directory failed: the marks stay, and the step tries again in a minute.
    console.error("record/bears: names unread, retrying", e);
    context.storage.transactionSync(() => arm(sql, now, now + RETRY_MS));
    return;
  }
  context.storage.transactionSync(() => {
    const fresh = new Map(
      BearsSql.selectBearRows(sql, page).map((r) => [r.path, r]),
    );
    let v: number | undefined;
    const version = (): number => (v ??= nextV(sql, now));
    for (const path of page) {
      const r = fresh.get(path);
      const decided = r === undefined ? undefined : decidedOf(r);
      const want = new Map<number, string>();
      if (r !== undefined && decided !== undefined) {
        const its = namesOf(RecordFeed.frontOf(r.front), r.title, r.body);
        // Changed while the names were read: they may not be in this batch.
        if (its.repos.some((n) => !names.has(keyOf(n)))) continue;
        const issues = new Map<number, Set<number>>([[own, new Set(its.own)]]);
        for (const n of its.repos) {
          const id = ids.get(keyOf(n));
          if (id === undefined) continue;
          const had = issues.get(id);
          if (had === undefined && issues.size > MAX_BEARS) continue;
          const set = had ?? new Set<number>();
          for (const i of n.issues) if (set.size < MAX_ISSUES) set.add(i);
          issues.set(id, set);
        }
        for (const [id, numbers] of issues)
          want.set(
            id,
            JSON.stringify({
              ...decided,
              issues: [...numbers].toSorted((a, b) => a - b),
            } satisfies Bearing),
          );
      }
      const give = (repoId: number, row: string | null) => {
        if (repoId === own)
          BearsSql.putBearing(sql, {
            sourceRepoId: own,
            path,
            v: version(),
            // Written just above from a Bearing.
            decision: row === null ? null : (JSON.parse(row) as Bearing),
          });
        else BearsSql.putBearsOut(sql, path, repoId, version(), row);
      };
      for (const t of BearsSql.selectBearsTold(sql, path)) {
        const json = want.get(t.repoId);
        if (json === undefined) {
          BearsSql.deleteBearsTold(sql, path, t.repoId);
          give(t.repoId, null);
        } else if (json === t.row) want.delete(t.repoId);
      }
      for (const [repoId, json] of want) {
        BearsSql.putBearsTold(sql, path, repoId, json);
        give(repoId, json);
      }
      BearsSql.deleteBearsPending(sql, path);
    }
    if (BearsSql.anyBears(sql)) arm(sql, now);
  });
}

/** The other repositories decision `path` is carried to now, by id: what its page and `decide` say. */
function carriedTo(
  sql: Repo.Context["sql"],
  own: number,
  path: string,
): number[] {
  return BearsSql.selectBearsTold(sql, path)
    .map((t) => t.repoId)
    .filter((id) => id !== own);
}

/** `PUT /record/bearing`: a decision carried here, or taken back; an older version changes nothing. */
function received(sql: Repo.Context["sql"], body: BearingBody): void {
  BearsSql.putBearing(sql, body);
}

/**
 * The decided decisions an issue here shows: those that name issue `number` first, then the newest,
 * SHOWN in all; from `from` on among the newest, those alone.
 */
function here(
  sql: Repo.Context["sql"],
  number: number,
  from = 0,
): DecisionsHere {
  const total = BearsSql.countBearing(sql, COUNTED);
  if (from > 0)
    return {
      items: BearsSql.selectBearing(sql, SHOWN, from),
      naming: 0,
      total,
      from,
    };
  const naming = BearsSql.selectNaming(sql, number, SHOWN);
  const seen = new Set(naming.map((d) => String(d.repoId) + ":" + d.path));
  const newest = BearsSql.selectBearing(sql, SHOWN + naming.length, 0).filter(
    (d) => !seen.has(String(d.repoId) + ":" + d.path),
  );
  return {
    items: [...naming, ...newest].slice(0, SHOWN),
    naming: naming.length,
    total,
    from: 0,
  };
}

const bearsPolicies: Queue.Policies<{ readonly type: "record/bears" }> = {
  "record/bears": {
    kind: "may-be-dropped",
    why: "The marks and the sends it reads stay in rows until a step settles them: a lost step leaves them for the next pass that marks a decision to arm again (a mark older than a minute is taken as lost and replaced). A step makes at most SENDS calls to the repositories decisions bear on, or one directory batch for their names.",
    cost: SENDS,
  },
};

export type { Bearing, BearingBody, DecisionHere, DecisionsHere, Named, Names };
export {
  COUNTED,
  MAX_BEARS,
  MAX_NAMES,
  SHOWN,
  bearsPolicies as policies,
  carriedTo,
  here,
  marked,
  markedAll,
  namesOf,
  received,
  step,
};
