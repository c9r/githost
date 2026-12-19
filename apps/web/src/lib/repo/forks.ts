// A fork and its parent, for the pages: what a fork was forked from and how its branch stands
// against the parent's, GitHub's "Sync fork", and a repository's own forks.
//
// A parent the viewer can't read is never named: its name comes from the directory only beside the
// parent's own answer to the viewer (its Repo's GET /, which is a 404 to anyone who may not read
// it, and once it's deleted).
//
// Bounds, in subrequests: forkOf none for a repository that isn't a fork, else 3 together (the
// parent's row in the directory, the parent's answer, the fork's standing); syncFork 1; forksOf 4
// (rest's listForks); makeFork 7 (rest's createFork: the parent's row, the organization, repo's
// POST /forks, the fork's Repo and its parent's, the new row and a source further back).

import { reposByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as ForksClient from "@githost/repo/forks-client";
import * as Forks from "@githost/rest/forks";
import type { Services } from "../services/request";
import { ACCEPTANCE } from "../format";
import { onRepo } from "./collab";
import type { FoundRepo } from "./page";

/** How a fork's branch stands against the same branch of its parent. */
export interface Standing {
  readonly branch: string;
  readonly ahead: number;
  readonly behind: number;
}

export interface ForkOf {
  /** `owner/name`; null where the viewer can't open the parent, or it's gone. */
  readonly parent: string | null;
  /** Null where there's nothing to compare, or the comparison failed: the page goes without it. */
  readonly standing: Standing | null;
}

/** What `found` was forked from, with `branch`'s standing (short name); null when it isn't a fork. */
export async function forkOf(
  s: Services,
  found: FoundRepo,
  branch: string | null,
): Promise<ForkOf | null> {
  const parentId = found.view.repo.parentId;
  if (parentId === null) return null;
  const [rows, reads, standing] = await Promise.all([
    (async () => {
      const dir = await s.directory();
      s.budget.spend("directory fork parent");
      return reposByIds(dir, [parentId]);
    })().catch(() => new Map<number, never>()),
    s
      .withSeal(async (on) => {
        const { repo } = await s.rest(on);
        s.budget.spend("repo fork parent");
        await repo.get({ repoId: parentId });
        return true;
      })
      // Not readable, or not answering: either way, unnamed.
      .catch(() => false),
    branch === null || s.viewerId === null
      ? null
      : onRepo(s, "repo fork standing", (a) =>
          ForksClient.upstreamStanding(a, found.repoId, branch),
        ).catch(() => null),
  ]);
  const row = rows.get(parentId);
  if (row === undefined || !reads) return { parent: null, standing: null };
  const counts = standing?.counts ?? null;
  return {
    parent: `${row.owner}/${row.name}`,
    standing:
      counts === null || standing === null
        ? null
        : { branch: standing.branch, ...counts },
  };
}

/** Whether a fork's card (components/repo/ForkStanding.astro) shows: a fork whose parent the viewer reads. */
export const forkShown = (fork: ForkOf | null): boolean =>
  fork !== null && fork.parent !== null && fork.standing !== null;

/** GitHub's "Sync fork" for `branch`: what it did, as a sentence. */
export async function syncFork(
  s: Services,
  repoId: number,
  branch: string,
): Promise<string> {
  try {
    const r = await onRepo(s, "repo sync fork", (a) =>
      ForksClient.mergeUpstream(a, repoId, branch),
    );
    if (r.mergeType === "none") return `${branch} was already up to date.`;
    if (r.mergeType === "fast-forward") return `${branch} is up to date now.`;
    return `${branch} is up to date now: a merge commit joins its own commits and the parent's.`;
  } catch (e) {
    // Conflicts change nothing here; the way on is git's.
    if (e instanceof HttpError && e.status === 409)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: `Syncing would conflict with the parent's ${branch}, so nothing changed: pull it into a clone, settle the conflicts and push.`,
      });
    throw e;
  }
}

export type ForkRow = Forks.ForkShape;

/** A page of the forks of `owner/name` the viewer may see, newest first. */
export async function forksOf(
  s: Services,
  handle: string,
  cursor: string | null,
): Promise<{ items: readonly ForkRow[]; next: string | null }> {
  // A page's handle is a bare name for acceptance's repositories (format.ts repoParam).
  const [owner = "", name = ""] = (
    handle.includes("/") ? handle : `${ACCEPTANCE}/${handle}`
  ).split("/");
  return s.withSeal(async (on) => {
    const deps = await s.rest(on);
    for (const what of ["directory", "forks", "readable", "names"])
      s.budget.spend(`rest forks ${what}`);
    return Forks.listForks(deps, owner, name, undefined, {
      cursor: cursor ?? undefined,
      limit: FORKS_PAGE,
    });
  });
}

export const FORKS_PAGE = 30;

/**
 * Forks `owner/name` (`handle`, as a page names it) into `into` (the viewer, or an organization), as
 * `name`: GitHub's POST /repos/{owner}/{repo}/forks, the same code REST runs. Answers the fork's
 * `owner/name`. Its refusals (422 a name taken, 403 another's account or over the limit, 404 a
 * parent the viewer can't read, 409 retry) come back as the HttpErrors they are.
 */
export async function makeFork(
  s: Services,
  me: string,
  handle: string,
  b: {
    readonly into: string;
    readonly name: string;
    readonly defaultBranchOnly: boolean;
  },
): Promise<string> {
  const [owner = "", name = ""] = (
    handle.includes("/") ? handle : `${ACCEPTANCE}/${handle}`
  ).split("/");
  const made = await s.withSeal(async (on) => {
    const deps = await s.rest(on);
    for (const what of [
      "parent",
      "organization",
      "create",
      "fork",
      "parent's",
      "row",
      "source",
    ])
      s.budget.spend(`rest fork ${what}`);
    return Forks.createFork(
      deps,
      async (fork) =>
        ForksClient.createFork(
          {
            RepoService: (await s.env()).RepoService,
            token: await s.claimOn("repo", "create", on),
          },
          fork,
        ),
      owner,
      name,
      {
        ...(b.into.toLowerCase() === me.toLowerCase()
          ? {}
          : { organization: b.into }),
        name: b.name,
        default_branch_only: b.defaultBranchOnly,
      },
    );
  });
  return made.repository.full_name;
}

/** A forks cursor, as a paging key (lib/paging.ts keyAt). */
export const forksKey = (k: string): boolean => /^[\w-]{1,200}$/.test(k);
