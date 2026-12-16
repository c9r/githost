// pull_request_target: a pull's event runs the default branch's own workflows at its tip, as the
// repository's run, with its secrets and the token its workflow asks for (read-only without
// `permissions:`), for anyone's pull, a fork's too (ci-dispatch-ops.ts targetDispatchFor). As
// GitHub's since December 2026, a public repository holds those runs until an admin
// (administration: write) allows it: each shows, failed, saying how. A private repository runs them,
// since only those who read it can fork it. Whatever is allowed, its jobs never fetch a fork's head
// (ci-checkout.ts) and never write the default branch's cache (ci-caches-ops.ts).
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiDefaultSql from "./ci-default-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** Why a pull_request_target run is held here, a sentence; null when it runs. */
function heldWhy(context: Repo.Context): string | null {
  if (context.entity.visibility !== "public") return null;
  if (CiSql.selectPullTargetAllowed(context.sql)) return null;
  return (
    "pull_request_target is held in a public repository: its runs have this repository's " +
    "secrets and token whoever opened the pull. An admin can allow it under Settings, Actions."
  );
}

/** GET /ci/pull-target: whether it's allowed, whether its runs are held, and who asks for it. */
function pullTarget(context: Repo.Context): Ci.PullTarget {
  return {
    allowed: CiSql.selectPullTargetAllowed(context.sql),
    held: heldWhy(context) !== null,
    workflows: CiDefaultSql.askedBy(context.sql, "pull_request_target"),
  };
}

/** PUT /ci/pull-target's body: `allowed`, a boolean, else 422. */
function parsePullTargetSet(body: unknown): Ci.PullTargetSet {
  const allowed: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "allowed")
      : undefined;
  if (typeof allowed !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "allowed must be true or false",
    });
  return { allowed };
}

/** PUT /ci/pull-target: the setting, as of the next pull event. No call. */
function setPullTarget(
  context: Repo.Context,
  set: Ci.PullTargetSet,
): Ci.PullTarget {
  CiSql.setPullTargetAllowed(context.sql, set.allowed);
  return pullTarget(context);
}

export { heldWhy, parsePullTargetSet, pullTarget, setPullTarget };
