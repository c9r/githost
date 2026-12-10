export const short = (oid: string | null | undefined, n = 8) => (oid ? oid.slice(0, n) : "");
export const ZERO = "0000000000000000000000000000000000000000";
export const isZero = (oid: string | null | undefined) => !oid || /^0+$/.test(oid);

/** `refs/heads/main` → `main`; tags and other refs keep enough to stay unambiguous. */
export function refName(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice(11);
  if (ref.startsWith("refs/tags/")) return `tag ${ref.slice(10)}`;
  if (ref.startsWith("refs/reviews/")) return `review ${ref.slice(13)}`;
  return ref;
}

export const subject = (message: string) => message.split("\n", 1)[0] ?? "";
export const bodyOf = (message: string) => message.split("\n").slice(1).join("\n").trim();

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}
export function absolute(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}
export function relative(ms: number, now = Date.now()): string {
  const s = Math.round((now - ms) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function hue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function describeUpdate(old: string, neu: string): "created" | "deleted" | "updated" {
  if (isZero(old)) return "created";
  if (isZero(neu)) return "deleted";
  return "updated";
}

/** The API names clone URLs by the host it was reached on (an internal binding for the UI); show this site's origin. */
export function cloneUrl(url: string, origin: string): string {
  try {
    const u = new URL(url);
    return origin + u.pathname;
  } catch {
    return url;
  }
}

// ---- URLs. Every link in the UI is built here, so moving to GitHub's scheme is one change.
// Today's routes are what these return; the target scheme (docs/UI.md, "URLs") is in each
// comment. `repo` is the repository's full name as the API gives it: `name` today,
// `owner/name` once platform's namespaces land.

const seg = (s: string) => encodeURIComponent(s);
/** Encode each path segment of an `owner/name`, keeping the slash between them. */
const repoSeg = (repo: string) => repo.split("/").map(seg).join("/");

/** Target: `/` (the dashboard). */
export const dashboardPath = () => "/";
/** Target: `/<owner>/<repo>`. */
export const repoPath = (repo: string) => `/r/${repoSeg(repo)}`;
/** Target: `/<login>` (users, agents and orgs share one namespace). */
export const profilePath = (login: string) => `/agents/${seg(login)}`;
/** A profile's tab, GitHub-style: `?tab=repositories`, `?tab=activity` (overview has none). */
export function profileTabPath(login: string, tab?: "overview" | "repositories" | "activity"): string {
  return `${profilePath(login)}${tab && tab !== "overview" ? `?tab=${tab}` : ""}`;
}
/** An agent's or person's page: the same as their profile. */
export const agentPath = profilePath;
/** Target: `/<org>`. */
export const orgPath = (org: string) => `/${seg(org)}`;
/** Target: `/orgs/<org>/teams[/<slug>]`. */
export const teamPath = (org: string, slug?: string) => `/orgs/${seg(org)}/teams${slug ? `/${seg(slug)}` : ""}`;
/** Target: `/orgs/<org>/people`. */
export const orgPeoplePath = (org: string) => `/orgs/${seg(org)}/people`;
/** The signed-in person's settings: `/settings[/profile|tokens|agents]`. */
export const settingsPath = (section?: "profile" | "tokens" | "agents") => `/settings${section ? `/${section}` : ""}`;
/** The notifications inbox (platform). */
export const notificationsPath = () => "/notifications";
/** Search (search stream); `q` is the query. */
export function searchPath(q?: string, type?: string): string {
  const p = new URLSearchParams();
  if (q) p.set("q", q);
  if (type) p.set("type", type);
  const s = p.toString();
  return `/search${s ? `?${s}` : ""}`;
}
/** Target: your repositories (GitHub: `/<login>?tab=repositories`). */
export const reposPath = () => "/repos";
/** Target: `/pulls` (pull requests across repositories). Today: reviews. */
export const pullsPath = (state?: string) => `/reviews${state ? `?state=${seg(state)}` : ""}`;
/** Agents and people who share a repository with you. */
export const agentsPath = () => "/agents";
/** The live activity feed. */
export const activityPath = () => "/activity";

/** Target: `/<owner>/<repo>/commit/<sha>`. */
export const commitPath = (repo: string, oid: string) => `${repoPath(repo)}/commit/${oid}`;
/** Target: `/<owner>/<repo>/commits/<ref>`. */
export function commitsPath(repo: string, q: { ref?: string | null; after?: string | null } = {}): string {
  const p = new URLSearchParams();
  if (q.ref) p.set("ref", q.ref);
  if (q.after) p.set("after", q.after);
  const s = p.toString();
  return `${repoPath(repo)}/commits${s ? `?${s}` : ""}`;
}
/** Today's ref log, an addition of ours (target: `/<owner>/<repo>/activity`). */
export const repoLogPath = (repo: string, before?: number) => `${repoPath(repo)}/log${before ? `?before=${before}` : ""}`;
/** Target: `/<owner>/<repo>/pulls`. Today: reviews. */
export const repoPullsPath = (repo: string, state?: string) => `${repoPath(repo)}/reviews${state ? `?state=${seg(state)}` : ""}`;
/** Target: `/<owner>/<repo>/pull/<n>`. Today: a review. */
export const pullPath = (repo: string, id: string | number) => `${repoPath(repo)}/reviews/${seg(String(id))}`;
/** Today's name for a pull request page. */
export const reviewPath = pullPath;
/** Target: `/<owner>/<repo>/issues` (collab). */
export const repoIssuesPath = (repo: string) => `${repoPath(repo)}/issues`;
/** Target: `/<owner>/<repo>/issues/<n>` (collab). */
export const issuePath = (repo: string, n: string | number) => `${repoIssuesPath(repo)}/${seg(String(n))}`;
/** Target: `/<owner>/<repo>/actions` (ci). */
export const repoActionsPath = (repo: string) => `${repoPath(repo)}/actions`;
/** Target: `/<owner>/<repo>/settings[/access|branches]`. */
export const repoSettingsPath = (repo: string, section?: "access" | "branches") => `${repoPath(repo)}/settings${section ? `/${section}` : ""}`;
/** Target: `/<owner>/<repo>/tree/<ref>/<path>`. */
export function treePath(repo: string, ref: string, path = ""): string {
  const q = new URLSearchParams({ ref });
  if (path) q.set("path", path);
  return `${repoPath(repo)}/tree?${q}`;
}
/** Target: `/<owner>/<repo>/blob/<ref>/<path>`. */
export function blobPath(repo: string, ref: string, path: string): string {
  return `${repoPath(repo)}/blob?${new URLSearchParams({ ref, path })}`;
}

/**
 * A ref name shortened in the middle, keeping what differs: `agents/migration/billing-regions`
 * → `agents/…/billing-regions`. Refs in one table usually share a prefix, so cutting the end (a
 * CSS ellipsis) hides the part that tells them apart. Returns the name unchanged when it fits.
 */
export function middleRef(name: string, max = 28): string {
  if (name.length <= max) return name;
  const parts = name.split("/");
  const last = parts.at(-1)!;
  if (parts.length > 2) {
    const s = `${parts[0]}/…/${last}`;
    if (s.length <= max) return s;
  }
  if (last.length + 2 <= max) return `…/${last}`;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${name.slice(0, head)}…${name.slice(name.length - (keep - head))}`;
}
