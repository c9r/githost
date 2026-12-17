// Forks (docs/api/repositories.md "Forks"): `POST /repos/:owner/:repo/forks` and its list. The
// parent's Repo decides who may read it and which forks a caller sees; repo's service makes the
// fork on the front's S(create) claim, as a repository's create. Objects aren't copied: the fork
// borrows its parent's packs (repo's forks.md), so a fork answers at once, 202, its refs past the
// first page still copying.

import { repoByName, reposByIds } from "@githost/directory/read";
import { readable as readReadable } from "@githost/repo/reads";
import { repoMinimalShape } from "@githost/github-shapes/repos";
import { iso } from "@githost/github-shapes/time";
import type { Account } from "@githost/github-shapes/users";
import {
  listForks as listForksAt,
  mergeUpstream as mergeUpstreamAt,
} from "@githost/repo/forks-client";
import { flag, invalid, text, type Body } from "./body.ts";
import { homeOf, type Deps } from "./deps.ts";
import { cloneUrl, namesOf, notFound, orgNamed, signedIn } from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";
import { found, readable, related, type RepoFound } from "./repos.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  createFork: 7,
  listForks: 4,
  mergeUpstream: 3,
} as const;

export type { Body } from "./body.ts";

/**
 * repo's fork on the front's S(create) claim on the caller's seal, which only the front can sign:
 * api passes forks-client's createFork with that access. Structural, so rest doesn't take on
 * repo's service access.
 */
export type ForkCreate = (body: {
  readonly parent: { readonly id: number };
  readonly owner: { readonly id: number };
  readonly name: string;
  readonly defaultBranchOnly: boolean;
}) => Promise<{ readonly repoId: number }>;

/**
 * `POST /repos/:owner/:repo/forks {organization?, name?, default_branch_only?}`: a fork under the
 * caller's own account (an owned agent's owner's, homeOf) or an org's, named as the parent unless `name` says otherwise. A fork in
 * the parent's own owner (where its name is taken) defaults to `<repo>-<caller's login>`. repo's
 * service decides the rest: 422 a name taken, 403 another's
 * account or over the limit, 404 a parent the caller can't read, 409 retry. The fork keeps its
 * parent's visibility. Calls: directory repoByName (1); the org, or the caller's login when the
 * name defaults in the parent's owner (≤1); repo's POST /forks (1); the fork's Repo and its parent's
 * (2); the new row, and a source further back with its Repo (2).
 */
export async function createFork(
  deps: Deps,
  create: ForkCreate,
  owner: string,
  name: string,
  b: Body,
): Promise<RepoFound> {
  const viewer = signedIn(deps);
  const org = text(b, "organization");
  const asked = text(b, "name");
  if (asked === "") throw invalid("name must not be empty");
  const defaultBranchOnly = flag(b, "default_branch_only") ?? false;
  const parent = await repoByName(deps.directory, owner, name);
  if (parent === undefined) throw notFound();
  const ownerId =
    org === undefined ? homeOf(viewer) : (await orgNamed(deps, org)).id;
  let forkName = asked ?? parent.name;
  if (asked === undefined && ownerId === parent.ownerId) {
    // The parent's own name is taken there: the caller's login tells the fork apart.
    const me = (await namesOf(deps, [], [viewer.accountId])).accounts.get(
      viewer.accountId,
    );
    if (me === undefined) throw notFound();
    forkName = parent.name + "-" + me.login.replaceAll("/", "-");
  }
  const created = await create({
    parent: { id: parent.id },
    owner: { id: ownerId },
    name: forkName,
    defaultBranchOnly,
  });
  // The fork's view and its parent's together: the fork's names its source, and the parent's row
  // is the one read above, so the rows still wanted are the fork's and a source further back.
  const [view, parentView] = await Promise.all([
    deps.repo.get({ repoId: created.repoId }),
    readable(deps, parent.id),
  ]);
  const sourceId = view.sourceId ?? parent.id;
  const further = sourceId !== parent.id;
  const [rows, sourceView] = await Promise.all([
    reposByIds(
      deps.directory,
      further ? [created.repoId, sourceId] : [created.repoId],
    ),
    further ? readable(deps, sourceId) : Promise.resolve(parentView),
  ]);
  const d = rows.get(created.repoId);
  if (d === undefined) throw notFound();
  const parentShape =
    parentView === undefined
      ? undefined
      : found(deps, parent, parentView).repository;
  const sourceRow = further ? rows.get(sourceId) : parent;
  return related(
    found(deps, d, view),
    parentShape,
    sourceRow === undefined || sourceView === undefined
      ? undefined
      : found(deps, sourceRow, sourceView).repository,
  );
}

