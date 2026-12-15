// Forks (docs/api/repositories.md "Forks"): `POST /repos/:owner/:repo/forks` and its list. The
// parent's Repo decides who may read it and which forks a caller sees; repo's service makes the
// fork on the front's S(create) claim, as a repository's create. Objects aren't copied: the fork
// borrows its parent's packs (repo's forks.md), so a fork answers at once, 202, its refs past the
// first page still copying.

import { repoByName, reposByIds } from "@githost/directory/read";
import { repoMinimalShape } from "@githost/github-shapes/repos";
import { iso } from "@githost/github-shapes/time";
import type { Account } from "@githost/github-shapes/users";
import { listForks as listForksAt } from "@githost/repo/forks-client";
import { flag, invalid, text, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { cloneUrl, namesOf, notFound, orgNamed, signedIn } from "./names.ts";
import { cursorOf, keyOf, limitOf, type Page, type PageQuery } from "./page.ts";
import { found, type RepoFound } from "./repos.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  createFork: 5,
  listForks: 3,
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
 * caller's own account or an org's, named as the parent unless `name` says otherwise. A fork in
 * the parent's own owner (where its name is taken) defaults to `<repo>-<caller's login>`. repo's
 * service decides the rest: 422 a name taken or a public fork of a private parent, 403 another's
 * account or over the limit, 404 a parent the caller can't read, 409 retry. The fork keeps its
 * parent's visibility. Calls: directory repoByName (1); the org, or the caller's login when the
 * name defaults in the parent's owner (≤1); repo's POST /forks (1); the new row (1); its Repo (1).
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
    org === undefined ? viewer.accountId : (await orgNamed(deps, org)).id;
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
  const d = (await reposByIds(deps.directory, [created.repoId])).get(
    created.repoId,
  );
  if (d === undefined) throw notFound();
  return found(deps, d, await deps.repo.get({ repoId: d.id }));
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
 * repoByName (1), the parent's GET /forks (1), the owners' names (1).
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
  const limit = limitOf(q);
  const cursor = keyOf(q, "forks");
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const page = await listForksAt(deps.collab, d.id, {
    perPage: limit,
    cursor: cursor ?? null,
  });
  const names = await namesOf(
    deps,
    [],
    page.forks.map((f) => f.ownerId),
  );
  return {
    items: page.forks.map((f) =>
      forkShape(
        deps,
        names.accounts.get(f.ownerId) ?? {
          id: f.ownerId,
          login: "ghost",
          type: "User",
        },
        f,
      ),
    ),
    next: page.next === null ? null : cursorOf("forks", page.next),
  };
}
