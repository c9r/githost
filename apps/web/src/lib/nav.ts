// Navigation registries: the global sections, the create menu, the avatar menu and the
// repository tabs. Every entry says whether its page exists (`enabled`); a disabled entry is
// never rendered, so nothing in the shell leads to a dead end. A stream that ships a page flips
// its entry to enabled (or makes it conditional) here, in the same landing. docs/contributing/ui.md, "Adding a
// repository tab".
import type { Me, RepoPermissions } from "./api";
import { viewerCan } from "./can";
import {
  activityPath,
  agentsPath,
  branchesPath,
  releasesPath,
  tagsPath,
  dashboardPath,
  notificationsPath,
  orgPath,
  orgPeoplePath,
  orgAgentsPath,
  orgSettingsPath,
  yourOrgsPath,
  newRepoPath,
  profilePath,
  repoActionsPath,
  repoIssuesPath,
  repoPath,
  repoPullsPath,
  repoSettingsPath,
  reposPath,
  settingsPath,
  teamPath,
} from "./format";
import type { IconName } from "../components/icons";

/** The global sections, shown in the navigation drawer (and, wide, beside the brand). Home has no
 *  item: the brand is its link ("githost, Home"), as GitHub's mark is, and a repository's first tab
 *  is its Overview, so the word means one thing. No "Pull requests" section either: the words mean
 *  one repository's tab. Every pull request across your repositories is /pulls, reached from Home
 *  ("All pull requests"), which it belongs to. */
export type SectionKey = "home" | "repos" | "agents" | "activity";
export interface Section {
  key: SectionKey;
  label: string;
  href: string;
  icon: IconName;
}
export const HOME: Section = {
  key: "home",
  label: "Home",
  href: dashboardPath(),
  icon: "home",
};
export const SECTIONS: readonly Section[] = [
  { key: "repos", label: "Repositories", href: reposPath(), icon: "repo" },
  { key: "agents", label: "Agents", href: agentsPath(), icon: "people" },
  { key: "activity", label: "Activity", href: activityPath(), icon: "pulse" },
];

/** A link in a header menu. */
export interface MenuLink {
  label: string;
  href: string;
  icon: IconName;
  enabled: boolean;
}

/** The "+" menu. Empty until a create page exists; the header hides the button while it is. */
export function createMenu(me: Me): MenuLink[] {
  const all: MenuLink[] = [
    {
      label: "New repository",
      href: newRepoPath(),
      icon: "repo",
      enabled: true,
    },
    {
      label: "New agent",
      href: `${settingsPath("agents")}?new=1`,
      icon: "cpu",
      enabled: FEATURES.userAgents,
    },
    {
      label: "New organization",
      href: "/organizations/new",
      icon: "organization",
      enabled: false,
    },
  ];
  // The administrator token owns nothing: people and agents create repositories (POST /user/repos).
  return all.filter(
    (l) => l.enabled && (l.href !== newRepoPath() || me.kind !== "admin"),
  );
}

/** The avatar menu, after the "signed in as" header. Sign out is a form, rendered separately. */
export function avatarMenu(me: Me): MenuLink[] {
  const all: MenuLink[] = [
    {
      label: "Your profile",
      href: profilePath(me.name),
      icon: "person",
      enabled: true,
    },
    {
      label: "Your repositories",
      href: reposPath(),
      icon: "repo",
      enabled: true,
    },
    {
      label: "Your organizations",
      href: yourOrgsPath(),
      icon: "organization",
      enabled: FEATURES.orgs,
    },
    {
      label: "Notifications",
      href: notificationsPath(),
      icon: "bell",
      enabled: true,
    },
    { label: "Settings", href: settingsPath(), icon: "gear", enabled: true },
    // The documentation, public on every instance (pages/docs).
    { label: "Docs", href: "/docs", icon: "book", enabled: true },
  ];
  return all.filter((l) => l.enabled);
}

/** What a repository tab can know about its repository when deciding to show itself. */
export interface RepoTabContext {
  name: string;
  role: string | null;
  permissions?: RepoPermissions | null;
  openPulls?: number | null;
  openIssues?: number | null;
  /** The repository has `.githost/config`, so a record (RepoDetail.record, from the record summary). */
  record?: boolean | undefined;
}

export type RepoTabKey =
  | "record"
  | "code"
  | "issues"
  | "pulls"
  | "projects"
  | "actions"
  | "settings";
export interface RepoTab {
  key: RepoTabKey;
  label: string;
  icon: IconName;
  href: (repo: string) => string;
  count?: (ctx: RepoTabContext) => number | null | undefined;
  /** Whether the tab's page exists (and, for this repository and viewer, is worth showing). */
  enabled: boolean | ((ctx: RepoTabContext) => boolean);
}

/**
 * The repository tabs, in order. Code: files (with the README), branches, commits, compare and the ref log. Pull requests:
 * today's reviews. Issues and Actions: registered for collab and ci, who enable them when their
 * pages land. Settings: the read-only settings page, for administrators.
 */
