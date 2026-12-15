// What a caller may point this repository at by id: its own objects. Its packs can hold commits that
// aren't (a fork lists its parent's; history a force push dropped, until reclaim), so a commit counts
// only when a ref, a kept tip, a pull request or a made object is at it or reaches it. One that's
// merely stored is answered exactly as one that isn't there, so nobody who can write here learns
// what another repository of the network has.
import type { CodeActions, MakeObject } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as ObjectsSql from "./objects-sql.ts";

/**
 * The tips a commit is looked for from: the default branch's, then by name. Past them it reads as
 * missing, though a push could still name it.
 */
const MAX_TIPS = 10_000;

/** Whether a ref, a kept tip, a pull request or a made object is at `oid` itself. */
function isOwn(context: Repo.Context, oid: Repo.Oid): boolean {
  return (
    ObjectsSql.isMade(context.sql, oid) ||
    PacksSql.isRoot(context.sql, [...RefsSql.ROOTS, ...PullsSql.ROOTS], oid)
  );
}

function tipsOf(context: Repo.Context): Repo.Oid[] {
  const { sql, entity } = context;
  const refs = RefsSql.selectTips(
    sql,
    "refs/heads/" + entity.defaultBranch,
    MAX_TIPS,
  );
  return [...refs, ...ObjectsSql.selectCommits(sql, MAX_TIPS - refs.length)];
}

/**
 * `oid`'s kind, and whether moving a ref there from `old` only adds commits (null when it isn't
 * asked); undefined when it isn't this repository's. 422 for too much history to look through. One
 * engine call.
 */
async function reachOf(
  context: Repo.Context,
  forId: Repo.AccountId | null,
  oid: Repo.Oid,
  old?: Repo.Oid,
): Promise<
  | { readonly kind: MakeObject["kind"]; readonly forward: boolean | null }
  | undefined
> {
  const own = isOwn(context, oid);
  const r = await context.ports.engine.code<CodeActions["reach"]["answer"]>(
    await codeGrant(context, forId),
    "reach",
    {
      oid,
      tips: own ? [] : tipsOf(context),
      ...(old === undefined ? {} : { old }),
    },
  );
  if (!r.ok)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: r.message,
    });
  const { kind, known, forward } = r.value;
  return kind === null || !(own || known) ? undefined : { kind, forward };
}

export { isOwn, reachOf, tipsOf };
