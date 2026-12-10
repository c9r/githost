// Navigation registries: the global sections, the create menu, the avatar menu and the
// repository tabs. Every entry says whether its page exists (`enabled`); a disabled entry is
// never rendered, so nothing in the shell leads to a dead end. A stream that ships a page flips
// its entry to enabled (or makes it conditional) here, in the same landing. docs/UI.md, "Adding a
// repository tab".
import type { Me, RepoPermissions, Role } from "./api";
import { viewerCan } from "./can";
import {
  activityPath,
  agentsPath,
  dashboardPath,
  notificationsPath,
  profilePath,
  pullsPath,
  repoActionsPath,
  repoIssuesPath,
  repoPath,
  repoPullsPath,
  repoSettingsPath,
  reposPath,
  settingsPath,
} from "./format";
import type { IconName } from "../components/icons";

/** The global sections, shown in the navigation drawer (and, wide, beside the brand). */
export type SectionKey = "home" | "repos" | "pulls" | "agents" | "activity";
export interface Section {
  key: SectionKey;
  label: string;
  href: string;
  icon: IconName;
}
export const SECTIONS: readonly Section[] = [
  { key: "home", label: "Needs you", href: dashboardPath(), icon: "inbox" },
  { key: "repos", label: "Repositories", href: reposPath(), icon: "repo" },
  { key: "pulls", label: "Pull requests", href: pullsPath(), icon: "git-pull-request" },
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
    { label: "New repository", href: "/new", icon: "repo", enabled: false },
    { label: "New agent", href: settingsPath("agents"), icon: "cpu", enabled: false },
    { label: "New organization", href: "/organizations/new", icon: "organization", enabled: false },
  ];
  return all.filter((l) => l.enabled && (me.admin || l.href !== "/new"));
}

/** The avatar menu, after the "signed in as" header. Sign out is a form, rendered separately. */
export function avatarMenu(me: Me): MenuLink[] {
  const all: MenuLink[] = [
    { label: "Your profile", href: profilePath(me.name), icon: "person", enabled: true },
    { label: "Your repositories", href: reposPath(), icon: "repo", enabled: true },
    { label: "Notifications", href: notificationsPath(), icon: "bell", enabled: true },
    { label: "Settings", href: settingsPath(), icon: "gear", enabled: false },
  ];
  return all.filter((l) => l.enabled);
}

/** What a repository tab can know about its repository when deciding to show itself. */
export interface RepoTabContext {
  name: string;
  role: Role | string | null;
  permissions?: RepoPermissions | null;
  openPulls?: number | null;
  openIssues?: number | null;
}

export type RepoTabKey = "code" | "issues" | "pulls" | "actions" | "settings";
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
 * The repository tabs, in order. Code: overview, files, commits and the ref log. Pull requests:
 * today's reviews. Issues and Actions: registered for collab and ci, who enable them when their
 * pages land. Settings: the read-only settings page, for administrators.
 */
export const REPO_TABS: readonly RepoTab[] = [
  { key: "code", label: "Code", icon: "code", href: repoPath, enabled: true },
  { key: "issues", label: "Issues", icon: "issue-opened", href: (r) => repoIssuesPath(r), count: (c) => c.openIssues, enabled: true },
  { key: "pulls", label: "Pull requests", icon: "git-pull-request", href: repoPullsPath, count: (c) => c.openPulls, enabled: true },
  { key: "actions", label: "Actions", icon: "play", href: repoActionsPath, enabled: true },
  { key: "settings", label: "Settings", icon: "gear", href: repoSettingsPath, enabled: (c) => viewerCan(c, "settings:write") },
];

export function repoTabs(ctx: RepoTabContext): (RepoTab & { url: string; n: number | null })[] {
  return REPO_TABS.filter((t) => (typeof t.enabled === "function" ? t.enabled(ctx) : t.enabled)).map((t) => ({
    ...t,
    url: t.href(ctx.name),
    n: t.count?.(ctx) ?? null,
  }));
}

/** The Code tab's own sub-navigation (until code's browser replaces it). */
export type CodeViewKey = "overview" | "files" | "branches" | "commits" | "compare" | "log";
/** `enabled: false` until the page exists (code-browse flips `branches` when it ships). */
export const CODE_VIEWS: readonly { key: CodeViewKey; label: string; icon: IconName; href: (repo: string) => string; enabled: boolean }[] = [
  { key: "overview", label: "Overview", icon: "home", href: repoPath, enabled: true },
  { key: "files", label: "Files", icon: "file-directory-fill", href: (r) => `${repoPath(r)}/tree`, enabled: true },
  { key: "branches", label: "Branches", icon: "git-branch", href: (r) => `${repoPath(r)}/branches`, enabled: false },
  { key: "commits", label: "Commits", icon: "git-commit", href: (r) => `${repoPath(r)}/commits`, enabled: true },
  { key: "compare", label: "Compare", icon: "git-compare", href: (r) => `${repoPath(r)}/compare`, enabled: true },
  { key: "log", label: "Ref log", icon: "history", href: (r) => `${repoPath(r)}/log`, enabled: true },
];
