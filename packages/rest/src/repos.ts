// Repositories (docs/api/v3.md): `GET /repos/:owner/:repo`, ported from the gateway's
// api/v3-repos.ts repoNow. The name resolves in the directory (old names included); the Repo
// object answers the repository and the caller's permission, and its not-found covers one the
// caller may not read, so rest never decides visibility.

import * as CommitsClient from "@githost/repo/commits-client";
import {
  accountsByIds,
  repoByName,
  reposByIds,
  type DirectoryRepo,
} from "@githost/directory/read";
import type { Edit as RepoEdit, View as RepoView } from "@githost/repo/repo";
import * as RepoClient from "@githost/repo/repo-client";
import { HttpError } from "@githost/lib/http-error";
import { flag, invalid, oneOf, text, type Body } from "./body.ts";
import { repoShape } from "@githost/github-shapes/repos";
import { homeOf, type Deps } from "./deps.ts";
import { cloneUrl, notFound, orgNamed, signedIn } from "./names.ts";

/** What a fork's `parent` and `source` cost (withNetwork): their directory rows (1), each Repo (2). */
export const NETWORK_CALLS = 3;

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getRepo: 2 + NETWORK_CALLS,
  getRepoById: 2 + NETWORK_CALLS,
  createUserRepo: 4,
  createOrgRepo: 5,
  editRepo: 4 + NETWORK_CALLS,
  deleteRepo: 2,
} as const;

type RepoShape = ReturnType<typeof repoShape>;

/** The repository, and the version api derives its ETag from. */
export interface RepoFound {
  readonly redirected: false;
  /** GitHub's repository; a fork's has `parent` and `source`, each where the caller reads it. */
  readonly repository: RepoShape & {
    readonly parent?: RepoShape;
    readonly source?: RepoShape;
  };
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
 * Calls: directory repoByName, then the Repo's GET / (2); a fork's parent and source (NETWORK_CALLS).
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
  return await withNetwork(deps, d, view);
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
        forksCount: view.forksCount,
      },
    ),
    version: view.repo.version,
  };
}

/**
 * `found`, with a fork's `parent` and `source` as GitHub's full repositories, each shaped for the
 * caller and left out where the caller can't read it. `source` is the repository the network grew
 * from, the parent itself for a fork of an original. Calls: none for a repository that isn't a
 * fork; else the directory rows (1) and each one's Repo (1 or 2): NETWORK_CALLS.
 */
export async function withNetwork(
  deps: Deps,
  d: DirectoryRepo,
  view: RepoView,
): Promise<RepoFound> {
  const own = found(deps, d, view);
  const parentId = view.repo.parentId;
  if (parentId === null) return own;
  const sourceId = view.sourceId ?? parentId;
  const ids = [...new Set([parentId, sourceId])];
  const [rows, views] = await Promise.all([
    reposByIds(deps.directory, ids),
    Promise.all(ids.map((id) => readable(deps, id))),
  ]);
  const shaped = (id: number): RepoShape | undefined => {
    const row = rows.get(id);
    const v = views[ids.indexOf(id)];
    return row === undefined || v === undefined
      ? undefined
      : found(deps, row, v).repository;
  };
  return related(own, shaped(parentId), shaped(sourceId));
}

