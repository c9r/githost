// test/mock's stand-in for repo as a Worker, as ui.test and the review serve run it beside web: the
// repository atlas (acceptance/atlas, id 7) as the code pages read it. RepoDomain answers the
// repository's view (GET /) and its refs (GET /refs); RepoService answers the code reads
// (POST /code/:action) in the engine's shapes. A caller with no seal is refused the view as repo
// refuses a private repository (404). Its types are stripped before Miniflare loads it, so it
// imports nothing but the runtime.

const H = 3600_000;
const now = Date.UTC(2026, 11, 9, 12, 0, 0);
const oid = (n: number): string => n.toString(16).padStart(2, "0").repeat(20);
const sig = (name: string, at: number) => ({
  name,
  email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`,
  at,
});
const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status });

const provenance = (login: string | null) => ({
  pushed_by:
    login === null
      ? null
      : { login, id: null, type: "Bot", kind: "agent" as const },
  chain: [],
  sessions: [],
});

const commits = [
  {
    oid: oid(0xa1),
    parents: [oid(0xa0)],
    author: sig("Builder One", now - 2 * H),
    committer: sig("Builder One", now - 2 * H),
    message:
      "parse: split on commas outside quotes\n\nQuoted fields with commas were split in two. Closes the bug reported in review 2.",
    pushedBy: { agent: "builder-1", at: now - 2 * H, seq: 3 },
    provenance: provenance("builder-1"),
  },
  {
    oid: oid(0xa0),
    parents: [oid(0x9f)],
    author: sig("Ada Lovelace", now - 26 * H),
    committer: sig("Ada Lovelace", now - 26 * H),
    message: "Add parse()",
    pushedBy: { agent: "builder-1", at: now - 25 * H, seq: 2 },
    provenance: provenance("builder-1"),
  },
  {
    oid: oid(0x9f),
    parents: [],
    author: sig("Ada Lovelace", now - 50 * H),
    committer: sig("Ada Lovelace", now - 50 * H),
    message: "Initial commit",
    pushedBy: null,
    provenance: provenance(null),
  },
];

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
    changes: 4,
    binary: false,
    patch,
    sha: oid(0x14),
  },
  {
    path: "src/quotes.ts",
    oldPath: null,
    status: "added",
    additions: 2,
    deletions: 0,
    changes: 2,
    binary: false,
    patch:
      "@@ -0,0 +1,2 @@\n+export function splitOutsideQuotes(s: string, sep: string) {\n+}",
    sha: oid(0x15),
  },
  {
    path: "assets/logo.png",
    oldPath: null,
    status: "added",
    additions: 0,
    deletions: 0,
    changes: 0,
    binary: true,
    patch: null,
    sha: oid(0x16),
  },
];

const README =
  '# atlas\n\nA CSV toolkit written by agents.\n\n```\nparse("a,b")\n```\n';

const refs = [
  { name: "refs/heads/agents/builder-1/csv", oid: oid(0xa1), peeled: null },
  { name: "refs/heads/main", oid: oid(0xa0), peeled: null },
  { name: "refs/tags/v0.1", oid: oid(0x9f), peeled: null },
];

/** Topic branches, past the 100 a ref picker lists: the picker says it shows the first 100. */
const topics = Array.from({ length: 100 }, (_, i) => ({
  name: `refs/heads/topic/${String(i).padStart(3, "0")}`,
  oid: oid(0xa0),
  peeled: null,
}));

const tip = (name: string, c: (typeof commits)[number]) => ({
  name,
  oid: c.oid,
  author: c.author,
  committedAt: c.committer.at,
  ahead: name === "refs/heads/main" ? 0 : 1,
  behind: 0,
  countsCapped: false,
  aheadCapped: false,
  behindCapped: false,
  protected: name === "refs/heads/main",
});

const tree = (path: string) =>
  path === ""
    ? [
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
      ]
    : path === "src"
      ? [
          {
            name: "parse.ts",
            path: "src/parse.ts",
            type: "blob",
            mode: "100644",
            oid: oid(0x14),
            size: 120,
          },
        ]
      : null;

const failed = (status: number, error: string) =>
  json({ ok: false, status, value: { error } });
const answered = (value: unknown) => json({ ok: true, value });

/** One /code action, as RepoService answers it after the Repo DO and the engine. */
function code(action: string, p: Record<string, unknown>): Response {
  const ref = typeof p.ref === "string" ? p.ref : "refs/heads/main";
  const path = typeof p.path === "string" ? p.path : "";
  switch (action) {
    case "log":
      return answered(commits);
    case "history":
      return answered({ commits: commits.slice(0, 1), next: null, scanned: 3 });
    case "commit": {
      const c = commits.find((x) => x.oid === p.oid);
      return c === undefined
        ? failed(404, "commit not found")
        : answered({
            ...c,
            stats: { additions: 5, deletions: 1, total: 6 },
            files,
            filesTruncated: false,
            totalFiles: files.length,
          });
    }
    case "tree": {
      const entries = tree(path);
      return entries === null
        ? failed(404, "directory not found")
        : answered({
            ref,
            commit: oid(0xa0),
            path,
            entries,
            truncated: false,
            total: entries.length,
          });
    }
    case "readme":
      return answered({
        ref,
        commit: oid(0xa0),
        path: "README.md",
        name: "README.md",
        oid: oid(0x12),
        size: README.length,
        markup: "markdown",
        html: "<h1>atlas</h1>\n<p>A CSV toolkit written by agents.</p>\n",
        truncated: false,
      });
    case "highlight":
      return answered({
        ref,
        commit: oid(0xa0),
        oid: oid(0x12),
        language: null,
        lines: null,
      });
    case "blame": {
      const lines = README.replace(/\n$/, "").split("\n").length;
      const c = commits[1]!;
      return answered({
        ref,
        commit: oid(0xa0),
        path,
        lines,
        ranges: [
          { start: 1, lines, commit: c.oid, origStart: 1, origPath: path },
        ],
        commits: {
          [c.oid]: {
            oid: c.oid,
            parents: c.parents,
            author: c.author,
            committer: c.committer,
            message: c.message,
            provenance: c.provenance,
          },
        },
        stats: { commitsTraversed: 2, blobsDiffed: 1, ms: 3 },
        cached: false,
      });
    }
    case "branches":
      return answered({
        default: "refs/heads/main",
        total: 2,
        page: 1,
        perPage: 30,
        branches: [
          tip("refs/heads/main", commits[1]!),
          tip("refs/heads/agents/builder-1/csv", commits[0]!),
        ],
      });
    case "tags":
      return answered({
        default: null,
        total: 1,
        page: 1,
        perPage: 30,
        branches: [
          { ...tip("refs/tags/v0.1", commits[2]!), ahead: null, behind: null },
        ],
      });
  }
  return failed(400, `no action ${action}`);
}

/** A streamed action's bytes: the blob, its oid and size in the headers. */
function blob(p: Record<string, unknown>): Response {
  if (p.path !== "README.md" && p.path !== "src/parse.ts")
    return failed(404, "file not found");
  const bytes = new TextEncoder().encode(README);
  return new Response(bytes, {
    headers: {
      "content-type": "application/octet-stream",
      "x-githost-oid": oid(0x12),
      "x-githost-size": String(bytes.length),
      "x-githost-ref": "refs/heads/main",
    },
  });
}

/** An archive of the tree at the ref: a few stand-in bytes, named by the ref's tip. */
function archive(p: Record<string, unknown>): Response {
  const bytes = new TextEncoder().encode("PK stand-in");
  return new Response(p.head === true ? null : bytes, {
    headers: {
      "content-type": "application/octet-stream",
      "x-githost-oid": oid(0xa0),
      "x-githost-size": String(bytes.length),
      "x-githost-ref": "refs/heads/main",
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = /^\/code\/([a-z]+)$/.exec(url.pathname)?.[1];
    if (request.method !== "POST" || action === undefined)
      return json({ message: "Not Found" }, 404);
    const body = (await request.json()) as {
      repo: { owner: string; name: string };
      params: Record<string, unknown>;
    };
    if (body.repo.owner !== "acceptance" || body.repo.name !== "atlas")
      return json({ refused: "not-found", message: "repository not found" });
    if (action === "archive") return archive(body.params);
    return action === "blob" ? blob(body.params) : code(action, body.params);
  },
};

/** The repository's object: its view and its refs, to a caller with a seal. */
export class RepoDomain {
  fetch(request: Request): Response {
    if (request.headers.get("authorization") === null)
      return json({ type: "not-found", message: "Not Found" }, 404);
    const url = new URL(request.url);
    if (url.pathname === "/")
      return json({
        repo: {
          repoId: 7,
          ownerId: 1,
          tenantId: 1,
          name: "atlas",
          description: "A CSV toolkit written by agents.",
          homepage: null,
          visibility: "private",
          defaultBranch: "main",
          state: "live",
          generation: 0,
          parentId: null,
          settings: {
            hasIssues: true,
            hasProjects: true,
            hasWiki: false,
            archived: false,
            allowMergeCommit: true,
            allowSquashMerge: true,
            allowRebaseMerge: true,
            allowAutoMerge: false,
            deleteBranchOnMerge: false,
          },
          version: "1",
          createdAt: now - 72 * H,
          updatedAt: now - 2 * H,
          pushedAt: now - 2 * H,
        },
        permission: "admin",
        empty: false,
        protectedRefs: ["refs/heads/main"],
        openPulls: 2,
      });
    // The pull requests a commit landed in: a1… merged as #3.
    const landed = /^\/commits\/([0-9a-f]{40})\/pulls$/.exec(url.pathname)?.[1];
    if (landed !== undefined)
      return json({
        items:
          landed === oid(0xa1)
            ? [
                {
                  number: 3,
                  merged: { at: now - H, oid: oid(0xa1), method: "squash" },
                },
              ]
            : [],
      });
    // The open pull requests from these branches (short names): agents/builder-1/csv is #3.
    if (url.pathname === "/pulls/heads") {
      const asked = (url.searchParams.get("refs") ?? "").split(",");
      return json({
        items: asked.includes("agents/builder-1/csv")
          ? [
              {
                number: 3,
                head: {
                  ref: "agents/builder-1/csv",
                  oid: oid(0xa1),
                  repoId: 7,
                  goneAt: null,
                },
                draft: false,
                issue: { title: "Quote-aware CSV parsing", state: "open" },
              },
            ]
          : [],
      });
    }
    if (url.pathname === "/refs") {
      // A page of refs under the prefix, by name, as repo pages them: past `limit`, `next` names the last.
      const prefix = url.searchParams.get("prefix") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const all = [...refs, ...topics]
        .filter((r) => r.name.startsWith(prefix))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      const items = all.slice(0, limit);
      return json({
        items,
        next: all.length > limit ? (items.at(-1)?.name ?? null) : null,
      });
    }
    return json({ type: "not-found", message: "Not Found" }, 404);
  }
}

/** An agent of the acceptance org (directory id, past AGENT_IDS): acceptance/scout. */
const SCOUT = 2 ** 40 + 1;

/** A Tenant's answers by its object's name: t1, the acceptance org; t101, ada's home. */
const TENANTS: Record<
  string,
  (method: string, url: URL, body: unknown) => Response | undefined
> = {
  t1: (method, url, body) => {
    // ada owns the org; grace and the agent scout are members; hopper's invitation is pending.
    const members = [
      { accountId: 101, role: "owner", state: "active" },
      { accountId: 102, role: "member", state: "active" },
      { accountId: 103, role: "member", state: "pending" },
      { accountId: SCOUT, role: "member", state: "active" },
    ];
    if (method === "POST" && url.pathname === "/reach/members/which") {
      const ids: unknown[] =
        typeof body === "object" &&
        body !== null &&
        "ids" in body &&
        Array.isArray(body.ids)
          ? body.ids
          : [];
      const active = members.filter((m) => m.state === "active");
      return json({
        members: active
          .filter((m) => ids.includes(m.accountId))
          .map((m) => m.accountId),
        owners: active
          .filter((m) => m.role === "owner" && ids.includes(m.accountId))
          .map((m) => m.accountId),
      });
    }
    if (method === "GET" && url.pathname === "/reach/members") {
      const after = Number(url.searchParams.get("after") ?? "0");
      const page = members.filter((m) => m.accountId > after);
      return json({ members: page, next: null, total: 3 });
    }
    if (method === "GET" && url.pathname === "/reach/teams")
      return json({
        teams: [
          { teamId: 1, slug: "core", name: "Core", members: 2 },
          { teamId: 2, slug: "reviewers", name: "Reviewers", members: 1 },
        ],
        next: null,
        total: 2,
      });
    if (method === "GET" && url.pathname === "/")
      return json({ tenantId: 1, kind: "Organization", base: "read" });
    return undefined;
  },
  t101: (method, url) => {
    if (method === "GET" && url.pathname === "/views/sources")
      return json({
        sources: [{ sourceId: 1, sig: null, epoch: 0, role: "owner" }],
      });
    return undefined;
  },
};

/**
 * A Tenant (TENANTS, by the name it's addressed by). A caller with no seal is refused, as a
 * Tenant refuses a stranger its membership.
 */
export class TenantDomain {
  readonly name: string;
  constructor(state: { id: { name?: string } }) {
    this.name = state.id.name ?? "";
  }
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("authorization") === null)
      return json({ type: "not-found", message: "Not Found" }, 404);
    const body: unknown =
      request.method === "POST" ? await request.json() : null;
    const answer = TENANTS[this.name]?.(
      request.method,
      new URL(request.url),
      body,
    );
    return answer ?? json({ type: "not-found", message: "Not Found" }, 404);
  }
}
/** The rest of repo's objects web binds: none is read by a page the stand-in serves. */
export class InboxDomain {
  fetch(): Response {
    return json({ type: "not-found", message: "Not Found" }, 404);
  }
}
/**
 * A runner's queue: r1 is ada's laptop, r2 the acceptance org's rack. Its view: when it last
 * reported, its free disk, scout's running session, its folder and two jobs, the older failed.
 */
export class RunnerQueueDomain {
  readonly name: string;
  constructor(state: { id: { name?: string } }) {
    this.name = state.id.name ?? "";
  }
  fetch(request: Request): Response {
    const url = new URL(request.url);
    if (request.headers.get("authorization") === null)
      return json({ type: "not-found", message: "Not Found" }, 404);
    const own =
      this.name === "rr1"
        ? { runnerId: "r1", ownerId: 101, ownerType: "User", name: "laptop" }
        : this.name === "rr2"
          ? {
              runnerId: "r2",
              ownerId: 1,
              ownerType: "Organization",
              name: "rack",
            }
          : null;
    if (own === null || request.method !== "GET" || url.pathname !== "/")
      return json({ type: "not-found", message: "Not Found" }, 404);
    return json({
      runner: {
        ...own,
        kind: "local",
        capacity: 4,
        createdAt: now - 900 * H,
        revokedAt: null,
        seenAt: now - H,
        diskFree: 120e9,
      },
      sessions: [
        {
          id: "s1",
          agentId: SCOUT,
          state: "running",
          nativeId: null,
          since: now - 2 * H,
          why: null,
        },
      ],
      folders: [{ agent: "acceptance/scout", bytes: 3 * 2 ** 20, at: now - H }],
      jobs: [
        {
          id: "j2",
          kind: "start",
          agentId: SCOUT,
          session: "s1",
          state: "done",
          tries: 1,
          createdAt: now - 2 * H,
          doneAt: now - 2 * H,
          result: { ok: true },
        },
        {
          id: "j1",
          kind: "start",
          agentId: SCOUT,
          session: "s0",
          state: "done",
          tries: 2,
          createdAt: now - 5 * H,
          doneAt: now - 5 * H,
          result: { ok: false, error: "claude: not logged in on this machine" },
        },
      ],
      jobsPrunedBefore: null,
    });
  }
}