/** A fork as GitHub's list answers it: the minimal repository, with what the list settles. */
function forkShape(
  deps: Deps,
  owner: Account,
  f: {
    readonly repoId: number;
    readonly name: string;
    readonly visibility: "public" | "private" | "internal";
    readonly createdAt: number;
  },
) {
  return {
    ...repoMinimalShape(f, {
      origin: deps.origin,
      owner,
      cloneUrl: cloneUrl(deps.origin, owner.login, f.name),
    }),
    fork: true,
    created_at: iso(f.createdAt),
  };
}

export type ForkShape = ReturnType<typeof forkShape>;

/**
 * `GET /repos/:owner/:repo/forks?sort=newest&per_page=`: the parent's direct forks the caller may
 * see (public, or its own), newest first, a page at a time with Link's next. Only `newest` is
 * kept in order (repo's keyset), so another sort is refused, never approximated. Calls: directory
 * repoByName (1), the parent's GET /forks (1), which of the forks the caller reads (repo's readable, 1) beside the
 * directory's owners and names (1).
 */
export async function listForks(
  deps: Deps,
  owner: string,
  name: string,
  sort: string | undefined,
  q: PageQuery,
): Promise<Page<ForkShape>> {
  if (sort !== undefined && sort !== "newest")
    throw invalid("sort must be newest");
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "forks");
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const page = await listForksAt(deps.collab, d.id, {
    perPage: limit,
    skip,
    cursor: cursor ?? null,
  });
  // The parent's rows are snapshots from when each fork was made: a later transfer, rename or
  // change of visibility never reaches them. So each is judged as it is now, in two reads made
  // together: the repositories the caller reads (repo's readable, which says each one's owner, name
  // and visibility now), and the directory's owners. A fork the caller reads is listed as it is
  // now. One it doesn't read is listed only on the parent's own grant to its owner or maker: a row
  // that wasn't public when made, whose owner is still the one it was made under. A fork made
  // public since would be read; one made private since, or moved, is left out.
  const ids = page.forks.map((f) => f.repoId);
  const [seen, rows] = await Promise.all([
    ids.length === 0
      ? Promise.resolve({ found: [] })
      : readReadable(deps.reads, { names: [], ids }),
    reposByIds(deps.directory, ids),
  ]);
  const reads = new Map(seen.found.map((x) => [x.repo.repoId, x.repo]));
  const items: ForkShape[] = [];
  for (const f of page.forks) {
    const d = rows.get(f.repoId);
    if (d === undefined) continue;
    const r = reads.get(f.repoId);
    if (r !== undefined) {
      items.push(
        forkShape(
          deps,
          { id: d.ownerId, login: d.owner, type: d.ownerType },
          { ...f, name: d.name, visibility: r.visibility },
        ),
      );
      continue;
    }
    // Not read now: the parent's grant to its maker, for an agent whose fork landed in an account its
    // own grant doesn't reach (forks-mine-1). It shows only what the maker knew when it made the fork:
    // the row's name and owner, never a rename since.
    if (f.visibility === "public" || d.ownerId !== f.ownerId) continue;
    items.push(
      forkShape(deps, { id: d.ownerId, login: d.owner, type: d.ownerType }, f),
    );
  }
  return {
    items,
    next: page.next === null ? null : cursorOf("forks", page.next),
  };
}

/** GitHub's message for a sync, by what the fork's Repo did. */
function syncMessage(
  mergeType: "none" | "fast-forward" | "merge",
  base: string,
): string {
  if (mergeType === "none")
    return "This branch is not behind the upstream " + base + ".";
  if (mergeType === "fast-forward")
    return (
      "Successfully fetched and fast-forwarded from upstream " + base + "."
    );
  return "Successfully fetched and merged from upstream " + base + ".";
}

/**
 * `POST /repos/:owner/:repo/merge-upstream {branch}`: bring a fork's branch up to its parent's, as
 * GitHub's "Sync fork" does. The fork's Repo decides (write on the fork): a branch level with its
 * parent's is `none`, one behind is fast-forwarded, one it lacks is created at the parent's tip, a
 * diverged one is merged with a merge commit; 409 on conflicts or a branch that moved meanwhile,
 * 422 not a fork or no such branch upstream. Calls: directory
 * repoByName (1), the fork's POST /forks/merge-upstream (1), the parent's name (1).
 */
export async function mergeUpstream(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  signedIn(deps);
  const branch = text(b, "branch");
  if (branch === undefined || branch === "")
    throw invalid("branch is required");
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const merged = await mergeUpstreamAt(deps.collab, d.id, branch);
  const parent = (await namesOf(deps, [merged.parentId], [])).repos.get(
    merged.parentId,
  );
  const base = (parent?.owner ?? "ghost") + ":" + merged.branch;
  return {
    message: syncMessage(merged.mergeType, base),
    merge_type: merged.mergeType,
    base_branch: base,
  };
}
