// A merge past its base's rule (Issues.Bypass), said the same way wherever the merge is read: the
// merge's REST answer, the MCP tool's, and the pull request's timeline.
import type * as Issues from "../issues/issues.ts";

/** The rule's parts about checks: said by the checks themselves. */
const CHECK_RULES: ReadonlySet<string> = new Set([
  "required_status_checks",
  "required_check_source",
]);

/**
 * What was skipped, each as a phrase: each required check that hadn't passed ("failing check
 * `test`"), then the rest of the rule by the merge box's reason ("merge queue required").
 */
function bypassParts(b: Issues.Bypass): string[] {
  return [
    ...b.checks.map(
      (c) =>
        (c.state === "failure"
          ? "failing"
          : c.state === "pending"
            ? "pending"
            : "reported, not run,") +
        " check `" +
        c.context +
        "`",
    ),
    ...b.skipped
      .filter((s) => b.checks.length === 0 || !CHECK_RULES.has(s.rule))
      .map((s) => s.reason),
  ];
}

/**
 * A merge past its base's rule, in words: "bypassing the rule on `main`: failing check `test`,
 * merge queue required".
 */
function bypassWords(b: Issues.Bypass): string {
  return (
    "bypassing the rule" +
    (b.pattern === null ? "" : " on `" + b.pattern + "`") +
    ": " +
    bypassParts(b).join(", ")
  );
}

export { bypassParts, bypassWords };
