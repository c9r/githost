// web's route table (lib's route-table.ts; program system-design.md, "Depth and subrequests, by
// construction"): what one invocation of the web Worker makes at most. The entry (src/entry/) hands
// git's smart HTTP paths to the git Worker in one call, answers www and /healthz with none, and
// /healthz/version with a call to each object it names (two at most).
// Everything else is a page, an island's read or the image proxy, and every one of them runs under
// the middleware's Budget (src/lib/budget.ts): each call through a binding spends one, and the page
// fails past BUDGET, in every mode. config's `limits.subrequests` for web is the most of these
// (resources.ts). Plain data: config reads it.
import {
  anonymous,
  maxSubrequests,
  principal,
  raw,
  type Route,
} from "@githost/lib/route-table";
import { BUDGET } from "./lib/budget.ts";

/** What the entry decides before Astro runs (src/entry/receive.ts). */
const ENTRY_ROUTES: readonly Route[] = [
  {
    aspect: "entry",
    method: "GET",
    path: "/:owner/:repo/info/refs",
    accepts: [anonymous, raw],
    subrequests: 1,
    summary:
      "git's, handed to the git Worker unchanged (GitService, 1); git's own calls are its invocation's.",
  },
  {
    aspect: "entry",
    method: "POST",
    path: "/:owner/:repo/git-upload-pack",
    accepts: [anonymous, raw],
    subrequests: 1,
    summary: "git's, handed to the git Worker unchanged (GitService, 1).",
  },
  {
    aspect: "entry",
    method: "POST",
    path: "/:owner/:repo/git-receive-pack",
    accepts: [anonymous, raw],
    subrequests: 1,
    summary: "git's, handed to the git Worker unchanged (GitService, 1).",
  },
  {
    aspect: "entry",
    method: "GET",
    path: "/healthz",
    accepts: [anonymous],
    subrequests: 0,
    summary:
      "ok, with no call. www.<host> is answered the same way: a 301, no call.",
  },
  {
    aspect: "entry",
    method: "GET",
    path: "/healthz/version",
    accepts: [anonymous],
    subrequests: 2,
    summary:
      "Which upload answers (?tenant=&repo=, at most one id each): {web, tenant, repo}, each a commit tag or null. A Tenant's and a Repo's GET /version, unsigned (1 each); one whose code predates that route answers null. The deploy's last check polls it (scripts/selfhost/serving.ts).",
  },
];

/** Astro's: every page, island read and form, under the middleware's Budget. */
const PAGE_ROUTES: readonly Route[] = [
  {
    aspect: "pages",
    method: "GET",
    path: "/*",
    accepts: [anonymous, principal],
    subrequests: BUDGET,
    summary:
      "A page or an island's read: its calls to auth, repo, the directory, KV and the Cache API, each spent on the request's Budget, and refused past it.",
  },
  {
    aspect: "pages",
    method: "POST",
    path: "/*",
    accepts: [anonymous, principal],
    subrequests: BUDGET,
    summary: "A form or an island's write, under the same Budget.",
  },
  {
    aspect: "image-proxy",
    method: "GET",
    path: "/-/img/*",
    accepts: [anonymous],
    subrequests: BUDGET,
    summary:
      "An outside image from rendered Markdown (lib/image-proxy/serve.ts): its KV and outside fetches, under its own Budget.",
  },
];

const WEB_ROUTES: readonly Route[] = [...ENTRY_ROUTES, ...PAGE_ROUTES];

/** web's `limits.subrequests`: its worst route. */
function webMaxSubrequests(): number {
  return maxSubrequests(WEB_ROUTES, []);
}

export { ENTRY_ROUTES, PAGE_ROUTES, WEB_ROUTES, webMaxSubrequests };
