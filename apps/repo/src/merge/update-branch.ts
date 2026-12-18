// PUT /pulls/:n/update-branch (GitHub's "Update branch"): the base's tip brought into the pull's
// head branch, by a merge commit or by replaying the head's commits on it. It holds what a push of
// the result would: can()'s contents:write on the head branch (a rebase's as a force push), path
// grants, linear history, githost's own tokens and the push hooks. The pull follows its head as on any
// push (RefsOps.apply).
//
// A path-limited writer is held to the whole change the pull makes against its base, as merging it
// would hold them, and only the base's tip: the base's own changes aren't theirs.
//
// The head must be a branch of this repository. Not here yet, plainly: a fork's head, which is the
// fork's object to move.
//
// Subrequests, a fixed bound: can() ≤2, the paths' dry run ≤1, the Tenant's reserve 1,
// the directory's login ≤1, the engine's merge 1, the hooks ≤3, and on a githost token found ≤2 more. ≤11.
import type { CodeActions } from "@githost/engine/contract";
import { JOB_USER } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import { grantWith } from "../code/code-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { visibleAmong } from "../packs/readable-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { authorOf, runPeopleOf } from "../repo/acting.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as Leaked from "../repo/leaked.ts";
import * as BranchLand from "./branch-land.ts";
import * as MergeOps from "./merge-ops.ts";
import { identityOf, noreplyHost, pathsRefusal } from "./merge-path.ts";
import type * as Merge from "./merge.ts";

const HEADS = "refs/heads/";

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

const invalid = (message: string): never => fail(422, "validation", message);

/**
 * Bring pull `number`'s base into its head branch. 422 with GitHub's words when the head isn't
 * `expected`, when the base has nothing new, and when the two conflict; 409 when the branch moved
 * while the engine worked. A refusal changes nothing.
 */
async function updateBranch(
  access: Repo.ContextAccess,
  number: number,
  req: Merge.UpdateBranch,
): Promise<Merge.UpdatedBranch> {
  const { context } = access;
  const { sql, entity } = context;
  const pull =
    PullsSql.selectRow(sql, number) ??
    fail(404, "not-found", "pull request " + String(number) + " not found");
  const rebase = req.method === "rebase";
  const here = pull.headRepoId === entity.repoId && pull.topic === null;
  const ref = HEADS + pull.headRef;
  // Who may is asked before anything is said of the pull's state.
  const allowed = await can(
    access,
    "contents:write",
    here ? { ref, force: rebase } : {},
  );
  if (pull.topic !== null)
    invalid(
      "this pull request was opened by a push to refs/for and has no head branch: push the updated commits there again",
    );
  if (!here)
    invalid(
      "the head branch is in another repository: update it there and push",
    );
  if (
    pull.mergedAt !== null ||
    IssuesSql.selectRow(sql, number)?.state !== "open"
  )
    invalid("the pull request is closed");
  const ours = RefsSql.select(sql, ref)?.oid;
  if (ours === undefined) return invalid("the head branch doesn't exist");
  if (req.expected !== undefined && req.expected !== ours)
    invalid("expected head sha didn't match current head ref.");
  const baseRef = pull.baseRef.startsWith("refs/")
    ? pull.baseRef
    : HEADS + pull.baseRef;
  const theirs = RefsSql.select(sql, baseRef)?.oid;
  if (theirs === undefined) return invalid("the base branch doesn't exist");

  const paths = await pathsRefusal(
    access,
    allowed.paths,
    { baseRef, head: ours, tip: theirs },
    [],
  );
  if (paths !== null)
    fail(
      paths.status,
      paths.status === 403 ? "forbidden" : paths.type,
      paths.message,
    );
  if (allowed.paths.limited) {
    const base = RefsSql.wasTip(sql, theirs);
    if (!base.ok) fail(403, "forbidden", base.why);
  }

  const { subject } = allowed;
  const id = subject.accountId;
  const login =
    id === null
      ? JOB_USER.login
      : (subject.login ??
        (await context.ports.directory.logins([id])).get(id) ??
        fail(403, "forbidden", "a commit needs an account with a login"));
  const linear = MergeOps.ruleFor(sql, ref)?.rule.linearHistory === true;
  const short = baseRef.replace(/^refs\/heads\//, "");
  const granted = await grantWith(context, id, "push", []);

  const receive = await BranchLand.hold(context);
  // Until the landing transaction takes the receive, a failure ends it here.
  const end = (reason: string): void =>
    context.storage.transactionSync(() => {
      const taken = PacksSql.takeReceive(sql, receive.id);
      if (taken !== undefined)
        PacksActor.expireReceive(context, taken, reason, Date.now());
    });
  try {
    const r = await context.ports.engine.code<CodeActions["merge"]["answer"]>(
      granted,
      "merge",
      {
        key: receive.key,
        // A rebase replays the head's commits on the base; a merge adds the base to the head.
        ours: rebase ? theirs : ours,
        theirs: rebase ? ours : theirs,
        method: req.method,
        // A rebase that could fast-forward has nothing to replay. A merge always makes its commit.
        fastForward: rebase,
        dryRun: false,
        message: `Merge branch '${short}' into ${pull.headRef}\n`,
        ...identityOf(
          login,
          id ?? JOB_USER.id,
          noreplyHost(context.env.PUBLIC_ORIGIN),
        ),
        now: Math.floor(Date.now() / 1000),
      },
    );
    if (!r.ok) {
      const leaked = Leaked.foundIn(r.detail);
      if (leaked !== null)
        throw await Leaked.refusal(access, leaked, "an update of a branch");
      if (r.status === 422) return invalid(r.message);
      return fail(503, "unavailable", "engine: " + r.message);
    }
    const out = r.value;
    if (out.conflicts.length > 0)
      // GitHub's words: gh looks for them.
      return invalid("merge conflict between base and head");
    if (
      out.method === "up-to-date" ||
      out.method === "fast-forward" ||
      out.oid === theirs
    )
      return invalid("There are no new commits on the base branch.");
    const judged = await PushHooksWrite.judgeWrite(access, {
      ref,
      old: ours,
      new: out.oid,
      admin: allowed.role === "admin",
      paths: null,
      pack: receive.key,
    });
    if ("refused" in judged) return fail(422, "hooks", judged.refused);
    const actor = authorOf(allowed);
    const visible = visibleAmong(context, [ours, theirs]);
    const write: Refs.Write = {
      by: actor,
      kind: id !== null && actor.ownerId === null ? "user" : "agent",
      reason: "push",
      session: null,
      chain: subject.chain,
      countsAs: allowed.countsAs,
      runPeople: runPeopleOf(access),
      refs: allowed.refs,
      login,
      // The pull's change is inside the writer's paths, and its base is a tip (above).
      accepted: true,
      app: subject.app,
      ...(visible.has(ours) && visible.has(theirs)
        ? { visibleOnly: true }
        : {}),
    };
    const done = context.storage.transactionSync(() =>
      BranchLand.land(access, receive, r, {
        ref,
        ours,
        write,
        linear: linear ? "update it with a rebase instead" : null,
        verdict: judged.verdict,
        forced: rebase,
        skipped: allowed.skipped,
        conflicts: "merge conflict between base and head",
      }),
    );
    if (typeof done === "string") return fail(409, "conflict", done);
    return { oid: out.oid, method: req.method };
  } catch (error) {
    end("update refused");
    throw error;
  }
}

export { updateBranch };
