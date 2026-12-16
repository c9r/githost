// What holds a commit, by who can clear it, for removing a commit for good (program
// design/remove-commit.md). Together the two lists are what stays (reclaim's STAYING_QUERIES), no
// more and no less: a root in neither would keep a commit that nobody is told about.
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as ObjectsSql from "../objects/objects-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";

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

export { IN_THE_WAY, LETS_GO };
