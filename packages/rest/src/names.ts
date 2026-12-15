// Name resolution the areas share: a login to its directory account (or rest's own 404), an
// account as the shapes name it, and a repository's clone URL.

import { accountByLogin, type DirectoryAccount } from "@githost/directory/read";
import type { Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "./deps.ts";

/** rest's own 404, with the error contract's type (design/api.md), as a Domain would answer it. */
export const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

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
