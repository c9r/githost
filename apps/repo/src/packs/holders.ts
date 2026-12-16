// What holds a commit, by who can clear it, for removing a commit for good (program
// design/remove-commit.md). Together the two lists are what stays (reclaim's STAYING_QUERIES), no
// more and no less: a root in neither would keep a commit that nobody is told about.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as ObjectsSql from "../objects/objects-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import type { Blocker, Holder } from "./removal.ts";

/**
 * What's in the way of a removal, since only a person decides what becomes of it: branches and tags,
 * open pulls, the merge queue, open decisions and draft releases. Asked about first and alone, so
 * that all of it is known before anything is let go.
 */
const IN_THE_WAY: readonly string[] = [
  ...RefsSql.REF_ROOTS,
  ...PullsSql.OPEN_ROOTS,
  ...MergeQueueSql.ROOTS,
  ...DecisionsSql.ROOTS,
  ...ReleasesSql.ROOTS,
];

/**
 * What a removal may let go of, once an administrator confirms: kept tips, closed and merged pulls,
 * and objects made through the API that no ref has reached yet (which go in 7 days anyway).
 */
const LETS_GO: readonly string[] = [
  ...RefsSql.KEPT_ROOTS,
  ...PullsSql.DONE_ROOTS,
  ...ObjectsSql.ROOTS,
];

/**
 * What the roots `oids` are among LETS_GO (a `reaches` answer's `holding`, at most 500): each kept
 * tip, closed or merged pull and made object at one, by kind. A root that has gone since names
 * nothing. Three scans, no call.
 */
function named(sql: SqlStorage, oids: readonly string[]): Holder[] {
  if (oids.length === 0) return [];
  const json = JSON.stringify(oids);
  return [
    ...RefsSql.selectKeptAt(sql, json).map((k): Holder => ({
      kind: "kept",
      ...k,
    })),
    ...PullsSql.selectPullsAt(sql, json, "done").map((p): Holder => ({
      kind: "pull",
      ...p,
    })),
    ...ObjectsSql.selectMadeAt(sql, json).map((m): Holder => ({
      kind: "made",
      object: m.kind,
      oid: m.oid,
    })),
  ];
}

/** The roots IN_THE_WAY's other aspects keep, by the kind the page names them. */
const OTHERS: readonly (readonly [
  "merge-queue" | "decision" | "release",
  readonly string[],
])[] = [
  ["merge-queue", MergeQueueSql.ROOTS],
  ["decision", DecisionsSql.ROOTS],
  ["release", ReleasesSql.ROOTS],
];

/**
 * What of IN_THE_WAY is at the roots `oids` (a `reaches` answer's `holding`, at most 500): each
 * branch and tag by name, each open pull by number, and a merge queue entry's, an open decision's
 * or a draft release's by kind. One scan of each of IN_THE_WAY's tables.
 */
function inTheWay(sql: SqlStorage, oids: readonly string[]): Blocker[] {
  if (oids.length === 0) return [];
  const json = JSON.stringify(oids);
  const found: Blocker[] = [
    ...RefsSql.selectRefsAt(sql, json).map((r): Blocker => ({
      kind: "ref",
      ref: r.name,
      oid: r.oid,
    })),
    ...PullsSql.selectPullsAt(sql, json, "open").map((p): Blocker => ({
      kind: "pull",
      ...p,
    })),
  ];
  for (const [kind, queries] of OTHERS) {
    const at = new Set<string>();
    for (const query of queries)
      for (const { oid } of sql
        .exec<{ oid: string }>(
          `SELECT DISTINCT oid FROM (${query}) WHERE oid IN (SELECT value FROM json_each(?))`,
          json,
        )
        .toArray())
        at.add(oid);
    for (const oid of at) found.push({ kind, oid });
  }
  return found;
}

/** A blocker as a stop's reason names it. */
const nameOf = (b: Blocker): string =>
  b.kind === "ref"
    ? b.ref
    : b.kind === "pull"
      ? `pull request #${String(b.number)}`
      : b.kind === "merge-queue"
        ? "a merge queue entry"
        : b.kind === "decision"
          ? "an open decision"
          : "a draft release";

export { IN_THE_WAY, LETS_GO, inTheWay, named, nameOf };
