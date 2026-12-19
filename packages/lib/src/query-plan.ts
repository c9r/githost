// What a statement's plan says it does without an index (MECHANISMS.md rule 4: every read is indexed
// and paged, and an ORDER BY comes from an index or is done in memory). The row meter asks SQLite for
// each statement's plan (`EXPLAIN QUERY PLAN`, in the object, against its real schema) and reads its
// detail lines here:
// - `sort`: a temporary b-tree for an ORDER BY. The sort's output is counted as rows read again, so
//   the statement is billed about twice what it reads.
// - `group`: the same for a GROUP BY or a DISTINCT.
// - `scan`: a table read whole, with no index (`SCAN t`). A table with a fixed handful of rows is
//   fine; its entry in the rows suite's list says so.

/** One thing a plan does without an index. */
type PlanKind = "sort" | "group" | "scan";

/** The kinds in the order they're named, so a statement's list reads the same every run. */
const KINDS: readonly PlanKind[] = ["sort", "group", "scan"];

/** Only these are explained: a statement that reads or writes rows, alone (never a script). */
const EXPLAINABLE = /^(?:SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE)\b/i;

/**
 * The statement to put `EXPLAIN QUERY PLAN` before, or undefined when it mustn't be explained: not a
 * read or write, or more than one statement (EXPLAIN covers the first, and the rest would run).
 */
function explainable(query: string): string | undefined {
  const text = query.trim().replace(/;\s*$/, "");
  return EXPLAINABLE.test(text) && !text.includes(";") ? text : undefined;
}

/** What `details` (the plan's `detail` column, in order) do without an index, each kind once. */
function planKinds(details: readonly string[]): PlanKind[] {
  // A subquery or CTE the plan builds is scanned by its own name: that's no table read whole.
  const built = new Set<string>();
  for (const d of details) {
    const m = /^(?:MATERIALIZE|CO-ROUTINE) (\S+)/.exec(d);
    if (m?.[1] !== undefined) built.add(m[1]);
  }
  const kinds = new Set<PlanKind>();
  for (const d of details) {
    if (
      /^USE TEMP B-TREE FOR (?:RIGHT PART OF |LAST TERM OF )?ORDER BY/.test(d)
    )
      kinds.add("sort");
    else if (/^USE TEMP B-TREE FOR (?:GROUP BY|DISTINCT)/.test(d))
      kinds.add("group");
    const scan = /^SCAN (\S+)$/.exec(d);
    if (scan?.[1] !== undefined && !built.has(scan[1])) kinds.add("scan");
  }
  return KINDS.filter((k) => kinds.has(k));
}

export type { PlanKind };
export { explainable, planKinds };
