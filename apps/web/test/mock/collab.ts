// Mock of the issues and pull requests API (docs/api/pulls.md, "Issues and pull requests"): GitHub's
// v3 shapes for the fixtures in api.ts. Pull requests are the reviews; issues are fixed.

/** The fixture review (api.ts), as far as the pull shapes here read it. */
export interface Review {
  id: number;
  title: string;
  description: string;
  author: string;
  authorKind: string;
  state: string;
  head: string;
  base: string;
  revision: number;
  mergeable: string;
  mergedBy: string | null;
  mergedOid: string | null;
  createdAt: number;
  updatedAt: number;
  source: string;
  topic: string | null;
  conflicts: string[] | null;
}
/** A fixture changed file (api.ts). */
export interface FileChange {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string | null;
}
interface CollabArgs {
  now: number;
  oid: (n: number) => string;
  reviews: Review[];
  files: FileChange[];
  json: (v: unknown, status?: number) => Response;
  req: { method: string };
  rest: string;
  q: URLSearchParams;
  empty: boolean;
}

const H = 3600_000;
/** A numeric query parameter, or `fallback` where it's missing, zero or not a number (as `Number(v) || fallback`). */
export const numberOr = (v: string | null, fallback: number): number => {
  const n = Number(v);
  return n === 0 || Number.isNaN(n) ? fallback : n;
};
const iso = (ms: number) => new Date(ms).toISOString();
const user = (login: string, kind: string) => ({
  login,
  type: kind === "agent" ? "Bot" : "User",
  site_admin: false,
});
const reactions = (o: Record<string, number> = {}) => ({
  total_count: Object.values(o).reduce((a, b) => a + b, 0),
  "+1": 0,
  "-1": 0,
  laugh: 0,
  confused: 0,
  heart: 0,
  hooray: 0,
  rocket: 0,
  eyes: 0,
  ...o,
});
const bug = {
  id: 1,
  name: "bug",
  color: "d73a4a",
  description: "Something isn't working",
};
const parser = { id: 2, name: "parser", color: "0e8a16", description: null };
const labels = [bug, parser];
const v02 = {
  number: 1,
  title: "v0.2",
  description: null,
  state: "open",
  open_issues: 1,
  closed_issues: 1,
  due_on: null,
};
const milestones = [v02];

