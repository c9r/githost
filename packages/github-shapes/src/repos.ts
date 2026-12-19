// GitHub's repository JSON (docs/api/v3.md), from Repo's own value (apps/repo's Repo.Val) and the
// names a front resolved for it. Our additions are extra fields only.
import { nodeId } from "./ids.ts";
import { permissionsOf, type Role } from "./permissions.ts";
import { iso } from "./time.ts";
import { simpleUser, type Account } from "./users.ts";

/** The parts of Repo's value the repository shape reads (structurally Repo.Val's fields). */
export interface RepoFacts {
  readonly repoId: number;
  readonly name: string;
  readonly visibility: "public" | "private" | "internal";
  readonly description: string | null;
  readonly homepage: string | null;
  /** A branch name (a `refs/heads/` prefix is taken off); null for an empty repository, as GitHub. */
  readonly defaultBranch: string | null;
  readonly parentId: number | null;
  readonly settings: {
    readonly hasIssues: boolean;
    readonly hasProjects: boolean;
    readonly hasWiki: boolean;
    readonly archived: boolean;
    /** How pulls may be merged; absent where the facts come without them (a webhook's). */
    readonly allowMergeCommit?: boolean;
    readonly allowSquashMerge?: boolean;
    readonly allowRebaseMerge?: boolean;
    readonly allowAutoMerge?: boolean;
    readonly deleteBranchOnMerge?: boolean;
    readonly publicStatuses?: boolean;
    /** GitHub's secret_scanning_push_protection; absent where the facts come without it. */
    readonly secretScanningPushProtection?: boolean;
  };
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly pushedAt: number | null;
}

/** What a repository's shape needs besides Repo's value. */
export interface RepoShaping {
  readonly origin: string;
  readonly owner: Account;
  /** The caller's role (null: none, as for an anonymous reader of a public repository). */
  readonly role: Role | null;
  /** The clone URL git answers at. */
  readonly cloneUrl: string;
  /** Our addition: protected ref patterns, when the route shows them. */
  readonly protectedRefs?: readonly string[] | undefined;
  /** Its public forks, where the facts come with them (the Repo's view); else 0. */
  readonly forksCount?: number | undefined;
}

/** A repository's web page. */
export const repoHtmlUrl = (
  origin: string,
  owner: string,
  name: string,
): string =>
  origin + "/" + encodeURIComponent(owner) + "/" + encodeURIComponent(name);

/** The links every one of GitHub's repository objects carries, from its API address. */
const repoLinks = (api: string) => ({
  archive_url: api + "/{archive_format}{/ref}",
  assignees_url: api + "/assignees{/user}",
  blobs_url: api + "/git/blobs{/sha}",
  branches_url: api + "/branches{/branch}",
  collaborators_url: api + "/collaborators{/collaborator}",
  comments_url: api + "/comments{/number}",
  commits_url: api + "/commits{/sha}",
  compare_url: api + "/compare/{base}...{head}",
  contents_url: api + "/contents/{+path}",
  contributors_url: api + "/contributors",
  deployments_url: api + "/deployments",
  downloads_url: api + "/downloads",
  events_url: api + "/events",
  forks_url: api + "/forks",
  git_commits_url: api + "/git/commits{/sha}",
  git_refs_url: api + "/git/refs{/sha}",
  git_tags_url: api + "/git/tags{/sha}",
  hooks_url: api + "/hooks",
  issue_comment_url: api + "/issues/comments{/number}",
  issue_events_url: api + "/issues/events{/number}",
  issues_url: api + "/issues{/number}",
  keys_url: api + "/keys{/key_id}",
  labels_url: api + "/labels{/name}",
  languages_url: api + "/languages",
  merges_url: api + "/merges",
  milestones_url: api + "/milestones{/number}",
  notifications_url: api + "/notifications{?since,all,participating}",
  pulls_url: api + "/pulls{/number}",
  releases_url: api + "/releases{/id}",
  stargazers_url: api + "/stargazers",
  statuses_url: api + "/statuses/{sha}",
  subscribers_url: api + "/subscribers",
  subscription_url: api + "/subscription",
  tags_url: api + "/tags",
  teams_url: api + "/teams",
  trees_url: api + "/git/trees{/sha}",
});

