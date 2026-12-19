// A branch rule in words, for the rules page (pages/[owner]/[repo]/rules). Imports only types, so
// node --test runs it as it is (test/rule-words.test.ts).
import type * as Protection from "@githost/repo/protection";

/** A rule as its page says it to anyone who reads the repository: what a change has to pass, a line each. */
export function ruleWords(rule: Protection.Rule): string[] {
  const out: string[] = [];
  const r = rule.reviews;
  if (rule.lock) out.push("The branch is locked: nothing can be pushed to it.");
  if (r !== null) {
    out.push(
      r.count === 0
        ? "Changes go through a pull request."
        : `Changes go through a pull request with ${r.count === 1 ? "1 approval" : `${String(r.count)} approvals`}.`,
    );
    if (r.count > 0 && r.dismissStale)
      out.push("A new push takes back the approvals given before it.");
    if (r.lastPush)
      out.push("Someone other than whoever pushed last has to approve.");
    if (r.codeOwners)
      out.push("The owners of the files changed have to approve.");
  }
  if (rule.conversationResolution)
    out.push("Every review conversation has to be resolved.");
  if (rule.checks !== null && rule.checks.contexts.length > 0) {
    out.push(
      rule.checks.strict
        ? "These checks have to pass, with the branch up to date:"
        : "These checks have to pass:",
    );
  }
  if (rule.linearHistory) out.push("History stays linear: no merge commits.");
  if (rule.mergeQueue !== null)
    out.push("Merges go through the merge queue, in order.");
  if (!rule.forcePushes) out.push("Force pushes are refused.");
  if (!rule.deletions) out.push("Deleting the branch is refused.");
  if (rule.blockCreations) out.push("Creating a branch it covers is refused.");
  return out;
}

/** The line of ruleWords that the rule's check names follow. */
export const beforeChecks = (line: string): boolean =>
  line.startsWith("These checks have to pass");