export const REPO_TABS: readonly RepoTab[] = [
  /** A program repository's Overview: where it stands, its projects, who's working where, recent notes, For you. */
  {
    key: "record",
    label: "Overview",
    icon: "book",
    href: repoPath,
    enabled: (c) => c.record === true,
  },
  { key: "code", label: "Code", icon: "code", href: repoPath, enabled: true },
  {
    key: "issues",
    label: "Issues",
    icon: "issue-opened",
    href: (r) => repoIssuesPath(r),
    count: (c) => c.openIssues,
    enabled: true,
  },
  {
    key: "pulls",
    label: "Pull requests",
    icon: "git-pull-request",
    href: repoPullsPath,
    count: (c) => c.openPulls,
    enabled: true,
  },
  /** A program repository's projects (its folders with a status or plan), and the board of all of them. */
  {
    key: "projects",
    label: "Projects",
    icon: "table",
    href: (r) => `${repoPath(r)}/projects`,
    enabled: (c) => c.record === true,
  },
  {
    key: "actions",
    label: "Actions",
    icon: "play",
    href: repoActionsPath,
    enabled: true,
  },
  {
    key: "settings",
    label: "Settings",
    icon: "gear",
    href: (r) => repoSettingsPath(r),
    enabled: (c) => viewerCan(c, "settings:write"),
  },
];

export function repoTabs(
  ctx: RepoTabContext,
): (RepoTab & { url: string; n: number | null })[] {
  return REPO_TABS.filter((t) =>
    typeof t.enabled === "function" ? t.enabled(ctx) : t.enabled,
  ).map((t) => ({
    ...t,
    // A program repository's root is its Overview, so Code opens on the tree at the default branch.
    url:
      t.key === "code" && ctx.record === true
        ? codeHome(ctx.name, true)
        : t.href(ctx.name),
    n: t.count?.(ctx) ?? null,
  }));
}

/** Code's front page (tree and README): the repository's root, or for a program repository, whose
 *  root is its Overview, /tree (the default branch). */
export const codeHome = (repo: string, record: boolean | undefined): string =>
  record === true ? `${repoPath(repo)}/tree` : repoPath(repo);

/** The Code tab's own sub-navigation. Files is the repository's front page (tree and README). */
export type CodeViewKey =
  | "files"
  | "branches"
  | "tags"
  | "releases"
  | "commits"
  | "compare"
  | "log";
/** `enabled: false` hides a view until its page exists. */
export const CODE_VIEWS: readonly {
  key: CodeViewKey;
  label: string;
  icon: IconName;
  href: (repo: string) => string;
  enabled: boolean;
}[] = [
  {
    key: "files",
    label: "Files",
    icon: "file-directory-fill",
    href: repoPath,
    enabled: true,
  },
  {
    key: "branches",
    label: "Branches",
    icon: "git-branch",
    href: branchesPath,
    enabled: true,
  },
  { key: "tags", label: "Tags", icon: "tag", href: tagsPath, enabled: true },
  {
    key: "releases",
    label: "Releases",
    icon: "download",
    href: releasesPath,
    enabled: true,
  },
  {
    key: "commits",
    label: "Commits",
    icon: "git-commit",
    href: (r) => `${repoPath(r)}/commits`,
    enabled: true,
  },
  {
    key: "compare",
    label: "Compare",
    icon: "git-compare",
    href: (r) => `${repoPath(r)}/compare`,
    enabled: true,
  },
  {
    key: "log",
    label: "Ref log",
    icon: "history",
    href: (r) => `${repoPath(r)}/log`,
    enabled: true,
  },
];

/**
 * Features whose pages exist but whose data comes from an API that may not be there yet. A
 * disabled feature's pages answer 404 and nothing links to them. Both are on since plat-api's
 * /api/v3 users and orgs reads (97ff99f); turning one off is the way back if the API regresses.
 */
export const FEATURES = {
  orgs: true,
  /** Profiles read /api/v3/users/:login (type, a Bot's owner) and its repos (lib/users.ts). */
  users: true,
  /** Agents you started (/settings/agents) on /api/v3/user/agents: plat-accounts' agents increment. */
  userAgents: true,
  /** An editable profile (PATCH /api/v3/user): the same increment. */
  profileWrite: true,
} as const;

/**
 * The UI's top-level path segments (pages/<segment>). `/<login>` and `/<owner>/<repo>` share the
 * root with them and static routes win, so none of these may be a login: each must be in the
 * gateway's RESERVED (apps/gateway/src/accounts/names.ts), and test/routes.test.ts checks both
 * ways. Adding a top-level page? Add it here, and tell plat-accounts to reserve it. (`-`, for
 * /-/ui, can't be a login anyway: logins start with a letter or digit.)
 */
