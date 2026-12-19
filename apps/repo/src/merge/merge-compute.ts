// Mergeability from the engine, recorded: merge/compute's work (merge-actor.ts), and MergePath's
// when the gate it reads isn't for the pull's current head and base tip. The engine fails two ways
// (engine-port.ts): a refusal is an answer, recorded and shown; a transient failure throws, and
// nothing is recorded.
import * as Acts from "../acts/acts.ts";
import * as Overlap from "../overlap/overlap.ts";
import * as OverlapOps from "../overlap/overlap-ops.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import type { CodeActions } from "@githost/engine/contract";
import { codeGrant, grantWith } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { rank } from "../repo/actions.ts";
import { recorded } from "../repo/acting.ts";
import * as Reach from "../tenant/reach/reach.ts";
import * as MergeOps from "./merge-ops.ts";
import * as MergeSql from "./merge-sql.ts";
import * as MergeOwners from "./merge-owners.ts";
import type * as Merge from "./merge.ts";
import { MAX_CONFLICT_PATHS } from "./merge.ts";

type Mergeability = CodeActions["mergeability"]["answer"];

function methodOf(
  state: Mergeability["merge"],
  why: string,
): Merge.MethodState {
  if (state === undefined)
    return {
      state: "unavailable",
      reason: why,
      conflicts: [],
      conflictCount: 0,
    };
  return {
    state: state.state,
    reason: state.reason ?? null,
    conflicts: state.conflicts.slice(0, MAX_CONFLICT_PATHS),
    conflictCount: state.conflicts.length,
  };
}

/** A refusal (422: the merge base is too far) is recorded as every method unavailable, with why. */
function refusedMethods(message: string): Merge.Methods {
  const no: Merge.MethodState = {
    state: "unavailable",
    reason: message,
    conflicts: [],
    conflictCount: 0,
  };
  return { merge: no, squash: no, rebase: no };
}

/** The engine's owners resolved through the directory and the Tenant: at most 2 subrequests. */
async function ownersOf(
  context: Repo.Context,
  owners: Mergeability["owners"],
): Promise<Merge.Owners | null> {
  if (owners === undefined) return null;
  const names = MergeOwners.namesToResolve(owners);
  if (names === null) return MergeOwners.unresolvable(owners);
  if (names.length === 0)
    return MergeOwners.resolveOwners(
      owners,
      { owner: null, ids: new Map() },
      [],
    );
  const ownerId = context.entity.ownerId;
  const found = await context.ports.directory.codeOwners(ownerId, names);
  const slugs = MergeOwners.teamSlugs(names, found);
  if (slugs === null) return MergeOwners.unresolvable(owners);
  const teams =
    slugs.length === 0
      ? []
      : await context.ports.tenant.teamIds(ownerId, slugs);
  return MergeOwners.resolveOwners(owners, found, teams);
}

/**
 * Compute pull `number`'s mergeability now and record it: merge/compute's work, and MergePath's
 * when the gate it reads isn't for the current head and tip. At most 4 subrequests: a fork head's
 * loan (forks/lend), the engine, the directory, the Tenant's teams.
 */
