// The landed aspect's write, from the Repo streams' `repo/landed`, and its read for Home.
import { HttpError } from "@githost/lib/http-error";
import * as EventPermissions from "../../events/event-permissions.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import type * as Directory from "../directory/directory.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as Landed from "./landed.ts";
import * as LandedSql from "./landed-sql.ts";

const quarterOf = (at: number): number => Math.floor(at / Landed.QUARTER_MS);

/** A row's counts, `{"<quarter hour>": landings}`; empty for none, or for one that doesn't parse. */
function countsOf(stored: string | undefined): [number, number][] {
  const counts: unknown = stored === undefined ? null : JSON.parse(stored);
  if (typeof counts !== "object" || counts === null) return [];
  return Object.entries(counts).flatMap(([quarter, n]): [number, number][] =>
    typeof n === "number" ? [[Number(quarter), n]] : [],
  );
}

/** Stored counts with one more at `quarter`, without those before `oldest`. */
function plusOne(
  stored: string | undefined,
  quarter: number,
  oldest: number,
): string {
  const counts = new Map(countsOf(stored).filter(([q]) => q >= oldest));
  counts.set(quarter, (counts.get(quarter) ?? 0) + 1);
  return JSON.stringify(Object.fromEntries(counts));
}

/** `repo/landed`: one landing, counted in the quarter hour it happened, for its outcome and its repository. */
function landed(
  context: Tenant.Context,
  repoId: number,
  outcome: Landed.Outcome,
  at: number,
  now: number,
): void {
  const { sql } = context;
  const oldest = quarterOf(now - Landed.KEEP_MS);
  const add = (stored: string | undefined): string =>
    plusOne(stored, quarterOf(at), oldest);
  LandedSql.putOutcome(
    sql,
    repoId,
    outcome,
    at,
    add(LandedSql.selectOutcome(sql, repoId, outcome)),
  );
  LandedSql.putRepo(sql, repoId, at, add(LandedSql.selectRepo(sql, repoId)));
}

/** A row's counts since `from`, added into `into` by when each quarter started. */
function addUp(into: Map<number, number>, stored: string, from: number): void {
  for (const [quarter, n] of countsOf(stored)) {
    const at = quarter * Landed.QUARTER_MS;
    if (at >= from) into.set(at, (into.get(at) ?? 0) + n);
  }
}

const quartersOf = (counts: ReadonlyMap<number, number>): Landed.Quarters =>
  [...counts].sort(([a], [b]) => a - b);

/**
 * `GET /landed`: the last seven days' outcomes on repositories the reader reads, the newest landing
 * first, and every landing there. A credential without `contents`, `issues` and `pull_requests` is
 * refused, since a count without some of them would read as the whole.
 */
function read(
  context: Tenant.Context,
  reader: Directory.Reader,
  now: number,
): Landed.Answer {
  const [lacks] = (["contents", "issues", "pull_requests"] as const).filter(
    (p) => EventPermissions.missing(reader).has(p),
  );
  if (lacks !== undefined)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "what landed needs this credential to read " + lacks,
    });
  const { sql } = context;
  const from = quarterOf(now - Landed.ANSWER_MS) * Landed.QUARTER_MS;
  const newest = LandedSql.selectNewest(sql, from, Landed.MAX_SCAN + 1);
  const repos = LandedSql.selectRepos(sql, Landed.MAX_REPOS + 1);
  const granted = DirectoryOps.readerGrants(reader, now);
  const seen = new Set(
    LandedSql.selectRanks(sql, DirectoryOps.readerRank(reader), [
      ...new Set([...newest, ...repos].map((r) => r.repoId)),
    ])
      .filter((r) => DirectoryOps.readerSees(r, granted))
      .map((r) => r.repoId),
  );
  const outcomes: Landed.Item[] = [];
  let left = newest.length > Landed.MAX_SCAN;
  for (const row of newest.slice(0, Landed.MAX_SCAN)) {
    if (!seen.has(row.repoId)) continue;
    if (outcomes.length === Landed.MAX_OUTCOMES) {
      left = true;
      break;
    }
    const entry =
      row.kind === "push"
        ? undefined
        : ReviewsSql.selectTitle(sql, row.repoId, row.number);
    // Deleted since: its title went with it, and its landings stay in the total.
    if (row.kind !== "push" && entry === undefined) continue;
    const counts = new Map<number, number>();
    addUp(counts, row.quarters, from);
    outcomes.push({
      repoId: row.repoId,
      kind: row.kind,
      number: row.number,
      pull: row.pull,
      title: entry?.title ?? null,
      open: row.kind === "issue" && entry?.state === "open",
      lastAt: row.lastAt,
      quarters: quartersOf(counts),
    });
  }
  const total = new Map<number, number>();
  for (const r of repos.slice(0, Landed.MAX_REPOS))
    if (seen.has(r.repoId)) addUp(total, r.quarters, from);
  return {
    asOf: now,
    from,
    outcomes,
    more: left,
    total: quartersOf(total),
    partial:
      repos.length > Landed.MAX_REPOS || LandedSql.fillBefore(sql) !== null,
  };
}

export { landed, read };
