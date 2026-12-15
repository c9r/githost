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
import { flag, invalid, oneOf, text, type Body } from "./body.ts";
import { repoShape } from "@githost/github-shapes/repos";
import type { Deps } from "./deps.ts";
import { cloneUrl, notFound, orgNamed, signedIn } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getRepo: 2,
  getRepoById: 2,
  createUserRepo: 3,
  createOrgRepo: 4,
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
export function found(deps: Deps, d: DirectoryRepo, view: RepoView): RepoFound {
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

/**
 * repo's create on the front's S(create) claim on the caller's seal, which only the front can sign:
 * api passes repo-service-client's createRepo with that access. Structural, so rest doesn't take
 * on repo's service module.
 */
export type RepoCreate = (body: {
  readonly owner: { readonly id: number };
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly description: string | undefined;
}) => Promise<{ readonly repoId: number }>;

/**
 * `POST /user/repos {name, private?, visibility?, description?}`: a repository under the caller's
 * own account. repo's service makes it on the front's S(create) claim on the caller's seal
 * (`create`), and answers 422 for a name taken. GitHub's other
 * options (auto_init, templates, merge settings) aren't taken yet, so a body with them is refused.
 * Calls: repo's POST /repos (1), the new row in the directory (1), the Repo's GET / (1).
 */
export async function createUserRepo(
  deps: Deps,
  create: RepoCreate,
  b: Body,
): Promise<RepoFound> {
  const viewer = signedIn(deps);
  return await createUnder(deps, create, viewer.accountId, b);
}

/**
 * `POST /orgs/:org/repos {name, private?, visibility?, description?}`: a repository in the org. The
 * org's Tenant decides whether the caller may create there (an owner or a member, or the org's own
 * agent) as repo's service reserves the slot, so a refusal is its 403 and no call of rest's.
 * Calls: directory accountByLogin (1), then as POST /user/repos (3).
 */
export async function createOrgRepo(
  deps: Deps,
  create: RepoCreate,
  login: string,
  b: Body,
): Promise<RepoFound> {
  signedIn(deps);
  const org = await orgNamed(deps, login);
  if (
    org.login.toLowerCase() === ACCEPTANCE_ORG &&
    visibilityOf(b) === "public"
  )
    throw invalid("acceptance repositories are always private");
  return await createUnder(deps, create, org.id, b);
}

/** The acceptance interface's org: its repositories are always private, as on main. */
const ACCEPTANCE_ORG = "acceptance";

/**
 * The visibility a create asks for: `visibility`, else `private`, else private. GitHub defaults to
 * public; githost defaults to private, as main did, so a client that says nothing publishes nothing.
 */
function visibilityOf(b: Body): "public" | "private" {
  const priv = flag(b, "private");
  return (
    oneOf(b, "visibility", ["public", "private"] as const) ??
    (priv === false ? "public" : "private")
  );
}

/** A create under `ownerId` from GitHub's body, and the new repository as GitHub answers it. */
async function createUnder(
  deps: Deps,
  create: RepoCreate,
  ownerId: number,
  b: Body,
): Promise<RepoFound> {
  const name = text(b, "name");
  if (name === undefined || name === "") throw invalid("name is required");
  for (const k of [
    "auto_init",
    "gitignore_template",
    "license_template",
    "team_id",
  ])
    if (b[k] !== undefined) throw invalid(k + " isn't supported yet");
  const visibility = visibilityOf(b);
  const created = await create({
    owner: { id: ownerId },
    name,
    visibility,
    description: text(b, "description"),
  });
  const d = (await reposByIds(deps.directory, [created.repoId])).get(
    created.repoId,
  );
  if (d === undefined) throw notFound();
  return found(deps, d, await deps.repo.get({ repoId: d.id }));
}
