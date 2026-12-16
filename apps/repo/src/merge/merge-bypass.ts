// A merge past its base's rule (Issues.Bypass), said the same way wherever the merge is read: the
// merge's REST answer, the MCP tool's, and the pull request's page.
import type * as Issues from "../issues/issues.ts";

/**
 * A merge past its base's rule, in words: "bypassing the rule on `main` (checks failing, merge queue
 * required): failing check `test`".
 */
function bypassWords(b: Issues.Bypass): string {
  const checks = b.checks.map(
    (c) =>
      (c.state === "failure"
        ? "failing"
        : c.state === "pending"
          ? "pending"
          : "reported, not run,") +
      " check `" +
      c.context +
      "`",
  );
  return (
    "bypassing the rule" +
    (b.pattern === null ? "" : " on `" + b.pattern + "`") +
    " (" +
    b.skipped.map((s) => s.reason).join(", ") +
    ")" +
    (checks.length === 0 ? "" : ": " + checks.join(", "))
  );
}

export { bypassWords };