/** The Repo's view of `id` for the caller, or undefined where the caller can't read it. 1 call. */
export async function readable(
  deps: Deps,
  id: number,
): Promise<RepoView | undefined> {
  try {
    return await deps.repo.get({ repoId: id });
  } catch (error) {
    // One the caller can't read is left out, as GitHub leaves out what it doesn't show.
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
}

/** `own` with a fork's `parent` and `source`, each where there is one. */
export function related(
  own: RepoFound,
  parent: RepoShape | undefined,
  source: RepoShape | undefined,
): RepoFound {
  return {
    ...own,
    repository: {
      ...own.repository,
      ...(parent === undefined ? {} : { parent }),
      ...(source === undefined ? {} : { source }),
    },
  };
}

/**
 * `GET /repositories/:id`, where a moved repository's 301 points. Calls: directory reposByIds,
 * then the Repo's GET / (2); its not-found covers one the caller can't read.
 */
export async function getRepoById(deps: Deps, id: number): Promise<RepoFound> {
  const d = (await reposByIds(deps.directory, [id])).get(id);
  if (d === undefined) throw notFound();
  return await withNetwork(deps, d, await deps.repo.get({ repoId: d.id }));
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
  readonly homepage?: string | undefined;
  /** What GitHub's settings fields ask for, by the Repo's names; absent: the defaults. */
  readonly settings?: RepoEdit["settings"];
}) => Promise<{ readonly repoId: number }>;

/**
 * `POST /user/repos {name, private?, visibility?, description?, homepage?, and GitHub's settings:
 * has_issues?, allow_auto_merge?, delete_branch_on_merge?, …}`: a repository under the caller's
 * own account. repo's service makes it on the front's S(create) claim on the caller's seal
 * (`create`), and answers 422 for a name taken. `auto_init: true` gives it a first commit on its
 * default branch with a README.md, as GitHub's does. GitHub's other options (templates, commit
 * titles) aren't taken, so a body that asks for one is refused.
 * Calls: repo's POST /repos (1), the first commit with auto_init (1), the new row in the directory
 * (1), the Repo's GET / (1).
 */
export async function createUserRepo(
  deps: Deps,
  create: RepoCreate,
  b: Body,
): Promise<RepoFound> {
  const viewer = signedIn(deps);
  return await createUnder(deps, create, homeOf(viewer), b);
}

/**
 * `POST /orgs/:org/repos`, with POST /user/repos' body: a repository in the org. The
 * org's Tenant decides whether the caller may create there (an owner only, main's rule) as repo's
 * service reserves the slot, so a refusal is its 403 and no call of rest's.
 * Calls: directory accountByLogin (1), then as POST /user/repos (4).
 */
export async function createOrgRepo(
  deps: Deps,
  create: RepoCreate,
  login: string,
  b: Body,
): Promise<RepoFound> {
  signedIn(deps);
  const org = await orgNamed(deps, login);
  return await createInOrg(deps, create, org, b);
}

/**
 * GraphQL's createRepository with an `ownerId`: the caller's own account (an agent's is its
 * owner's, where it creates anyway) as POST /user/repos, an organization as POST /orgs/:org/repos;
 * anyone else's account is refused. Calls: for an organization, directory accountsByIds (1); then
 * as POST /user/repos (4).
 */
export async function createOwnedRepo(
  deps: Deps,
  create: RepoCreate,
  ownerId: number,
  b: Body,
): Promise<RepoFound> {
  const viewer = signedIn(deps);
  if (ownerId === viewer.accountId || ownerId === homeOf(viewer))
    return await createUnder(deps, create, homeOf(viewer), b);
  const owner = (await accountsByIds(deps.directory, [ownerId])).get(ownerId);
  if (owner?.type !== "Organization")
    throw invalid(
      "a repository is made in your own account (an agent's, in its owner's) or in an organization",
    );
  return await createInOrg(deps, create, owner, b);
}

