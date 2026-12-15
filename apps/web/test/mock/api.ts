import { WorkerEntrypoint } from "cloudflare:workers";
import { collab, numberOr } from "./collab.ts";
import type { Review } from "./collab.ts";

// Mock of docs/API.md with fixed fixtures. Accepts the session "s-ada" (admin human) and
// signs in name "ada" with token "secret". Write endpoints record into memory.
const H = 3600_000;
const now = Date.UTC(2026, 11, 9, 12, 0, 0);
const oid = (n: number) => n.toString(16).padStart(2, "0").repeat(20);
const sig = (name: string, at: number) => ({
  name,
  email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`,
  at,
});

const patch = `@@ -1,6 +1,8 @@
 export function parse(input: string) {
-  const parts = input.split(",");
+  // Split on commas outside quotes.
+  const parts = splitOutsideQuotes(input, ",");
+  if (parts.length === 0) return [];
   return parts.map((p) => p.trim());
 }
 
 export default parse;
\\ No newline at end of file`;

const files = [
  {
    path: "src/parse.ts",
    oldPath: null,
    status: "modified",
    additions: 3,
    deletions: 1,
    binary: false,
    patch,
  },
  {
    path: "src/quotes.ts",
    oldPath: null,
    status: "added",
    additions: 2,
    deletions: 0,
    binary: false,
    patch:
      "@@ -0,0 +1,2 @@\n+export function splitOutsideQuotes(s: string, sep: string) {\n+}",
  },
  {
    path: "assets/logo.png",
    oldPath: null,
    status: "added",
    additions: 0,
    deletions: 0,
    binary: true,
    patch: null,
  },
];

const commits = [
  {
    oid: oid(0xa1),
    parents: [oid(0xa0)],
    author: sig("Builder One", now - 2 * H),
    committer: sig("Builder One", now - 2 * H),
    message:
      "parse: split on commas outside quotes\n\nQuoted fields with commas were split in two. Closes the bug reported in review 2.",
    pushedBy: { agent: "builder-1", at: now - 2 * H },
  },
  {
    oid: oid(0xa0),
    parents: [oid(0x9f)],
    author: sig("Ada Lovelace", now - 26 * H),
    committer: sig("Ada Lovelace", now - 26 * H),
    message: "Add parse()",
    pushedBy: { agent: "builder-1", at: now - 25 * H },
  },
  {
    oid: oid(0x9f),
    parents: [],
    author: sig("Ada Lovelace", now - 50 * H),
    committer: sig("Ada Lovelace", now - 50 * H),
    message: "Initial commit",
    pushedBy: null,
  },
];

const reviewBase = {
  description: "",
  topic: null,
  authorKind: "agent",
  base: oid(0xa0),
  mergedOid: null,
  mergedBy: null,
  conflicts: null,
};
const reviews = [
  {
    ...reviewBase,
    id: 3,
    title: "Quote-aware CSV parsing",
    description:
      "Fixes splitting inside quoted fields.\nAdds splitOutsideQuotes.",
    source: "refs/reviews/3",
    target: "refs/heads/main",
    author: "builder-1",
    state: "open",
    head: oid(0xa1),
    revision: 2,
    mergeable: "conflict",
    conflicts: ["src/parse.ts"],
    createdAt: now - 5 * H,
    updatedAt: now - 2 * H,
  },
  {
    ...reviewBase,
    id: 4,
    title: "Speed up quoting",
    source: "refs/reviews/4",
    target: "refs/heads/main",
    author: "writer-bot",
    state: "open",
    head: oid(0xb4),
    revision: 1,
    mergeable: "clean",
    createdAt: now - 3 * H,
    updatedAt: now - 3 * H,
  },
  {
    ...reviewBase,
    id: 2,
    title: "Document the parse API",
    source: "refs/reviews/2",
    target: "refs/heads/main",
    author: "writer-bot",
    state: "approved",
    head: oid(0xb2),
    revision: 1,
    mergeable: "fast-forward",
    createdAt: now - 8 * H,
    updatedAt: now - 6 * H,
  },
  {
    ...reviewBase,
    id: 1,
    title: "Initial parser",
    source: "refs/reviews/1",
    target: "refs/heads/main",
    author: "builder-1",
    state: "merged",
    head: oid(0xa0),
    revision: 1,
    mergeable: "clean",
    mergedOid: oid(0xa0),
    mergedBy: "ada",
    createdAt: now - 30 * H,
    updatedAt: now - 25 * H,
  },
];

const log = [
  {
    seq: 4,
    agent: "ada",
    kind: "user",
    ref: "refs/heads/main",
    old: oid(0x9f),
    new: oid(0xa0),
    at: now - 25 * H,
    reason: "merge",
  },
  {
    seq: 3,
    agent: "builder-1",
    kind: "agent",
    ref: "refs/pull/3/head",
    old: oid(0),
    new: oid(0xa1),
    at: now - 2 * H,
    reason: "pull_request",
    pull_request: 3,
  },
  {
    seq: 2,
    agent: "builder-1",
    kind: "agent",
    ref: "refs/heads/agents/builder-1/csv",
    old: "0".repeat(40),
    new: oid(0xa1),
    at: now - 3 * H,
    reason: "push",
  },
  {
    seq: 1,
    agent: "builder-1",
    kind: "agent",
    ref: "refs/heads/main",
    old: "0".repeat(40),
    new: oid(0x9f),
    at: now - 50 * H,
    reason: "push",
  },
];

const events = [
  {
    type: "ref.updated",
    agent: "builder-1",
    kind: "agent",
    repo: "atlas",
    ref: "refs/heads/main",
    old: "0".repeat(40),
    new: oid(0x9f),
    reason: "push",
    at: now - 50 * H,
  },
  {
    type: "pull_request",
    action: "opened",
    agent: "builder-1",
    kind: "agent",
    repo: "atlas",
    number: 3,
    title: "Quote-aware CSV parsing",
    pull: true,
    at: now - 5 * H,
  },
  {
    type: "pull_request_review",
    action: "submitted",
    agent: "ada",
    kind: "user",
    repo: "atlas",
    number: 3,
    title: "Quote-aware CSV parsing",
    pull: true,
    state: "CHANGES_REQUESTED",
    body: "Handle escaped quotes too, then push a new revision.",
    at: now - 4 * H,
  },
  {
    type: "pull_request",
    action: "synchronize",
    agent: "builder-1",
    kind: "agent",
    repo: "atlas",
    number: 3,
    title: "Quote-aware CSV parsing",
    pull: true,
    revision: 2,
    at: now - 2 * H,
  },
  {
    type: "pull_request_review_comment",
    action: "created",
    agent: "reviewer-2",
    kind: "agent",
    repo: "atlas",
    number: 3,
    title: "Quote-aware CSV parsing",
    pull: true,
    comment: 7,
    body: "Line 3 needs a test for empty input.",
    path: "src/parse.ts",
    line: 3,
    at: now - 1 * H,
  },
  {
    type: "pull_request",
    action: "closed",
    agent: "ada",
    kind: "user",
    repo: "atlas",
    number: 1,
    title: "Document the parse API",
    pull: true,
    merged: true,
    merge_commit_sha: oid(0xa0),
    merge_method: "fast-forward",
    pull_request: { base: { ref: "main" } },
    at: now - 25 * H,
  },
].map((e, i) => ({ id: i + 1, cursor: `c${i + 1}`, ...e }));

const repos = [
  {
    name: "atlas",
    role: "admin",
    defaultBranch: "refs/heads/main",
    createdAt: now - 60 * H,
    updatedAt: now - 2 * H,
    lastPush: { agent: "builder-1", ref: "refs/reviews/3", at: now - 2 * H },
  },
  {
    name: "empty-repo",
    role: "admin",
    defaultBranch: null,
    createdAt: now - 1 * H,
    updatedAt: null,
    lastPush: null,
  },
];
const principals = [
  {
    name: "ada",
    kind: "user",
    createdAt: now - 90 * H,
    repos: [{ name: "atlas", role: "admin" }],
  },
  {
    name: "builder-1",
    kind: "agent",
    createdAt: now - 80 * H,
    repos: [{ name: "atlas", role: "writer" }],
  },
  {
    name: "reviewer-2",
    kind: "agent",
    createdAt: now - 70 * H,
    repos: [{ name: "atlas", role: "reader" }],
  },
  {
    name: "writer-bot",
    kind: "agent",
    createdAt: now - 60 * H,
    repos: [{ name: "atlas", role: "writer" }],
  },
  {
    name: "old-bot",
    kind: "agent",
    createdAt: now - 99 * H,
    repos: [{ name: "atlas", role: "writer" }],
    revoked: true,
  },
];

const detail = (r: Review) => ({
  ...r,
  commits: commits.slice(0, 1),
  files,
  revisions: [
    {
      revision: 1,
      head: oid(0xa2),
      base: oid(0xa0),
      by: r.author,
      at: r.createdAt,
    },
    ...(r.revision > 1
      ? [
          {
            revision: 2,
            head: r.head,
            base: oid(0xa0),
            by: r.author,
            at: r.updatedAt,
          },
        ]
      : []),
  ],
  comments: [
    {
      id: 6,
      author: "reviewer-2",
      authorKind: "agent",
      body: "Looks right; one nit below.",
      path: null,
      line: null,
      revision: 2,
      at: now - 90 * 60_000,
    },
    {
      id: 7,
      author: "reviewer-2",
      authorKind: "agent",
      body: "Line 3 needs a test for empty input.",
      path: "src/parse.ts",
      line: 3,
      revision: 2,
      at: now - H,
    },
  ],
  verdicts:
    r.id === 3
      ? [
          {
            by: "ada",
            byKind: "user",
            verdict: "reject",
            body: "Handle escaped quotes too, then push a new revision.",
            revision: 1,
            at: now - 4 * H,
          },
        ]
      : r.state === "approved"
        ? [
            {
              by: "ada",
              byKind: "user",
              verdict: "approve",
              body: null,
              revision: 1,
              at: now - 6 * H,
            },
          ]
        : [],
});

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), {
    status,
    headers: { "content-type": "application/json" },
  });
const me = { name: "ada", kind: "user", admin: true };

/** What the handler needs of the worker's bindings: the UI worker it passes non-API requests to. */
interface Env {
  WebService: { fetch(req: Request): Promise<Response> };
}

const handler = {
  async fetch(req: Request, env: Env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.WebService.fetch(req);
    const p = url.pathname.replace(/^\/api/, "");
    const q = url.searchParams;
    if (p === "/session" && req.method === "POST") {
      const b = (await req.json()) as { name?: string; token?: string };
      if (b.name === "ada" && b.token === "secret")
        return json({ session: "s-ada", expiresAt: now + 7 * 24 * H, me }, 201);
      return json({ error: "bad credentials" }, 401);
    }
    // A signed-out page view (the gateway's anonymous page limit): never limited here.
    if (p === "/page-view" && req.method === "POST")
      return new Response(null, { status: 204 });
    const auth = req.headers.get("authorization") ?? "";
    const cookie = /githost_session=([^;]+)/.exec(
      req.headers.get("cookie") ?? "",
    )?.[1];
    // The reads the gateway answers anyone ("any"), as a stranger gets them: grace's public profile
    // and her one public repository; hopper, a person with nothing public; quiet, an organization
    // with no public repository; any other login doesn't exist.
    if (req.method === "GET" && auth === "" && cookie === undefined) {
      const at = /^\/v3\/(users|orgs)\/([^/]+)(\/repos)?$/.exec(p);
      if (at !== null) {
        const [, kind, login, list] = at;
        const people: Record<string, { name: string; repos: string[] }> = {
          grace: { name: "Grace", repos: ["notes"] },
          hopper: { name: "Hopper", repos: [] },
        };
        const person = kind === "users" ? people[login!] : undefined;
        if (person !== undefined && list === undefined)
          return json({
            login,
            id: 30,
            type: "User",
            name: person.name,
            created_at: "2026-11-02T09:00:00Z",
          });
        if (person !== undefined)
          return json(
            person.repos.map((r, i) => ({
              id: 40 + i,
              name: r,
              full_name: `${login}/${r}`,
              private: false,
              description: null,
              pushed_at: "2026-12-01T09:00:00Z",
            })),
          );
        // scout, grace's agent, with a public repository of its own (pushed to never).
        if (kind === "users" && login === "scout")
          return list === undefined
            ? json({
                login,
                id: 32,
                type: "Bot",
                name: null,
                created_at: "2026-11-02T09:00:00Z",
                creator: { login: "grace", id: 30 },
                chain: [{ login: "grace", id: 30, type: "User" }],
              })
            : json([
                {
                  id: 43,
                  name: "probe",
                  full_name: "scout/probe",
                  private: false,
                  description: null,
                  pushed_at: null,
                  updated_at: "2026-12-02T09:00:00Z",
                },
              ]);
        // lab, an organization with a public repository.
        if (login === "lab")
          return list === undefined
            ? json({
                login,
                id: 33,
                type: "Organization",
                name: "The Lab",
                created_at: "2026-11-02T09:00:00Z",
              })
            : json([
                {
                  id: 44,
                  name: "bench",
                  full_name: "lab/bench",
                  private: false,
                  description: null,
                  pushed_at: "2026-12-03T09:00:00Z",
                },
              ]);
        if (login === "quiet" && list === undefined)
          return json({
            login,
            id: 31,
            type: "Organization",
            name: null,
            created_at: "2026-11-02T09:00:00Z",
          });
        if (login === "quiet") return json([]);
        return json({ message: "Not Found" }, 404);
      }
    }
    if (auth !== "Bearer s-ada" && cookie !== "s-ada")
      return json({ error: "unauthorized" }, 401);
    if (p === "/session" && req.method === "DELETE")
      return new Response(null, { status: 204 });
    if (p === "/me") return json(me);
    if (p === "/repos") return json(repos);
    if (p === "/agents") return json(principals);
    // The organizations ada belongs to (GET /api/me/orgs).
    if (p === "/me/orgs") return json([{ org: "acceptance", role: "owner" }]);
    // Creating an organization, as POST /api/orgs answers: "taken" is taken, a reserved name is
    // refused, any other is created with its creator as owner.
    if (p === "/orgs" && req.method === "POST") {
      const b = (await req.json()) as { login?: string; owners?: string[] };
      if (b.login === "taken") return json({ error: "name taken" }, 409);
      if (b.login === "settings")
        return json({ error: 'invalid login: "settings" is reserved' }, 400);
      return json(
        { login: b.login, id: 900, type: "Organization", owners: b.owners },
        201,
      );
    }
    if (p === "/pulls") {
      const state = q.get("state") ?? "";
      const states = state !== "" && state !== "all" ? state.split(",") : null;
      const list = reviews
        .filter((r) => states === null || states.includes(r.state))
        .map((r) => {
          const d = detail(r);
          const size = {
            files: d.files.length,
            additions: d.files.reduce((n, f) => n + f.additions, 0),
            deletions: d.files.reduce((n, f) => n + f.deletions, 0),
          };
          return {
            ...r,
            repo: "atlas",
            role: "admin",
            verdicts: d.verdicts.filter((v) => v.revision === r.revision),
            commentCount: d.comments.length,
            size,
          };
        })
        .sort((a, b) =>
          q.get("order") === "waiting"
            ? a.updatedAt - b.updatedAt
            : b.updatedAt - a.updatedAt,
        );
      return json({ pulls: list, cursor: null });
    }
    /** Capture group `i` of a route's match (the route's pattern has it, so it's there). */
    const group = (m: RegExpExecArray, i: number): string => {
      const g = m[i];
      if (g === undefined) throw new Error(`mock: ${m[0]} has no group ${i}`);
      return decodeURIComponent(g);
    };
    let t: RegExpExecArray | null;
    if ((t = /^\/principals\/([^/]+)\/token$/.exec(p)) !== null) {
      if (req.method === "POST")
        return json({ name: group(t, 1), token: "ghat_rotated_token" }, 201);
      if (req.method === "DELETE") return new Response(null, { status: 204 });
    }
    let m: RegExpExecArray | null;
    if ((m = /^\/agents\/([^/]+)$/.exec(p)) !== null) {
      const who = group(m, 1);
      const a = principals.find((x) => x.name === who);
      return a !== undefined ? json(a) : json({ error: "not found" }, 404);
    }
    const page = (list: typeof events) => {
      const after = q.get("after") ?? "";
      const start =
        after !== "" ? list.findIndex((e) => e.cursor === after) + 1 : 0;
      const last = numberOr(q.get("last"), 0);
      const out =
        last !== 0
          ? list.slice(-last)
          : list.slice(start, start + numberOr(q.get("limit"), 100));
      return json({
        events: out,
        cursor: (out.at(-1) ?? list.at(-1))?.cursor ?? "",
      });
    };
    if (p === "/events") {
      if (
        (q.get("wait") ?? "") !== "" &&
        q.get("after") === events.at(-1)!.cursor
      )
        await new Promise((r) => setTimeout(r, 1000));
      return page(events);
    }
    if ((m = /^\/agents\/([^/]+)\/activity$/.exec(p)) !== null) {
      const who = group(m, 1);
      return page(events.filter((e) => e.agent === who));
    }
    if ((m = /^\/repos\/([^/]+)(\/.*)?$/.exec(p)) === null)
      return json({ error: "not found" }, 404);
    const name = group(m, 1);
    const repo = repos.find((r) => r.name === name);
    if (repo === undefined) return json({ error: "not found" }, 404);
    const rest = m[2] ?? "";
    const empty = repo.defaultBranch === null;
    if (rest === "")
      return json({
        ...repo,
        url: `http://127.0.0.1/${repo.name}.git`,
        protected: empty ? [] : ["refs/heads/main"],
        grants: empty
          ? []
          : [
              {
                name: "builder-1",
                kind: "agent",
                role: "writer",
                refs: ["refs/heads/agents/builder-1/**"],
              },
              { name: "writer-bot", kind: "agent", role: "writer", refs: null },
              { name: "reviewer-2", kind: "agent", role: "reader", refs: null },
            ],
      });
    if (rest === "/refs")
      return json(
        empty
          ? []
          : [
              {
                name: "refs/heads/main",
                oid: oid(0xa0),
                peeled: null,
                protected: true,
              },
              {
                name: "refs/heads/agents/builder-1/csv",
                oid: oid(0xa1),
                peeled: null,
                protected: false,
              },
              {
                name: "refs/tags/v0.1",
                oid: oid(0x9f),
                peeled: null,
                protected: false,
              },
              {
                name: "refs/reviews/3",
                oid: oid(0xa1),
                peeled: null,
                protected: false,
              },
            ],
      );
    if (rest === "/log") return json(empty ? [] : log);
    if (rest === "/commits") return json(empty ? [] : commits);
    if ((m = /^\/commits\/([0-9a-f]{40})$/.exec(rest)) !== null) {
      const sha = m[1];
      const c = commits.find((x) => x.oid === sha);
      return c !== undefined
        ? json({ ...c, files })
        : json({ error: "not found" }, 404);
    }
    if (rest === "/tree") {
      if (empty) return json({ error: "not found" }, 404);
      const path = q.get("path") ?? "";
      if (path === "")
        return json({
          ref: q.get("ref"),
          commit: oid(0xa0),
          path: "",
          entries: [
            {
              name: "src",
              path: "src",
              type: "tree",
              mode: "040000",
              oid: oid(0x11),
              size: null,
            },
            {
              name: "README.md",
              path: "README.md",
              type: "blob",
              mode: "100644",
              oid: oid(0x12),
              size: 1834,
            },
            {
              name: "build.sh",
              path: "build.sh",
              type: "blob",
              mode: "100755",
              oid: oid(0x13),
              size: 210,
            },
          ],
        });
      if (path === "src")
        return json({
          ref: q.get("ref"),
          commit: oid(0xa0),
          path,
          entries: [
            {
              name: "parse.ts",
              path: "src/parse.ts",
              type: "blob",
              mode: "100644",
              oid: oid(0x14),
              size: 120,
            },
          ],
        });
      return json({ error: "not found" }, 404);
    }
    if (rest === "/blob") {
      const path = q.get("path");
      if (path === "README.md" || path === "src/parse.ts")
        return json({
          path,
          oid: oid(0x12),
          size: 120,
          binary: false,
          encoding: "utf-8",
          content:
            '# atlas\n\nA CSV toolkit written by agents.\n\n```\nparse("a,b")\n```\n',
        });
      return json({ error: "not found" }, 404);
    }
    const c = collab({ now, oid, reviews, files, json, req, rest, q, empty });
    if (c !== null) return c;
    // The old review routes (/api/reviews, /api/repos/:repo/reviews…) are gone (v0.3.0): 404, as the gateway answers.
    return json({ error: "not found" }, 404);
  },
};

export default handler;

/** The gateway's UiApi entrypoint (the UI's service binding names it; apps/gateway/src/index.ts): the same API here. */
export class UiApi extends WorkerEntrypoint<Env> {
  fetch(req: Request) {
    return handler.fetch(req, this.env);
  }
}
