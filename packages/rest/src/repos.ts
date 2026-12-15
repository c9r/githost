// Repositories (docs/api/v3.md): `GET /repos/:owner/:repo`, ported from the gateway's
// api/v3-repos.ts repoNow. The name resolves in the directory (old names included); the Repo
// object answers the repository and the caller's permission, and its not-found covers one the
// caller may not read, so rest never decides visibility.

import {
  repoByName,
  reposByIds,
  type DirectoryRepo,
} from "@githost/directory/read";
import type { View as RepoView } from "@githost/repo/repo";
import { repoShape } from "@githost/github-shapes/repos";
import type { Deps } from "./deps.ts";
import { cloneUrl, notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getRepo: 2,
  getRepoById: 2,
} as const;

/** The repository, and the version api derives its ETag from. */
export interface RepoFound {
  readonly redirected: false;
  readonly repository: ReturnType<typeof repoShape>;
  readonly version: string;
}

/**
 * An old `owner/name` (a rename or a transfer): api answers 301 with `url` as GitHub does
 * (`/repositories/:id`), and may send `fullName`'s path instead where it has no such route.
 */
export interface RepoMoved {
  readonly redirected: true;
  readonly repoId: number;
  /** The repository's current `owner/name`. */
  readonly fullName: string;
  readonly url: string;
}

/**
 * `GET /repos/:owner/:repo`. A name that redirects answers RepoMoved, but only once the Repo has
 * answered too, so an old name never reveals the new one to a caller who can't read it. An empty
 * repository's default branch is null, as GitHub's; its protected ref patterns are ours.
 * Calls: directory repoByName, then the Repo's GET / (2).
 */
export async function getRepo(
  deps: Deps,
  owner: string,
  name: string,
): Promise<RepoFound | RepoMoved> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const view = await deps.repo.get({ repoId: d.id });
  if (d.redirected)
    return {
      redirected: true,
      repoId: d.id,
      fullName: d.owner + "/" + d.name,
      url: deps.origin + "/api/v3/repositories/" + String(d.id),
    };
  return found(deps, d, view);
}

/** The repository as GitHub shapes it, from its directory row and the Repo's answer. */
function found(deps: Deps, d: DirectoryRepo, view: RepoView): RepoFound {
  return {
    redirected: false,
    repository: repoShape(
      view.empty ? { ...view.repo, defaultBranch: null } : view.repo,
      {
        origin: deps.origin,
        owner: { id: d.ownerId, login: d.owner, type: d.ownerType },
        role: view.permission,
        cloneUrl: cloneUrl(deps.origin, d.owner, d.name),
        protectedRefs: view.protectedRefs,
      },
    ),
    version: view.repo.version,
  };
}

/**
 * `GET /repositories/:id`, where a moved repository's 301 points. Calls: directory reposByIds,
 * then the Repo's GET / (2); its not-found covers one the caller can't read.
 */
export async function getRepoById(deps: Deps, id: number): Promise<RepoFound> {
  const d = (await reposByIds(deps.directory, [id])).get(id);
  if (d === undefined) throw notFound();
  return found(deps, d, await deps.repo.get({ repoId: d.id }));
}