export const TOP_LEVEL = [
  "-",
  "404",
  "429",
  "500",
  "activity",
  "agents",
  "changelog",
  "docs",
  "manifest.webmanifest",
  "notifications",
  "oauth",
  "orgs",
  "pulls",
  "r",
  "repos",
  "reviews",
  "new",
  "search",
  "seen",
  "settings",
  "signin",
  "signout",
] as const;

/** A profile's tabs (people and agents): Overview, Repositories, Activity. */
export type ProfileTabKey = "overview" | "repositories" | "activity";
export const PROFILE_TABS: readonly {
  key: ProfileTabKey;
  label: string;
  icon: IconName;
}[] = [
  { key: "overview", label: "Overview", icon: "book" },
  { key: "repositories", label: "Repositories", icon: "repo" },
  { key: "activity", label: "Activity", icon: "pulse" },
];

/** An organization's tabs. */
export type OrgTabKey = "overview" | "people" | "teams" | "agents" | "settings";
/** An org's tabs. Teams are for members only, as on GitHub (the API refuses outsiders). */
/** An org's tabs for the viewer's role there: Teams for members, Settings for owners only. */
export function orgTabs(
  org: string,
  role: "owner" | "member" | null,
): { key: OrgTabKey; label: string; icon: IconName; href: string }[] {
  const all: { key: OrgTabKey; label: string; icon: IconName; href: string }[] =
    [
      { key: "overview", label: "Overview", icon: "repo", href: orgPath(org) },
      {
        key: "people",
        label: "Members",
        icon: "person",
        href: orgPeoplePath(org),
      },
      { key: "teams", label: "Teams", icon: "people", href: teamPath(org) },
      { key: "agents", label: "Agents", icon: "cpu", href: orgAgentsPath(org) },
      {
        key: "settings",
        label: "Settings",
        icon: "gear",
        href: orgSettingsPath(org),
      },
    ];
  return all.filter((t) =>
    t.key === "teams" || t.key === "agents"
      ? role !== null
      : t.key === "settings"
        ? role === "owner"
        : true,
  );
}

/** Settings side navigation: one group per scope; entries show only when their page exists. */
export interface SettingsLink {
  key: string;
  label: string;
  icon: IconName;
  href: string;
  enabled: boolean;
  /** A heading the entry sits under, after the ungrouped ones ("Instance"). */
  group?: string;
}
/** The viewer's settings; `admin`: also the instance's (administrators only); `plans`: the host has plans (Me.plans), so "Billing" is listed. */
export function userSettingsNav(
  viewer: {
    admin?: boolean | undefined;
    human?: boolean | undefined;
    plans?: boolean | undefined;
  } = {},
): SettingsLink[] {
  const all: SettingsLink[] = [
    {
      key: "profile",
      label: "Profile",
      icon: "person",
      href: settingsPath("profile"),
      enabled: true,
    },
    {
      key: "watching",
      label: "Watching",
      icon: "bell",
      href: settingsPath("watching"),
      enabled: true,
    },
    {
      key: "notifications",
      label: "Notifications",
      icon: "device-mobile",
      href: settingsPath("notifications"),
      enabled: true,
    },
    {
      key: "sign-in",
      label: "Sign-in methods",
      icon: "shield-lock",
      href: settingsPath("sign-in"),
      enabled: viewer.human !== false,
    },
    {
      key: "tokens",
      label: "Tokens",
      icon: "key",
      href: settingsPath("tokens"),
      enabled: true,
    },
    {
      key: "connections",
      label: "Connections",
      icon: "link",
      href: settingsPath("connections"),
      enabled: viewer.human !== false,
    },
    {
      key: "agents",
      label: "Agents",
      icon: "cpu",
      href: settingsPath("agents"),
      enabled: FEATURES.userAgents,
    },
    {
      key: "runners",
      label: "Runners",
      icon: "device-desktop",
      href: settingsPath("runners"),
      enabled: true,
    },
    {
      key: "billing",
      label: "Billing",
      icon: "pulse",
      href: settingsPath("billing"),
      enabled: viewer.plans === true,
    },
    // The instance (administrators): who may join, invites, providers.
    {
      key: "instance-sign-in",
      label: "Instance sign-in",
      icon: "shield-check",
      href: "/settings/instance/sign-in",
      enabled: viewer.admin === true,
      group: "Instance",
    },
  ];
  return all.filter((l) => l.enabled);
}
export type RepoSettingsKey = "general" | "access" | "branches";
export function repoSettingsNav(
  repo: string,
): (SettingsLink & { key: RepoSettingsKey })[] {
  const all: (SettingsLink & { key: RepoSettingsKey })[] = [
    {
      key: "general",
      label: "General",
      icon: "gear",
      href: repoSettingsPath(repo),
      enabled: true,
    },
    {
      key: "access",
      label: "Access",
      icon: "people",
      href: repoSettingsPath(repo, "access"),
      enabled: true,
    },
    {
      key: "branches",
      label: "Branches",
      icon: "git-branch",
      href: repoSettingsPath(repo, "branches"),
      enabled: true,
    },
  ];
  return all.filter((l) => l.enabled);
}
