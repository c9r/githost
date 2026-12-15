// Pages still written against the gateway's API (lib/api.ts, through `locals.api`), by their
// route pattern. Web no longer binds the gateway, so the middleware answers these as not found
// until their area is ported onto auth's and repo's clients (the web port, area by area). The
// list may only shrink: test/pending-pages.test.ts holds it equal to the pages that still reach
// the gateway, read from the source. When it's empty, web is ready for the switch.

export const PENDING_PAGES: ReadonlySet<string> = new Set([
  "/",
  "/[org]",
  "/[owner]/[repo]",
  "/[owner]/[repo]/actions",
  "/[owner]/[repo]/actions/jobs/[id]",
  "/[owner]/[repo]/actions/runs/[id]",
  "/[owner]/[repo]/compare",
  "/[owner]/[repo]/decisions/[...path]",
  "/[owner]/[repo]/invitations",
  "/[owner]/[repo]/issues/[...path]",
  "/[owner]/[repo]/issues/[n]",
  "/[owner]/[repo]/issues/new",
  "/[owner]/[repo]/log",
  "/[owner]/[repo]/people",
  "/[owner]/[repo]/projects",
  "/[owner]/[repo]/projects/[...path]",
  "/[owner]/[repo]/projects/[...path]/board",
  "/[owner]/[repo]/pull/[n]",
  "/[owner]/[repo]/pull/[n]/commits",
  "/[owner]/[repo]/pull/[n]/files",
  "/[owner]/[repo]/queue/[...branch]",
  "/[owner]/[repo]/releases",
  "/[owner]/[repo]/releases/tag/[...tag]",
  "/[owner]/[repo]/runs/[id]",
  "/[owner]/[repo]/settings",
  "/[owner]/[repo]/settings/access",
  "/[owner]/[repo]/settings/branches",
  "/[owner]/[repo]/settings/branches/[...pattern]",
  "/[owner]/[repo]/tree",
  "/[owner]/[repo]/watch",
  "/activity",
  "/agents",
  "/agents/[...name]",
  "/agents/[...name]/sessions/[id]",
  "/new",
  "/orgs",
  "/orgs/[org]/agents",
  "/orgs/[org]/invitation",
  "/orgs/[org]/people",
  "/orgs/[org]/settings",
  "/orgs/[org]/settings/runners",
  "/orgs/[org]/settings/runners/[id]",
  "/orgs/[org]/teams",
  "/repos",
  "/settings/agents",
  "/settings/billing",
  "/settings/notifications",
  "/settings/notifications/renew",
  "/settings/runners",
  "/settings/runners/[id]",
  "/settings/tokens",
  "/settings/watching",
]);

/** Whether the page at `routePattern` (Astro's ctx.routePattern) still reaches the gateway. */
export const pendingPage = (routePattern: string): boolean =>
  PENDING_PAGES.has(routePattern);