/** A create in `org`: its Tenant decides whether the caller may (repo's service, at the slot). */
async function createInOrg(
  deps: Deps,
  create: RepoCreate,
  org: { readonly id: number; readonly login: string },
  b: Body,
): Promise<RepoFound> {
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
  // Never dropped: whoever asked would think those people had access.
  for (const k of ["admins", "writers", "readers", "collaborators"])
    if (b[k] !== undefined)
      throw invalid(
        k +
          " isn't taken here: once it's made, add each with PUT /repos/{owner}/{repo}/collaborators/{username}",
      );
  // A field asking for nothing (auto_init: false, as clients send their defaults) is no ask.
  const unknown = Object.keys(b).filter(
    (k) =>
      !(CREATABLE as readonly string[]).includes(k) &&
      b[k] !== false &&
      b[k] !== null &&
      b[k] !== "",
  );
  if (unknown.length > 0)
    throw invalid("unsupported fields: " + unknown.join(", "));
  const homepage = text(b, "homepage");
  const settings = settingsOf(b);
  const visibility = visibilityOf(b);
  const autoInit = flag(b, "auto_init") === true;
  const description = text(b, "description");
  const created = await create({
    owner: { id: ownerId },
    name,
    visibility,
    description,
    ...(homepage === undefined || homepage === "" ? {} : { homepage }),
    ...(settings === undefined ? {} : { settings }),
  });
  // GitHub's README: the name as its title, and the description under it when there is one. The
  // caller makes the commit, on their own seal, as anything they commit through the API.
  if (autoInit)
    await CommitsClient.commitFiles(deps.collab, created.repoId, {
      message: "Initial commit",
      edits: [
        {
          path: "README.md",
          content:
            "# " +
            name +
            "\n" +
            (description === undefined || description === ""
              ? ""
              : "\n" + description + "\n"),
          base: null,
        },
      ],
    });
  const d = (await reposByIds(deps.directory, [created.repoId])).get(
    created.repoId,
  );
  if (d === undefined) throw notFound();
  return found(deps, d, await deps.repo.get({ repoId: d.id }));
}

/** The fields `PATCH /repos/:owner/:repo` takes; any other is refused, as main refused it. */
/** GitHub's repository settings and one of ours, each a boolean, and the Repo's name for it. */
const SETTING_FIELDS = [
  ["has_issues", "hasIssues"],
  ["has_projects", "hasProjects"],
  ["has_wiki", "hasWiki"],
  ["archived", "archived"],
  ["allow_merge_commit", "allowMergeCommit"],
  ["allow_squash_merge", "allowSquashMerge"],
  ["allow_rebase_merge", "allowRebaseMerge"],
  ["allow_auto_merge", "allowAutoMerge"],
  ["delete_branch_on_merge", "deleteBranchOnMerge"],
  // Ours: agents' statuses for everyone who can read the repository (docs/api/statuses.md).
  ["public_agent_statuses", "publicStatuses"],
] as const;

const EDITABLE = [
  "name",
  "description",
  "homepage",
  "private",
  "visibility",
  "default_branch",
  "security_and_analysis",
  ...SETTING_FIELDS.map(([field]) => field),
] as const;

/**
 * GitHub's `security_and_analysis` in an edit, as the Repo's setting: `secret_scanning_push_protection` turns push
 * protection on or off; `secret_scanning` is always on (a githost credential found anywhere is ended), so it takes
 * `enabled` alone. GitHub's other features githost doesn't have, and naming one is refused, never ignored.
 * Undefined when the edit doesn't name it.
 */
function securityOf(b: Body): boolean | undefined {
  const v = b.security_and_analysis;
  if (v === undefined || v === null) return undefined;
  const statusOf = (x: unknown): unknown =>
    typeof x === "object" && x !== null ? Reflect.get(x, "status") : undefined;
  if (typeof v !== "object" || Array.isArray(v))
    throw invalid("security_and_analysis must be an object");
  let push: boolean | undefined;
  for (const [k, x] of Object.entries(v)) {
    const status = statusOf(x);
    if (status !== "enabled" && status !== "disabled")
      throw invalid(
        `security_and_analysis.${k}.status must be enabled or disabled`,
      );
    if (k === "secret_scanning_push_protection") push = status === "enabled";
    else if (k === "secret_scanning") {
      if (status === "disabled")
        throw invalid(
          "security_and_analysis.secret_scanning: githost always looks for its own credentials and ends one it finds, so it can't be disabled",
        );
    } else
      throw invalid(
        `security_and_analysis.${k}: githost has secret_scanning and secret_scanning_push_protection, not ${k}`,
      );
  }
  return push;
}

