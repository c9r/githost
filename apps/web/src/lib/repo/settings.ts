// A repository's General settings on its Repo object with the viewer's seal: the branches its
// default-branch picker offers, and the admin's edits (description and default branch, visibility)
// and delete. The Repo object decides who may (members:admin); the page only hides what the
// viewer's permission rules out.
//
// Bounds, in subrequests: settingsBranches 1; editAbout 1, or 2 when the default branch changes
// (the branch's tip first); setVisibility 1; renameRepository 1;
// deleteRepository 1.

import { HttpError } from "@githost/lib/http-error";
import * as RefsClient from "@githost/repo/refs-client";
import * as RepoClient from "@githost/repo/repo-client";
import type * as Repo from "@githost/repo/repo";
import type { Services } from "../services/request";
import { REFS_LISTED } from "./read";

type Access = Parameters<typeof RepoClient.get>[0];

/** `f` on the repository's object with the viewer's seal, counted as `what`. */
async function onRepo<T>(
  s: Services,
  what: string,
  f: (access: Access) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

/** REFS_LISTED branch names, short, the default and the latest pushed first, for the default-branch picker. */
export async function settingsBranches(
  s: Services,
  repoId: number,
): Promise<string[]> {
  const page = await onRepo(s, "repo branches", (a) =>
    RefsClient.recent(a, repoId, {
      prefix: "refs/heads/",
      limit: REFS_LISTED,
    }),
  );
  return page.items.map((r) => r.name.slice("refs/heads/".length));
}

/**
 * Sets the description (null clears it) and, when given and different, the default branch. The
 * Repo object takes any name, so a branch that doesn't exist is refused here first: a 422 naming
 * it, as main's API did.
 */
export async function editAbout(
  s: Services,
  repo: { repoId: number; defaultBranch: string },
  about: { description?: string | null; defaultBranch?: string },
): Promise<void> {
  const branch =
    about.defaultBranch !== undefined &&
    about.defaultBranch !== repo.defaultBranch
      ? about.defaultBranch
      : undefined;
  if (branch !== undefined) {
    const tip = await onRepo(s, "repo branch tip", (a) =>
      RefsClient.branchTip(a, repo.repoId, branch),
    );
    if (tip === undefined)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "default_branch: no such branch",
      });
  }
  const edit: Repo.Edit = {
    ...(about.description === undefined
      ? {}
      : { description: about.description }),
    ...(branch === undefined ? {} : { defaultBranch: branch }),
  };
  await onRepo(s, "repo edit", (a) => RepoClient.edit(a, repo.repoId, edit));
}

/**
 * Why `name` can't be a repository's, in words, or null when it can: the Repo object's own rule
 * (repo-ops.ts validName), said before it refuses.
 */
export function nameRefused(name: string): string | null {
  if (name === "") return "Give it a name. Nothing was changed.";
  if (name.length > 100)
    return "A name is at most 100 characters. Nothing was changed.";
  if (name.startsWith("."))
    return "A name can’t start with a dot. Nothing was changed.";
  if (!/^[A-Za-z0-9._-]+$/.test(name))
    return "A name is letters, digits, “.”, “-” and “_” only. Nothing was changed.";
  if (/\.(git|wiki)$/i.test(name))
    return "A name can’t end in .git or .wiki. Nothing was changed.";
  return null;
}

/** Renames the repository; its old name redirects. 422 when its owner already has one by that name. */
export async function renameRepository(
  s: Services,
  repoId: number,
  name: string,
): Promise<void> {
  await onRepo(s, "repo edit", (a) => RepoClient.edit(a, repoId, { name }));
}

/** Makes the repository public or private. */
export async function setVisibility(
  s: Services,
  repoId: number,
  visibility: "public" | "private",
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { visibility }),
  );
}

/** How its pull requests merge: GitHub's merge settings (PATCH /repos' allow_*_merge,
 *  delete_branch_on_merge). At least one method stays allowed, as on GitHub: 422 otherwise. */
export type MergeSettings = Pick<
  Repo.Settings,
  | "allowMergeCommit"
  | "allowSquashMerge"
  | "allowRebaseMerge"
  | "allowAutoMerge"
  | "deleteBranchOnMerge"
>;

export async function setMergeSettings(
  s: Services,
  repoId: number,
  now: MergeSettings,
  changed: Partial<MergeSettings>,
): Promise<void> {
  const after = { ...now, ...changed };
  if (
    !after.allowMergeCommit &&
    !after.allowSquashMerge &&
    !after.allowRebaseMerge
  )
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "at least one merge method must be allowed",
    });
  if (Object.keys(changed).length === 0) return;
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: changed }),
  );
}

/** Turns the repository's wiki on or off (GitHub's `has_wiki`). Off hides it; its pages are kept. */
export async function setWiki(
  s: Services,
  repoId: number,
  hasWiki: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: { hasWiki } }),
  );
}

/**
 * Shows what agents say about the repository to everyone who can read it, or only to people with a
 * role in it. Any change of who can read the repository turns it off, and a private one refuses it.
 */
export async function setPublicStatuses(
  s: Services,
  repoId: number,
  publicStatuses: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: { publicStatuses } }),
  );
}

/** Archives the repository (read-only for everyone, GitHub's `archived`), or unarchives it. */
export async function setArchived(
  s: Services,
  repoId: number,
  archived: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: { archived } }),
  );
}

/**
 * Push protection for githost tokens: GitHub's `security_and_analysis.secret_scanning_push_protection`. Off, a
 * push holding one lands, and the token is still revoked.
 */
export async function setPushProtection(
  s: Services,
  repoId: number,
  on: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, {
      settings: { secretScanningPushProtection: on },
    }),
  );
}

/** Deletes the repository: restorable by its owner for 90 days, its name held meanwhile. */
export async function deleteRepository(
  s: Services,
  repoId: number,
): Promise<void> {
  await onRepo(s, "repo delete", (a) => RepoClient.remove(a, repoId));
}