async function computeNow(
  access: Repo.ContextAccess,
  number: number,
  borrowed?: readonly string[],
): Promise<void> {
  const { context } = access;
  const params = MergeOps.computeParams(access, number);
  if (params === null) return;
  const answer = await context.ports.engine.code<
    CodeActions["mergeability"]["answer"]
  >(
    borrowed === undefined
      ? await codeGrant(context, null, "code", number, [
          params.head,
          params.tip,
        ])
      : await grantWith(context, null, "code", borrowed),
    "mergeability",
    {
      ours: params.tip,
      theirs: params.head,
      owners: params.owners,
      size: true,
      // The pull request's paths against its base, for the overlap index: in this call, +0.
      paths: Overlap.REF_PATHS,
      // A fork's head not stored here: past the class's object limit the merge would refuse, so this answers its
      // 422 and the pull records every method refused with the reason.
      ...(params.carry ? { carry: true } : {}),
    },
  );
  if (!answer.ok) {
    MergeOps.recordCheck(
      access,
      number,
      {
        head: params.head,
        tip: params.tip,
        methods: refusedMethods(answer.message),
        owners: null,
        at: Date.now(),
      },
      null,
    );
    return;
  }
  const value = answer.value;
  const owners = params.owners ? await ownersOf(context, value.owners) : null;
  const why = "not computed";
  const recorded = MergeOps.recordCheck(
    access,
    number,
    {
      head: params.head,
      tip: params.tip,
      methods: {
        merge: methodOf(value.merge, why),
        squash: methodOf(value.squash, why),
        rebase: methodOf(value.rebase, why),
      },
      owners,
      base: value.size?.base ?? null,
      at: Date.now(),
    },
    value.size === undefined
      ? null
      : { ...value.size, commits: value.size.commits ?? null },
  );
  if (recorded && owners !== null)
    await askOwners(access, number, params.head, owners);
  const paths = value.paths;
  if (paths !== undefined)
    context.storage.transactionSync(() => {
      OverlapOps.measured(
        access,
        number,
        params.head,
        paths.paths,
        paths.truncated,
        Date.now(),
      );
    });
  // The `overlaps` check run: this pull request's row against its base, and its check (its own
  // transaction; a head that moved records nothing).
  if (paths !== undefined)
    OverlapsOps.measured(access, number, params.head, paths, Date.now());
}

/** The most code owners one head asks: GitHub's limit on one request. */
const MAX_OWNERS_ASKED = 15;

/**
 * Ask a pull request's code owners for a review, once per head (docs/api/pulls.md "Code owners"):
 * as `review_requested` by its author; users and agents only (teams aren't requested), never the
 * author, only collaborators with write access or more, at most 15. 1 subrequest (the Tenant's
 * roles), none when there's nobody to ask.
 */
async function askOwners(
  access: Repo.ContextAccess,
  number: number,
  head: Repo.Oid,
  owners: Merge.Owners,
): Promise<void> {
  const { context } = access;
  const { sql, entity } = context;
  if (MergeSql.ownersAskedAt(sql, number, head)) return;
  const issue = IssuesSql.selectRow(sql, number);
  if (issue === undefined || issue.state !== "open") return;
  const candidates = [
    ...new Set(owners.sets.flatMap((x) => x.accounts)),
  ].filter((id) => id !== issue.authorId);
  const writers =
    candidates.length === 0
      ? []
      : (
          await context.ports.tenant.roles(entity.tenantId, {
            repos: [entity.repoId],
            accounts: candidates.slice(0, Reach.MAX_ROLES_ACCOUNTS),
            assignable: true,
          })
        ).roles
          .filter((r) => rank(r.role) >= rank("write"))
          .map((r) => r.accountId);
  const asked = new Set(writers);
  const now = Date.now();
  context.storage.transactionSync(() => {
    // The head may have moved during the lookup: its own compute asks for it.
    const pull = PullsSql.selectRow(sql, number);
    const row = IssuesSql.selectRow(sql, number);
    if (pull?.headOid !== head || row?.state !== "open") return;
    if (!MergeSql.markOwnersAsked(sql, number, head)) return;
    const already = new Set(PullsSql.selectReviewers(sql, number).accounts);
    const accounts = candidates
      .filter((id) => asked.has(id) && !already.has(id))
      .slice(0, MAX_OWNERS_ASKED);
    if (accounts.length === 0) return;
    const author = recorded({
      actor: { accountId: row.authorId, ownerId: row.authorOwnerId },
      act: {
        ...Acts.nobody,
        accountId: row.authorId,
        ownerId: row.authorOwnerId,
      },
      role: null,
      // Display only (issues.ts): the request is the author's, kept as asked by them.
      relation: "none",
    });
    PullsOps.requestReviewers(
      access,
      author,
      { number, accounts, teams: [], mode: "add" },
      now,
    );
    // As a request made by hand: each account asked is asked a review decision (pulls-http.ts).
    for (const a of accounts)
      DecisionsOps.askReview(access, author, number, a, now);
  });
}

export { computeNow };