/**
 * The fields a create takes: an edit's, but for what a new repository can't have yet, and
 * `auto_init`.
 */
const CREATABLE = [
  ...EDITABLE.filter(
    (k) =>
      k !== "default_branch" &&
      k !== "archived" &&
      k !== "security_and_analysis",
  ),
  "auto_init",
] as const;

/** GitHub's settings fields in `b`, by the Repo's names; undefined without any. */
function settingsOf(b: Body): RepoEdit["settings"] {
  const settings: Partial<Record<(typeof SETTING_FIELDS)[number][1], boolean>> =
    {};
  for (const [field, key] of SETTING_FIELDS) {
    const v = flag(b, field);
    if (v !== undefined) settings[key] = v;
  }
  return Object.keys(settings).length === 0 ? undefined : settings;
}

/** A description: at most 350 characters, as main held it; null or "" clears it. */
const MAX_DESCRIPTION = 350;

/** GitHub's PATCH body as the Repo's edit: 422 for a field githost doesn't take, or a bad value. */
function editOf(b: Body): RepoEdit {
  const unknown = Object.keys(b).filter(
    (k) => !(EDITABLE as readonly string[]).includes(k),
  );
  if (unknown.length > 0)
    throw invalid("unsupported fields: " + unknown.join(", "));
  const description = b.description === null ? null : text(b, "description");
  if (
    description !== null &&
    description !== undefined &&
    description.length > MAX_DESCRIPTION
  )
    throw invalid(
      "description must be a string of at most " +
        String(MAX_DESCRIPTION) +
        " characters",
    );
  const homepage = b.homepage === null ? null : text(b, "homepage");
  const priv = flag(b, "private");
  const visibility =
    oneOf(b, "visibility", ["public", "private"] as const) ??
    (priv === undefined ? undefined : priv ? "private" : "public");
  const name = text(b, "name");
  if (name === "") throw invalid("name can't be empty");
  const defaultBranch = text(b, "default_branch");
  if (defaultBranch === "" || defaultBranch?.startsWith("refs/") === true)
    throw invalid("default_branch must be a branch name");
  const pushProtection = securityOf(b);
  const named = settingsOf(b);
  const settings =
    pushProtection === undefined
      ? named
      : { ...named, secretScanningPushProtection: pushProtection };
  return {
    ...(settings === undefined ? {} : { settings }),
    ...(name === undefined ? {} : { name }),
    ...(description === undefined
      ? {}
      : { description: description === "" ? null : description }),
    ...(homepage === undefined
      ? {}
      : { homepage: homepage === "" ? null : homepage }),
    ...(visibility === undefined ? {} : { visibility }),
    ...(defaultBranch === undefined ? {} : { defaultBranch }),
  };
}

/**
 * `PATCH /repos/:owner/:repo {name?, description?, homepage?, private?, visibility?,
 * default_branch?, and GitHub's settings: has_issues?, allow_auto_merge?, delete_branch_on_merge?, …}`: the Repo edits it on the caller's seal, holding members:admin, an existing
 * default branch, a fork's visibility and the acceptance org's privacy; the repository answered as
 * GitHub's. Calls: directory repoByName (1), the Repo's PATCH / (1), its GET / (1).
 */
export async function editRepo(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<RepoFound> {
  signedIn(deps);
  const edit = editOf(b);
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const after = await RepoClient.edit(deps.collab, d.id, edit);
  const view = await deps.repo.get({ repoId: d.id });
  return await withNetwork(
    deps,
    { ...d, name: after.name, redirected: false },
    view,
  );
}

/**
 * `DELETE /repos/:owner/:repo`: the Repo deletes it on the caller's seal (members:admin), restorable
 * for 90 days. Calls: directory repoByName (1), the Repo's DELETE / (1).
 */
export async function deleteRepo(
  deps: Deps,
  owner: string,
  name: string,
): Promise<void> {
  signedIn(deps);
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  await RepoClient.remove(deps.collab, d.id);
}