/**
 * GitHub's full repository object without a reader's permissions: what a webhook carries, which
 * goes to no one in particular.
 */
export function repoUnscopedShape(
  r: RepoFacts,
  s: Pick<RepoShaping, "origin" | "owner" | "cloneUrl" | "forksCount">,
) {
  const full = s.owner.login + "/" + r.name;
  const api = s.origin + "/api/v3/repos/" + full;
  return {
    id: r.repoId,
    node_id: nodeId("Repository", {
      id: r.repoId,
      owner: s.owner.login,
      name: r.name,
    }),
    name: r.name,
    full_name: full,
    private: r.visibility !== "public",
    owner: simpleUser(s.origin, s.owner),
    html_url: repoHtmlUrl(s.origin, s.owner.login, r.name),
    description: r.description,
    fork: r.parentId !== null,
    url: api,
    ...repoLinks(api),
    git_url: s.cloneUrl,
    ssh_url: null,
    clone_url: s.cloneUrl,
    svn_url: null,
    mirror_url: null,
    homepage: r.homepage,
    size: 0,
    stargazers_count: 0,
    watchers_count: 0,
    forks_count: s.forksCount ?? 0,
    open_issues_count: 0,
    forks: s.forksCount ?? 0,
    open_issues: 0,
    watchers: 0,
    license: null,
    is_template: false,
    web_commit_signoff_required: false,
    custom_properties: {},
    language: null,
    has_issues: r.settings.hasIssues,
    has_projects: r.settings.hasProjects,
    has_wiki: r.settings.hasWiki,
    has_pages: false,
    has_downloads: false,
    archived: r.settings.archived,
    disabled: false,
    visibility: r.visibility,
    topics: [],
    default_branch:
      r.defaultBranch === null
        ? null
        : r.defaultBranch.replace(/^refs\/heads\//, ""),
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
    pushed_at: iso(r.pushedAt),
  };
}

/**
 * The merge settings GitHub shows an administrator on a repository read (`allow_auto_merge` and
 * the rest), so whoever can set them can read back what they set. Empty for anyone else, or where
 * the facts don't carry them.
 */
function mergeSettingsShape(r: RepoFacts, role: Role | null) {
  const t = r.settings;
  if (
    role !== "admin" ||
    t.allowMergeCommit === undefined ||
    t.allowSquashMerge === undefined ||
    t.allowRebaseMerge === undefined ||
    t.allowAutoMerge === undefined ||
    t.deleteBranchOnMerge === undefined
  )
    return {};
  return {
    allow_merge_commit: t.allowMergeCommit,
    allow_squash_merge: t.allowSquashMerge,
    allow_rebase_merge: t.allowRebaseMerge,
    allow_auto_merge: t.allowAutoMerge,
    delete_branch_on_merge: t.deleteBranchOnMerge,
    // Ours (docs/api/statuses.md).
    ...(t.publicStatuses === undefined
      ? {}
      : { public_agent_statuses: t.publicStatuses }),
  };
}

/**
 * GitHub's `security_and_analysis`, shown to an administrator as GitHub shows it. Secret scanning (githost's own
 * credentials, on every write, ended when found) is always on; push protection is the repository's setting.
 * Empty for anyone else, or where the facts don't carry it.
 */
function securityShape(r: RepoFacts, role: Role | null) {
  const push = r.settings.secretScanningPushProtection;
  if (role !== "admin" || push === undefined) return {};
  return {
    security_and_analysis: {
      secret_scanning: { status: "enabled" },
      secret_scanning_push_protection: {
        status: push ? "enabled" : "disabled",
      },
    },
  };
}

/** GitHub's full repository object. */
export function repoShape(r: RepoFacts, s: RepoShaping) {
  return {
    ...repoUnscopedShape(r, s),
    ...mergeSettingsShape(r, s.role),
    ...securityShape(r, s.role),
    permissions: permissionsOf(s.role),
    // Ours.
    role_name: s.role,
    ...(s.protectedRefs === undefined
      ? {}
      : { protected_refs: s.protectedRefs }),
  };
}

/** A repository as a listing names it (a Tenant's directory entry): no Repo value behind it. */
export interface RepoListed {
  readonly repoId: number;
  readonly name: string;
  readonly visibility: "public" | "private" | "internal";
  readonly createdAt: number;
  /** The reader's role, as the listing computed it (null: none). */
  readonly role: Role | null;
}

/**
 * A repository as its names alone settle it, for a value that carries no visibility (a watch):
 * the minimal repository's fields but `private` and `visibility`.
 */
export function repoNamedShape(
  r: { readonly repoId: number; readonly name: string },
  s: {
    readonly origin: string;
    readonly owner: Account;
    readonly cloneUrl: string;
  },
) {
  const full = s.owner.login + "/" + r.name;
  const api = s.origin + "/api/v3/repos/" + full;
  return {
    id: r.repoId,
    node_id: nodeId("Repository", {
      id: r.repoId,
      owner: s.owner.login,
      name: r.name,
    }),
    name: r.name,
    full_name: full,
    owner: simpleUser(s.origin, s.owner),
    html_url: repoHtmlUrl(s.origin, s.owner.login, r.name),
    url: api,
    ...repoLinks(api),
    git_url: s.cloneUrl,
    clone_url: s.cloneUrl,
  };
}

/**
 * GitHub's minimal repository (a notification's, an event's): names and visibility, nothing a
 * Repo value would have to settle.
 */
export function repoMinimalShape(
  r: {
    readonly repoId: number;
    readonly name: string;
    readonly visibility: RepoListed["visibility"];
  },
  s: {
    readonly origin: string;
    readonly owner: Account;
    readonly cloneUrl: string;
  },
) {
  return {
    ...repoNamedShape(r, s),
    private: r.visibility !== "public",
    visibility: r.visibility,
  };
}

/**
 * What a listing knows of a repository beyond its names (the Tenant's directory, from Repo's
 * repo/facts): a list item says each as GitHub's repository object does.
 */
export interface RepoListedFacts {
  readonly description: string | null;
  /** A bare branch name or a full ref; null before the first push. */
  readonly defaultBranch: string | null;
  /** The repository this is a fork of; null when it isn't one. */
  readonly parentId: number | null;
  readonly updatedAt: number;
  readonly pushedAt: number | null;
}

/**
 * GitHub's repository, for lists read from a listing rather than from each Repo: the fields the
 * listing settles (its names, visibility, creation and the reader's role) and, where the listing
 * carries them, its facts (description, fork, default branch, update and push times). A listing
 * without facts (a team's) leaves those out rather than guess them.
 */
export function repoListShape(
  r: RepoListed | (RepoListed & RepoListedFacts),
  s: {
    readonly origin: string;
    readonly owner: Account;
    readonly cloneUrl: string;
  },
) {
  return {
    ...repoMinimalShape(r, s),
    ...("defaultBranch" in r
      ? {
          description: r.description,
          fork: r.parentId !== null,
          default_branch:
            r.defaultBranch === null
              ? null
              : r.defaultBranch.replace(/^refs\/heads\//, ""),
          updated_at: iso(r.updatedAt),
          pushed_at: iso(r.pushedAt),
        }
      : {}),
    created_at: iso(r.createdAt),
    permissions: permissionsOf(r.role),
    // Ours.
    role_name: r.role,
  };
}
