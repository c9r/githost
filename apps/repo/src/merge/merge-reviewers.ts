// Which of a pull's reviewers may write here now, asked of the repository's Tenant as a merge is
// judged (1 subrequest; none when the base's rule asks for no reviews, or nobody gave a verdict).
// The gate counts a verdict only if its giver could write when they gave it (PullsSql.COUNTS) and
// still can: someone taken off a repository approves nothing there, and holds nothing back.
import { HttpError } from "@githost/lib/http-error";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { rank } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import * as Reach from "../tenant/reach/reach.ts";
import * as MergeOps from "./merge-ops.ts";
import type * as Merge from "./merge.ts";

/**
 * Each reviewer whose verdict could count on pull `number`, and whether they may write here now, by
 * the rule can() judges them by: an agent's is the lowest over it and the chain it reviewed with. At
 * most Reach.MAX_ROLES_ACCOUNTS of them, who asks for changes first; the gate takes one left out as
 * not known to write. Throws when the Tenant doesn't answer, so what would have merged waits.
 */
async function reviewersNow(
  access: Repo.ContextAccess,
  number: number,
): Promise<Merge.Reviewers> {
  const { sql, entity, ports } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined) return new Map();
  if ((MergeOps.ruleFor(sql, pull.baseRef)?.rule.reviews ?? null) === null)
    return new Map();
  const verdicts = PullsSql.selectVerdicts(sql, number);
  const asked = [
    ...verdicts.filter((v) => v.state === "CHANGES_REQUESTED"),
    ...verdicts.filter((v) => v.state === "APPROVED"),
  ].slice(0, Reach.MAX_ROLES_ACCOUNTS);
  if (asked.length === 0) return new Map();
  const { roles } = await ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts: asked.map((v) => v.authorId),
    judged: true,
    chains: asked
      .filter((v) => v.authorChain.length > 0)
      .map((v) => ({ accountId: v.authorId, chain: v.authorChain })),
  });
  const writers = new Set(
    roles.filter((r) => rank(r.role) >= rank("write")).map((r) => r.accountId),
  );
  return new Map(asked.map((v) => [v.authorId, writers.has(v.authorId)]));
}

/** reviewersNow for a merge: a Tenant that doesn't answer is a 503 that says what it waits for. */
async function reviewersToMerge(
  access: Repo.ContextAccess,
  number: number,
): Promise<Merge.Reviewers> {
  try {
    return await reviewersNow(access, number);
  } catch (error) {
    console.warn(
      `merge: pull ${String(number)} waits: its reviewers' access can't be read: ${String(error)}`,
    );
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "githost can't check right now that this pull request's reviewers still have write access, so it hasn't merged: try again in a moment",
    });
  }
}

/** reviewersNow for a page: null when the Tenant doesn't answer, and the gate says it's checking. */
async function reviewersToShow(
  access: Repo.ContextAccess,
  number: number,
): Promise<Merge.Reviewers | null> {
  try {
    return await reviewersNow(access, number);
  } catch (error) {
    console.warn(
      `merge box: pull ${String(number)}: its reviewers' access can't be read: ${String(error)}`,
    );
    return null;
  }
}

export { reviewersToMerge, reviewersToShow };
