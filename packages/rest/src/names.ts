// Name resolution the areas share: a login to its directory account (or rest's own 404), a
// readable repository by name, the names a page's ids need in one batch, an account as the shapes
// name it, and a repository's clone URL. Also rest's own refusals.

import {
  MAX_LOOKUP,
  accountByLogin,
  accountsByIdsQuery,
  batch,
  repoByName,
  reposByIdsQuery,
  type DirectoryAccount,
  type DirectoryRepo,
} from "@githost/directory/read";
import type { Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import type { Deps, Viewer } from "./deps.ts";

/** rest's own 404, with the error contract's type (design/api.md), as a Domain would answer it. */
export const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The caller, or 401 `unauthenticated` for an anonymous one (GitHub's "Requires authentication"). */
export function signedIn(deps: Deps): Viewer {
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return deps.viewer;
}

/**
 * A repository by `owner/name` (an old name too) that the caller reads: the directory's row, once
 * the Repo has answered, so its not-found covers one the caller can't read and rest never decides
 * visibility. 2 calls.
 */
export async function readableRepo(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  await deps.repo.get({ repoId: d.id });
  return d;
}

/** The names a page's ids resolve to; an id the directory hasn't (an owned agent's) is absent. */
export interface Names {
  readonly repos: ReadonlyMap<number, DirectoryRepo>;
  readonly accounts: ReadonlyMap<number, Account>;
}

/**
 * Repositories and accounts by id, as one directory batch: 1 call, or 0 when there's nothing to
 * name. Accounts go in chunks of MAX_LOOKUP within the batch, so a page's people never cost more.
 */
export async function namesOf(
  deps: Deps,
  repoIds: readonly number[],
  accountIds: readonly number[],
): Promise<Names> {
  const repoSet = [...new Set(repoIds)];
  const accountSet = [...new Set(accountIds)];
  if (repoSet.length === 0 && accountSet.length === 0)
    return { repos: new Map(), accounts: new Map() };
  const chunks: number[][] = [];
  for (let i = 0; i < accountSet.length; i += MAX_LOOKUP)
    chunks.push(accountSet.slice(i, i + MAX_LOOKUP));
  const [repoRows, ...accountRows] = await batch(deps.directory, [
    reposByIdsQuery(repoSet),
    ...chunks.map(accountsByIdsQuery),
  ]);
  return {
    repos: new Map(
      repoRows.map((r): [number, DirectoryRepo] => [
        r.id,
        {
          id: r.id,
          ownerId: r.owner_id,
          owner: r.owner,
          ownerType: r.owner_type,
          name: r.name,
          createdAt: r.created_at,
          ownerLoginV: r.login_v,
          redirected: false,
        },
      ]),
    ),
    accounts: new Map(
      accountRows
        .flat()
        .map((a): [number, Account] => [
          a.id,
          { id: a.id, login: a.login, type: a.type },
        ]),
    ),
  };
}

/** The directory account a login names (an old login follows its rename), or 404. 1 call. */
export async function accountNamed(
  deps: Deps,
  login: string,
): Promise<DirectoryAccount> {
  const a = await accountByLogin(deps.directory, login);
  if (a === undefined) throw notFound();
  return a;
}

/** The organization a login names, or 404 (a person's login too). 1 call. */
export async function orgNamed(
  deps: Deps,
  login: string,
): Promise<DirectoryAccount> {
  const a = await accountNamed(deps, login);
  if (a.type !== "Organization") throw notFound();
  return a;
}

/** A directory account as the shapes take it. */
export const shapeAccount = (a: DirectoryAccount): Account => ({
  id: a.id,
  login: a.login,
  type: a.type,
});

/** Where git answers for a repository. */
export const cloneUrl = (origin: string, owner: string, name: string): string =>
  origin +
  "/" +
  encodeURIComponent(owner) +
  "/" +
  encodeURIComponent(name) +
  ".git";

/** `owner/name` split into its two parts, or undefined when it isn't exactly two non-empty parts. */
export function splitAgentLogin(
  login: string,
): { owner: string; name: string } | undefined {
  const parts = login.split("/");
  const [owner, name] = parts;
  if (parts.length !== 2 || owner === undefined || name === undefined)
    return undefined;
  if (owner === "" || name === "") return undefined;
  return { owner, name };
}