export function collab({
  now,
  oid,
  reviews,
  files,
  json,
  req,
  rest,
  q,
  empty,
}: CollabArgs): Response | Promise<Response> | null {
  const issues = empty
    ? []
    : [
        {
          number: 5,
          state: "open",
          state_reason: null,
          title: "Empty input crashes parse()",
          body: '`parse("")` throws. See #3 and ask @builder-1.',
          user: user("reviewer-2", "agent"),
          labels: [bug, parser],
          assignees: [user("builder-1", "agent")],
          milestone: v02,
          locked: false,
          comments: 1,
          closed_at: null,
          created_at: iso(now - 4 * H),
          updated_at: iso(now - H),
          closed_by: null,
          reactions: reactions({ "+1": 2 }),
        },
        {
          number: 6,
          state: "closed",
          state_reason: "not_planned",
          title: "Support TSV",
          body: "",
          user: user("ada", "user"),
          labels: [],
          assignees: [],
          milestone: null,
          locked: false,
          comments: 0,
          closed_at: iso(now - 2 * H),
          created_at: iso(now - 9 * H),
          updated_at: iso(now - 2 * H),
          closed_by: user("ada", "user"),
          reactions: reactions(),
        },
      ];
  const pull = (r: Review) => ({
    number: r.id,
    state: r.state === "merged" || r.state === "closed" ? "closed" : "open",
    title: r.title,
    body: r.description === "" ? null : r.description,
    user: user(r.author, r.authorKind),
    labels: [],
    milestone: null,
    assignees: [],
    requested_reviewers: r.id === 4 ? [user("reviewer-2", "agent")] : [],
    head: { ref: `review ${r.id}`, sha: r.head },
    base: { ref: "main", sha: r.base },
    draft: false,
    merged: r.state === "merged",
    mergeable: r.state === "merged" ? null : r.mergeable !== "conflict",
    mergeable_state: r.mergeable === "conflict" ? "dirty" : "clean",
    merged_at: r.state === "merged" ? iso(r.updatedAt) : null,
    merged_by: r.mergedBy !== null ? user(r.mergedBy, "user") : null,
    merge_commit_sha: r.mergedOid,
    comments: 1,
    review_comments: 1,
    commits: 1,
    additions: 5,
    deletions: 1,
    changed_files: files.length,
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
    closed_at: r.state === "merged" ? iso(r.updatedAt) : null,
    locked: false,
    review_state: r.state,
    revision: r.revision,
    source: r.source,
    topic: r.topic,
    merge_method: null,
    conflicts: r.conflicts,
    waiting_on:
      r.state === "merged"
        ? { kind: "nobody", logins: [] }
        : r.state === "approved"
          ? { kind: "merger", logins: ["ada"] }
          : r.mergeable === "conflict"
            ? { kind: "author", logins: [r.author] }
            : { kind: "reviewers", logins: [] },
  });
  const list = (items: unknown[]) => json(items);
  // The pages' bundles (ours: …/issues/:n/page, …/issues/:n/lists, …/pulls/:n/page): each part as
  // its own GET here answers it, {key: {status, body, link}}.
  const bundle = async (parts: [string, string][]) => {
    const out: Record<
      string,
      { status: number; body: unknown; link: string | null }
    > = {};
    for (const [key, path] of parts) {
      const r = await collab({
        now,
        oid,
        reviews,
        files,
        json,
        req: { method: "GET" },
        rest: path,
        q: new URLSearchParams(),
        empty,
      });
      out[key] = {
        status: r !== null ? r.status : 404,
        body: r !== null ? await r.json() : { message: "Not Found" },
        link: r?.headers.get("link") ?? null,
      };
    }
    return json(out);
  };
  const b = /^\/(issues|pulls)\/(\d+)\/(page|lists)$/.exec(rest);
  if (b?.[1] === "issues" && b[3] === "page")
    return (async () => {
      // The issue, and its timeline's window (lib/timeline.ts) as the gateway gives it: comments
      // ("commented"), a pull request's reviews ("reviewed") and events in time order, those that
      // repeat an entry left out; short here, so the head is all of it.
      const parts = (await (
        await bundle([
          ["issue", `/issues/${b[2]}`],
          ["comments", `/issues/${b[2]}/comments`],
          ["events", `/issues/${b[2]}/events`],
          ["reviews", `/pulls/${b[2]}/reviews`],
        ])
      ).json()) as Record<string, { status: number; body: unknown }>;
      const rows = (k: string) =>
        parts[k]?.status === 200 && Array.isArray(parts[k].body)
          ? (parts[k].body as Record<string, unknown>[])
          : [];
      const at = (e: Record<string, unknown>) => {
        const t = e.created_at ?? e.submitted_at;
        return typeof t === "string" ? Date.parse(t) : 0;
      };
      const head = [
        ...rows("comments").map((c) => ({
          ...c,
          event: "commented",
          actor: c.user,
        })),
        ...rows("events").filter(
          (e) => !["opened", "created", "submitted"].includes(String(e.event)),
        ),
        ...rows("reviews").map((r) => ({ ...r, event: "reviewed" })),
      ].sort((x, y) => at(x) - at(y));
      return json({
        issue: parts.issue,
        timeline: {
          status: 200,
          body: { head, slice: [], tail: [], total: head.length, at: null },
          link: null,
        },
      });
    })();
  if (b?.[1] === "issues" && b[3] === "lists")
    return bundle([
      ["labels", "/labels"],
      ["milestones", "/milestones"],
      ["assignees", "/assignees"],
    ]);
  if (b?.[1] === "pulls" && b[3] === "page")
    return bundle([
      ["pull", `/pulls/${b[2]}`],
      ["reviews", `/pulls/${b[2]}/reviews`],
      ["review_comments", `/pulls/${b[2]}/comments`],
    ]);
  let m: RegExpExecArray | null;
  if (rest === "/labels") return list(labels);
  if (rest === "/milestones") return list(milestones);
  if (rest === "/assignees")
    return list([
      user("ada", "user"),
      user("builder-1", "agent"),
      user("writer-bot", "agent"),
    ]);
  if (rest === "/issues") {
    if (req.method === "POST") return json({ ...issues[0], number: 9 }, 201);
    const state = q.get("state") ?? "open";
    const all = q.get("pulls") === "false" ? issues : issues;
    const label = q.get("labels") ?? "";
    const items = all
      .filter((i) => state === "all" || i.state === state)
      .filter((i) => label === "" || i.labels.some((l) => l.name === label));
    return list(items.slice(0, numberOr(q.get("per_page"), 30)));
  }
  // The Issues tab's list (docs/api/record.md "Conversations, one model"): these database issues,
  // and one issue file, as subjects, with both states' counts under the same filters.
  if (rest === "/conversations" && req.method === "GET") {
    const state = q.get("state") ?? "open";
    const label = (q.get("label") ?? "").toLowerCase();
    const who = q.get("assignee") ?? "";
    const subjects = [
      ...issues.map((i) => ({
        id: `issue:${String(i.number)}`,
        kind: "issue" as const,
        title: i.title,
        state: i.state === "closed" ? ("closed" as const) : ("open" as const),
        column: null,
        rank: null,
        assignees: i.assignees.map((a) => a.login),
        labels: i.labels.map((l) => l.name),
        author: {
          login: i.user.login,
          name: i.user.login,
          kind: i.user.type === "Bot" ? ("agent" as const) : ("user" as const),
          pushed_by: null,
        },
        created: i.created_at,
        updated: i.updated_at,
        comments: i.comments,
        path: null,
        project: null,
        branch: null,
        number: i.number,
      })),
      ...(empty
        ? []
        : [
            {
              id: "file:projects/parser/issues/streaming.md",
              kind: "file" as const,
              title: "Stream large inputs",
              state: "open" as const,
              column: "doing",
              rank: 1,
              assignees: ["writer-bot"],
              labels: ["parser"],
              author: {
                login: "ada",
                name: "Ada",
                kind: "user" as const,
                pushed_by: null,
              },
              created: iso(now - 6 * H),
              updated: iso(now - 2 * H),
              comments: 2,
              path: "projects/parser/issues/streaming.md",
              project: "projects/parser",
              branch: null,
              number: null,
            },
          ]),
    ].filter(
      (x) =>
        (label === "" || x.labels.some((l) => l.toLowerCase() === label)) &&
        (who === "" ||
          (who === "none"
            ? x.assignees.length === 0
            : who === "*"
              ? x.assignees.length > 0
              : x.assignees.includes(who))),
    );
    return json({
      subjects: subjects.filter((x) => state === "all" || x.state === state),
      next: null,
      pending: false,
      counts: {
        open: subjects.filter((x) => x.state === "open").length,
        closed: subjects.filter((x) => x.state === "closed").length,
      },
    });
  }
  if ((m = /^\/issues\/(\d+)(\/[\w/]+)?$/.exec(rest)) !== null) {
    const n = Number(m[1]);
    const i = issues.find((x) => x.number === n);
    const r = reviews.find((x) => x.id === n);
    if (i === undefined && r === undefined)
      return json({ message: "Not Found" }, 404);
    const sub = m[2] ?? "";
    if (sub === "") {
      if (req.method === "PATCH")
        return json(i ?? { ...pull(r!), reactions: reactions() });
      return json(
        i ?? {
          ...pull(r!),
          pull_request: { merged_at: null },
          reactions: reactions({ rocket: 1 }),
          user: user(r!.author, r!.authorKind),
          state_reason: null,
          closed_by: null,
        },
      );
    }
    if (sub === "/comments") {
      if (req.method === "POST")
        return json(
          {
            id: 99,
            body: "x",
            user: user("ada", "user"),
            created_at: iso(now),
            updated_at: iso(now),
            reactions: reactions(),
          },
          201,
        );
      return list([
        {
          id: 11,
          body:
            n === 5
              ? 'Reproduced: `parse("")` → TypeError.'
              : "Looks right; one nit below.",
          user: user("builder-1", "agent"),
          created_at: iso(now - 2 * H),
          updated_at: iso(now - 2 * H),
          reactions: reactions({ eyes: 1 }),
        },
      ]);
    }
    if (sub === "/events")
      return list([
        {
          id: 1,
          actor: user("ada", "user"),
          event: "labeled",
          created_at: iso(now - 3 * H),
          commit_id: null,
          label: { name: "bug", color: "d73a4a" },
        },
        {
          id: 2,
          actor: user("ada", "user"),
          event: "assigned",
          created_at: iso(now - 3 * H),
          commit_id: null,
          assignee: user("builder-1", "agent"),
        },
        {
          id: 3,
          actor: user("ada", "user"),
          event: "milestoned",
          created_at: iso(now - 3 * H),
          commit_id: null,
          milestone: { number: 1, title: "v0.2" },
        },
      ]);
    if (sub === "/reactions") return json({ id: 1, content: "+1" }, 201);
  }
  if (rest === "/pulls") {
    const state = q.get("state") ?? "open";
    return list(
      reviews
        .map(pull)
        .filter((p) => state === "all" || p.state === state)
        .slice(0, numberOr(q.get("per_page"), 30)),
    );
  }
  if ((m = /^\/pulls\/(\d+)(\/[\w/]+)?$/.exec(rest)) !== null) {
    const num = m[1];
    const r = reviews.find((x) => String(x.id) === num);
    if (r === undefined) return json({ message: "Not Found" }, 404);
    const sub = m[2] ?? "";
    if (sub === "") return json(pull(r));
    if (sub === "/commits")
      return list([
        {
          sha: r.head,
          commit: {
            message: "parse: split on commas outside quotes",
            author: {
              name: "Builder One",
              email: "b@example.com",
              date: iso(now - 2 * H),
            },
            committer: {
              name: "Builder One",
              email: "b@example.com",
              date: iso(now - 2 * H),
            },
          },
          author: user("builder-1", "agent"),
          parents: [{ sha: oid(0xa0) }],
        },
      ]);
    if (sub === "/files")
      return list(
        files.map((f) => ({
          filename: f.path,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          changes: f.additions + f.deletions,
          ...(f.patch !== null ? { patch: f.patch } : {}),
        })),
      );
    if (sub === "/reviews") {
      if (req.method === "POST")
        return json({
          id: 50,
          user: user("ada", "user"),
          body: null,
          state: "APPROVED",
          commit_id: r.head,
          submitted_at: iso(now),
          revision: r.revision,
        });
      return list(
        r.id === 3
          ? [
              {
                id: 40,
                user: user("ada", "user"),
                body: "Handle escaped quotes too, then push again.",
                state: "CHANGES_REQUESTED",
                commit_id: oid(0xa2),
                submitted_at: iso(now - 4 * H),
                revision: 1,
              },
            ]
          : r.state === "approved"
            ? [
                {
                  id: 41,
                  user: user("ada", "user"),
                  body: null,
                  state: "APPROVED",
                  commit_id: r.head,
                  submitted_at: iso(now - 6 * H),
                  revision: 1,
                },
              ]
            : [],
      );
    }
    if (sub === "/comments")
      return list([
        {
          id: 7,
          pull_request_review_id: null,
          diff_hunk:
            '@@ -1,3 +1,4 @@\n export function parse(input: string) {\n-  const parts = input.split(",");\n+  // Split on commas outside quotes.\n+  const parts = splitOutsideQuotes(input, ",");',
          path: "src/parse.ts",
          commit_id: r.head,
          original_commit_id: r.head,
          user: user("reviewer-2", "agent"),
          body: 'Name it for what it does:\n```suggestion\n  const fields = splitOutsideQuotes(input, ",");\n```',
          created_at: iso(now - H),
          updated_at: iso(now - H),
          start_line: null,
          line: 3,
          original_line: 3,
          side: "RIGHT",
          subject_type: "line",
          reactions: reactions(),
        },
        {
          id: 8,
          pull_request_review_id: null,
          in_reply_to_id: 7,
          diff_hunk: "",
          path: "src/parse.ts",
          commit_id: r.head,
          original_commit_id: r.head,
          user: user(r.author, r.authorKind),
          body: "Will do.",
          created_at: iso(now - H / 2),
          updated_at: iso(now - H / 2),
          start_line: null,
          line: 3,
          original_line: 3,
          side: "RIGHT",
          subject_type: "line",
          reactions: reactions(),
        },
      ]);
    if (sub === "/merge" && req.method === "PUT")
      return r.mergeable === "conflict"
        ? json(
            {
              message: "Pull Request is not mergeable",
              conflicts: r.conflicts,
            },
            405,
          )
        : json({
            sha: oid(0xcc),
            merged: true,
            message: "Pull Request successfully merged",
          });
  }
  return null;
}
