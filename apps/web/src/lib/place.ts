// Where a path on this site is, in a person's words: what the sign-in page says it will take
// someone back to ("issue #393 in githost/program", "a new repository"). A path it doesn't know
// comes back undefined, and the page doesn't name it.
//
// Only names githost could have made are said as words (logins and repository names: letters,
// digits, ".", "-" and "_"), so a crafted `next` can't put a sentence of its own on the page.

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Pages of their own, by their path. */
const PAGES: Record<string, string> = {
  "/": "Home",
  "/-/front": "the front page",
  "/activity": "Activity",
  "/agents": "Agents",
  "/agents/stopped": "stopped agents",
  "/agents/tree": "who started whom",
  "/connect": "connecting an app",
  "/login/device": "approving a device",
  "/new": "a new repository",
  "/notifications": "your notifications",
  "/organizations/new": "a new organization",
  "/orgs": "your organizations",
  "/pulls": "your pull requests",
  "/repos": "your repositories",
  "/reviews": "your reviews",
  "/search": "search",
};

/** A repository's pages, by their first segment after the repository. */
const REPO_PAGES: Record<string, string> = {
  actions: "Actions",
  board: "the board",
  issues: "issues",
  projects: "Projects",
  pulls: "pull requests",
  settings: "settings",
  standing: "Standing",
};

/**
 * `next` in words, or undefined. `reserved` is the first path segments that are githost's own pages,
 * never an owner (lib/nav.ts TOP_LEVEL), passed in so this stays free of the page code.
 */
export function placeOf(
  next: string,
  reserved: ReadonlySet<string>,
): string | undefined {
  const trimmed = (next.split(/[?#]/)[0] ?? "").replace(/\/+$/, "");
  const path = trimmed === "" ? "/" : trimmed;
  const page = PAGES[path];
  if (page !== undefined) return page;
  if (path === "/settings" || path.startsWith("/settings/"))
    return "your settings";
  if (path.startsWith("/notifications/")) return "your notifications";
  const parts = path.split("/").slice(1);
  // An agent's page, or a person's, at /agents/<owner>/<name> or /agents/<login>.
  if (parts[0] === "agents") {
    const who = parts.slice(
      1,
      parts[2] === undefined || parts[2] === "sessions" ? 2 : 3,
    );
    if (who.length > 0 && who.every((p) => NAME.test(p))) return who.join("/");
    return undefined;
  }
  const [owner, repo, kind, n] = parts;
  if (owner === undefined || !NAME.test(owner) || reserved.has(owner))
    return undefined;
  if (repo === undefined) return owner;
  if (!NAME.test(repo)) return undefined;
  const r = `${owner}/${repo}`;
  if (n !== undefined && /^\d{1,9}$/.test(n)) {
    if (kind === "issues") return `issue #${n} in ${r}`;
    if (kind === "pull") return `pull request #${n} in ${r}`;
  }
  if (kind === "issues" && n === "new") return `a new issue in ${r}`;
  const what = kind === undefined ? undefined : REPO_PAGES[kind];
  return what !== undefined ? `${what} in ${r}` : r;
}
