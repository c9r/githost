// GitHub v3 pull request endpoints, relative to a repository (docs/API.md "Pull requests").
// A pull request is the same row refs/for pushes open, so /reviews and /pulls see one thing.
// Bounded: at most one state read, three engine calls and two Repo DO writes per request.
import { engineFetch } from "../budget";
import { type CollabCtx, type Route, body, fail, int, nullStr, oneOf, optStr, page, paging, reply, str, strList, unwrap, user } from "../issues/http";
import { collaborators, issueRoutes } from "../issues/routes";
import type { IssuePatch } from "../issues/store";
import type { CollabOp } from "../repo";
import { type Live, pullJson, reviewCommentJson, reviewJson, stored } from "./shape";
import type { LineComment, MergeMethod, PullData, ReviewEvent } from "./store";

const write = (c: CollabCtx, op: CollabOp) => c.stub.collab(c.actor, op);
const ZERO = "0".repeat(40);

async function pullOr404(c: CollabCtx, n: number): Promise<PullData> {
  return (await c.stub.pull(n)) ?? fail(404, "pull request not found");
}

async function engine<T>(c: CollabCtx, action: string, packs: string[], payload: Record<string, unknown>): Promise<T> {
  const res = await engineFetch(c.env, `${c.env.ENGINE_URL}/repos/${c.repo}/${action}`, {
    method: "POST",
    headers: { "x-githost-secret": c.env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
    body: JSON.stringify({ ...payload, packs }),
  });
  const v = (await res.json()) as T & { error?: string };
  if (res.status === 404) fail(404, v.error ?? "not found");
  if (!res.ok) fail(502, `engine: ${v.error ?? res.status}`);
  return v;
}

type Commit = { oid: string; parents: string[]; author: { name: string; email: string; at: number }; committer: { name: string; email: string; at: number }; message: string };
type DiffFile = { path: string; oldPath: string | null; status: string; additions: number; deletions: number; binary: boolean; patch: string | null };

/** Mergeability and size against the target's tip, computed now (and remembered for the index). */
async function live(c: CollabCtx, d: PullData): Promise<Live> {
  const p = d.pull;
  if (p.state === "merged" || p.state === "closed") return stored(d);
  const s = await c.stub.state();
  const tip = s.refs.find((r) => r.name === p.target)?.oid ?? null;
  const [m, diff, log] = await Promise.all([
    tip ? engine<{ method: string; conflicts: string[] }>(c, "merge", s.packs, { ours: tip, theirs: p.head, dryRun: true }).catch(() => null) : null,
    engine<{ files: DiffFile[] }>(c, "diff", s.packs, { base: tip, head: p.head }),
    engine<Commit[]>(c, "log", s.packs, { start: [p.head], hide: tip ? [tip] : [], limit: 250 }),
  ]);
  const mergeable = !tip ? "fast-forward" : m ? (m.method === "conflict" ? "conflict" : m.method === "merge" ? "clean" : "fast-forward") : "unknown";
  const size = {
    files: diff.files.length,
    additions: diff.files.reduce((n, f) => n + (f.additions ?? 0), 0),
    deletions: diff.files.reduce((n, f) => n + (f.deletions ?? 0), 0),
  };
  if (mergeable !== "unknown")
    await c.stub.noteCheck(p.id, { head: p.head, tip: tip ?? ZERO, mergeable, conflicts: m?.method === "conflict" ? m.conflicts : null, size });
  return {
    mergeable: mergeable === "unknown" ? null : mergeable !== "conflict",
    mergeableState: p.draft ? "draft" : mergeable === "unknown" ? "unknown" : mergeable === "conflict" ? "dirty" : "clean",
    conflicts: m?.method === "conflict" ? m.conflicts : null,
    commits: log.length,
    size,
  };
}

function commitJson(c: CollabCtx, x: Commit) {
  const sig = (s: Commit["author"]) => ({ name: s.name, email: s.email, date: new Date(s.at).toISOString() });
  return {
    sha: x.oid,
    node_id: btoa(`C_${x.oid}`),
    url: `${c.apiBase}/commits/${x.oid}`,
    html_url: `${c.htmlBase}/commit/${x.oid}`,
    commit: { author: sig(x.author), committer: sig(x.committer), message: x.message, tree: null, comment_count: 0 },
    author: null,
    committer: null,
    parents: x.parents.map((p) => ({ sha: p, url: `${c.apiBase}/commits/${p}` })),
  };
}

function fileJson(c: CollabCtx, head: string, f: DiffFile) {
  return {
    sha: null,
    filename: f.path,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    changes: f.additions + f.deletions,
    blob_url: `${c.htmlBase}/blob/${head}/${f.path}`,
    raw_url: `${c.apiBase}/raw?ref=${head}&path=${encodeURIComponent(f.path)}`,
    contents_url: `${c.apiBase}/blob?ref=${head}&path=${encodeURIComponent(f.path)}`,
    ...(f.patch !== null && !f.binary ? { patch: f.patch } : {}),
    ...(f.oldPath && f.oldPath !== f.path ? { previous_filename: f.oldPath } : {}),
  };
}

const branch = (v: string) => {
  const b = v.includes(":") ? v.slice(v.indexOf(":") + 1) : v;
  return b.startsWith("refs/") ? b : `refs/heads/${b}`;
};

function lineComment(v: Record<string, unknown>, inReplyTo: number | null): LineComment {
  const num = (x: unknown, f: string) => (x === undefined || x === null ? null : Number.isInteger(x) && (x as number) > 0 ? (x as number) : fail(422, `${f} must be a positive integer`));
  const side = (x: unknown, f: string) => (x === undefined || x === null ? null : oneOf(x as string, ["LEFT", "RIGHT"] as const, "RIGHT", f));
  const text = str(v.body, "body");
  if (!text.trim()) fail(422, "body cannot be blank");
  if (inReplyTo !== null) return { body: text, path: "", line: null, side: "RIGHT", startLine: null, startSide: null, inReplyTo, commitId: null };
  const line = num(v.line ?? v.position, "line");
  if (v.subject_type !== "file" && line === null) fail(422, "line is required (or subject_type: file)");
  return {
    body: text,
    path: str(v.path, "path", 4096),
    line: v.subject_type === "file" ? null : line,
    side: side(v.side, "side") ?? "RIGHT",
    startLine: num(v.start_line, "start_line"),
    startSide: side(v.start_side, "start_side"),
    inReplyTo: null,
    commitId: optStr(v.commit_id, "commit_id", 40) ?? null,
  };
}

async function patchFrom(c: CollabCtx, v: Record<string, unknown>, d: PullData): Promise<IssuePatch> {
  const own = d.pull.author === c.actor.name;
  if (!own && !c.can("pulls:triage")) fail(403, "only the author or someone with triage access can edit this pull request");
  const p: IssuePatch = {};
  const title = optStr(v.title, "title", 1024);
  if (title !== undefined) p.title = title.trim() ? title : fail(422, "title cannot be blank");
  const b = nullStr(v.body, "body");
  if (b !== undefined) p.body = b ?? "";
  if (v.state !== undefined) p.state = oneOf(v.state as string, ["open", "closed"] as const, "open", "state");
  return p;
}

/**
 * Merge through the engine (method merge, squash or rebase; collab-engine's /merge). The ref
 * moves by CAS in the Repo DO, attributed to the merger. Protected targets keep the reviews
 * rule: approved, and the merger approved the current head.
 */
async function merge(c: CollabCtx, d: PullData, v: Record<string, unknown>): Promise<Response> {
  const p = d.pull;
  if (!c.can("pulls:merge", p.target)) fail(403, "not permitted to merge into this branch");
  if (p.state === "merged") fail(405, "Pull Request is already merged");
  if (d.issue.state === "closed") fail(405, "Pull Request is closed");
  if (p.draft) fail(405, "Pull Request is still a draft");
  const method = oneOf((v.merge_method as string) ?? null, ["merge", "squash", "rebase"] as const, "merge", "merge_method");
  const sha = optStr(v.sha, "sha", 40);
  if (sha && sha !== p.head) fail(409, "Head branch was modified. Review and try the merge again.");
  const protectedTarget = c.isProtected(p.target);
  if (protectedTarget) {
    if (p.author === c.actor.name) fail(405, "protected branch: the author cannot merge their own pull request; an approver merges it");
    if (p.state !== "approved") fail(405, "protected branch: the pull request needs an approving review of its current head");
    if (!(await c.stub.approvedBy(p.id, c.actor.name))) fail(405, "protected branch: approve the current head before merging");
  }
  const s = await c.stub.state();
  const tip = s.refs.find((r) => r.name === p.target)?.oid ?? null;
  let merged: string;
  let done: MergeMethod;
  if (!tip) {
    merged = p.head;
    done = "fast-forward";
  } else {
    const title = optStr(v.commit_title, "commit_title", 1024);
    const msg = optStr(v.commit_message, "commit_message");
    const message =
      method === "squash"
        ? `${title ?? `${d.issue.title} (#${p.id})`}\n\n${msg ?? ""}`.trimEnd() + "\n"
        : `${title ?? `Merge pull request #${p.id}: ${d.issue.title}`}\n\n${msg ?? `Into ${p.target.replace(/^refs\/heads\//, "")}, merged by ${c.actor.name}.`}\n`;
    const out = await engine<{ method: string; oid: string | null; conflicts: string[]; pack?: { key: string; objects: number; bytes: number } | null }>(c, "merge", s.packs, {
      key: `${c.repo}/${Date.now()}-${crypto.randomUUID()}.pack`,
      ours: tip,
      theirs: p.head,
      method,
      // GitHub's "merge" always makes a merge commit; rebase fast-forwards when it can.
      fastForward: method === "rebase",
      message,
      name: c.actor.name,
      email: `${c.actor.name}@githost`,
      author: { name: p.author, email: `${p.author}@githost` },
    });
    if (out.method === "conflict") fail(405, "Pull Request is not mergeable", { conflicts: out.conflicts });
    if (method !== "merge" && out.method === "merge") fail(422, `merge_method ${method} is not supported by this engine yet`);
    if (out.pack?.objects) await c.stub.addPack(out.pack.key, out.pack.objects, out.pack.bytes, 1, c.actor.name, undefined, out.oid ? [out.oid] : []);
    merged = out.oid!;
    done = out.method as MergeMethod;
  }
  const res = await c.stub.merge(c.actor, p.id, { head: p.head, old: tip ?? ZERO, merged, method: done, requireApproval: protectedTarget });
  if (res.error === "stale") fail(409, "Base branch was modified. Try the merge again.");
  if (res.error) fail(409, "Head branch was modified. Review and try the merge again.");
  return reply({ sha: merged, merged: true, message: "Pull Request successfully merged", merge_method: done });
}

async function requested(c: CollabCtx, n: number) {
  return c.stub.requestedReviewers(n);
}

export const pullRoutes: Route[] = [
  // ---- review comments across the repository (before /pulls/:number) ----
  {
    method: "GET",
    pattern: "/pulls/comments",
    action: "pulls:read",
    async handler(c) {
      const pg = paging(c.url);
      const r = await c.stub.reviewComments(null, null, pg.page, pg.perPage);
      return page(c.url, r.items.map((m) => reviewCommentJson(c, m)), r.total, pg);
    },
  },
  {
    method: "GET",
    pattern: "/pulls/comments/:id",
    action: "pulls:read",
    async handler(c) {
      const m = await c.stub.commentById(int(c.params.id, "comment"));
      if (!m || m.path === null) fail(404, "comment not found");
      return reply(reviewCommentJson(c, m!));
    },
  },
  ...(["PATCH", "DELETE"] as const).map(
    (method): Route => ({
      method,
      pattern: "/pulls/comments/:id",
      action: "pulls:write",
      async handler(c) {
        const id = int(c.params.id, "comment");
        const m = await c.stub.commentById(id);
        if (!m || m.path === null) fail(404, "comment not found");
        if (m!.author !== c.actor.name && !c.can("pulls:triage")) fail(403, "only the comment's author or someone with triage access");
        if (method === "DELETE") {
          unwrap(await write(c, { op: "deleteComment", id }));
          return reply(null, 204);
        }
        unwrap(await write(c, { op: "editComment", id, body: str((await body(c.req)).body, "body") }));
        return reply(reviewCommentJson(c, (await c.stub.commentById(id))!));
      },
    }),
  ),
  ...(["GET", "POST"] as const).map(
    (method): Route => ({
      method,
      pattern: "/pulls/comments/:id/reactions",
      action: method === "GET" ? "pulls:read" : "pulls:write",
      async handler(c) {
        const id = int(c.params.id, "comment");
        const m = await c.stub.commentById(id);
        if (!m || m.path === null) fail(404, "comment not found");
        const r = issueRoutes.find((x) => x.pattern === "/issues/comments/:id/reactions" && x.method === method)!;
        return r.handler(c);
      },
    }),
  ),

  // ---- pull requests ----
  {
    method: "GET",
    pattern: "/pulls",
    action: "pulls:read",
    async handler(c) {
      const q = c.url.searchParams;
      const pg = paging(c.url);
      const r = await c.stub.pulls({
        state: oneOf(q.get("state"), ["open", "closed", "all"] as const, "open", "state"),
        head: q.get("head") ? branch(q.get("head")!) : null,
        base: q.get("base") ? branch(q.get("base")!) : null,
        sort: oneOf(q.get("sort"), ["created", "updated", "popularity", "long-running"] as const, "created", "sort"),
        direction: oneOf(q.get("direction"), ["asc", "desc"] as const, "desc", "direction"),
        ...pg,
      });
      return page(c.url, r.items.map((d) => pullJson(c, d)), r.total, pg);
    },
  },
  {
    method: "POST",
    pattern: "/pulls",
    action: "pulls:write",
    async handler(c) {
      const v = await body(c.req);
      if (v.issue !== undefined) fail(422, "converting an issue to a pull request is not supported; open one with title");
      const title = str(v.title, "title", 1024);
      if (!title.trim()) fail(422, "title cannot be blank");
      const headRef = branch(str(v.head, "head", 1000));
      const target = branch(str(v.base, "base", 1000));
      const s = await c.stub.state();
      const head = s.refs.find((r) => r.name === headRef)?.oid ?? fail(422, `head: no branch ${headRef.replace(/^refs\/heads\//, "")}; push it first`);
      if (!s.refs.some((r) => r.name === target)) fail(422, `base: no branch ${target.replace(/^refs\/heads\//, "")}`);
      if (s.refs.find((r) => r.name === target)?.oid === head) fail(422, `No commits between ${target.replace(/^refs\/heads\//, "")} and ${headRef.replace(/^refs\/heads\//, "")}`);
      const n = unwrap<number>(
        await write(c, {
          op: "openPull",
          pull: { title, body: nullStr(v.body, "body") ?? "", target, topic: "", headRef, head, draft: v.draft === true },
        }),
      );
      return reply(pullJson(c, (await c.stub.pull(n))!), 201, { location: `${c.apiBase}/pulls/${n}` });
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const l = await live(c, d);
      return reply(pullJson(c, (await c.stub.pull(n)) ?? d, l, await requested(c, n)));
    },
  },
  {
    method: "PATCH",
    pattern: "/pulls/:number",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const v = await body(c.req);
      const patch = await patchFrom(c, v, d);
      const base = v.base === undefined ? null : branch(str(v.base, "base", 1000));
      unwrap(await write(c, { op: "updatePull", n, patch, base }));
      return reply(pullJson(c, (await c.stub.pull(n))!, undefined, await requested(c, n)));
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/commits",
    action: "pulls:read",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      const s = await c.stub.state();
      const tip = d.pull.state === "merged" ? d.pull.base : (s.refs.find((r) => r.name === d.pull.target)?.oid ?? null);
      const log = await engine<Commit[]>(c, "log", s.packs, { start: [d.pull.head], hide: tip ? [tip] : [], limit: 250 });
      const pg = paging(c.url);
      const oldestFirst = [...log].reverse();
      return page(c.url, oldestFirst.slice((pg.page - 1) * pg.perPage, pg.page * pg.perPage).map((x) => commitJson(c, x)), oldestFirst.length, pg);
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/files",
    action: "pulls:read",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      const s = await c.stub.state();
      const tip = d.pull.state === "merged" ? d.pull.base : (s.refs.find((r) => r.name === d.pull.target)?.oid ?? null);
      const diff = await engine<{ files: DiffFile[] }>(c, "diff", s.packs, { base: tip, head: d.pull.head });
      const pg = paging(c.url);
      return page(c.url, diff.files.slice((pg.page - 1) * pg.perPage, pg.page * pg.perPage).map((f) => fileJson(c, d.pull.head, f)), diff.files.length, pg);
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/merge",
    action: "pulls:read",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      return d.pull.state === "merged" ? reply(null, 204) : reply({ message: "Not Found" }, 404);
    },
  },
  {
    method: "PUT",
    pattern: "/pulls/:number/merge",
    action: "pulls:write",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      const v = c.req.headers.get("content-length") === "0" ? {} : await body(c.req);
      return merge(c, d, v);
    },
  },

  // ---- reviews ----
  {
    method: "GET",
    pattern: "/pulls/:number/reviews",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      await pullOr404(c, n);
      const pg = paging(c.url);
      const r = await c.stub.pullReviews(n, pg.page, pg.perPage);
      return page(c.url, r.items.map((v) => reviewJson(c, n, v)), r.total, pg);
    },
  },
  {
    method: "POST",
    pattern: "/pulls/:number/reviews",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const v = await body(c.req);
      if (v.event === undefined) fail(422, "event is required: APPROVE, REQUEST_CHANGES or COMMENT (pending reviews are not supported)");
      const event = oneOf(v.event as string, ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const, "COMMENT", "event") as ReviewEvent;
      const text = nullStr(v.body, "body") ?? "";
      if (event !== "COMMENT") {
        if (d.pull.author === c.actor.name) fail(422, "you can't approve or request changes on your own pull request");
        if (!c.can("pulls:review", d.pull.target)) fail(403, "not permitted to review changes into this branch");
      }
      if (event !== "APPROVE" && !text.trim() && !(Array.isArray(v.comments) && v.comments.length)) fail(422, "body is required for REQUEST_CHANGES and COMMENT");
      const comments = (Array.isArray(v.comments) ? v.comments : v.comments === undefined ? [] : fail(422, "comments must be a list")).map((x: unknown) =>
        lineComment(x && typeof x === "object" ? (x as Record<string, unknown>) : fail(422, "bad comment"), null),
      );
      const id = unwrap<number>(
        await write(c, { op: "review", n, event, body: text, commitId: optStr(v.commit_id, "commit_id", 40) ?? null, comments }),
      );
      return reply(reviewJson(c, n, (await c.stub.pullReview(n, id))!));
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/reviews/:id",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const v = (await c.stub.pullReview(n, int(c.params.id, "review"))) ?? fail(404, "review not found");
      return reply(reviewJson(c, n, v));
    },
  },
  {
    method: "PUT",
    pattern: "/pulls/:number/reviews/:id",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      unwrap(await write(c, { op: "editReview", n, id, body: str((await body(c.req)).body, "body") }));
      return reply(reviewJson(c, n, (await c.stub.pullReview(n, id))!));
    },
  },
  {
    method: "PUT",
    pattern: "/pulls/:number/reviews/:id/dismissals",
    action: "pulls:triage",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const d = await pullOr404(c, n);
      if (!c.can("pulls:review", d.pull.target)) fail(403, "not permitted to dismiss reviews on this branch");
      unwrap(await write(c, { op: "dismissReview", n, id, message: str((await body(c.req)).message, "message") }));
      return reply(reviewJson(c, n, (await c.stub.pullReview(n, id))!));
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/reviews/:id/comments",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const pg = paging(c.url);
      const r = await c.stub.reviewComments(n, int(c.params.id, "review"), pg.page, pg.perPage);
      return page(c.url, r.items.map((m) => reviewCommentJson(c, m)), r.total, pg);
    },
  },

  // ---- review comments ----
  {
    method: "GET",
    pattern: "/pulls/:number/comments",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      await pullOr404(c, n);
      const pg = paging(c.url);
      const r = await c.stub.reviewComments(n, null, pg.page, pg.perPage);
      return page(c.url, r.items.map((m) => reviewCommentJson(c, m)), r.total, pg);
    },
  },
  {
    method: "POST",
    pattern: "/pulls/:number/comments",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const v = await body(c.req);
      const reply_to = v.in_reply_to === undefined ? null : Number.isInteger(v.in_reply_to) ? (v.in_reply_to as number) : fail(422, "in_reply_to must be a comment id");
      const id = unwrap<number>(await write(c, { op: "lineComment", n, comment: lineComment(v, reply_to) }));
      return reply(reviewCommentJson(c, (await c.stub.commentById(id))!), 201, { location: `${c.apiBase}/pulls/comments/${id}` });
    },
  },
  {
    method: "POST",
    pattern: "/pulls/:number/comments/:id/replies",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = unwrap<number>(await write(c, { op: "lineComment", n, comment: lineComment(await body(c.req), int(c.params.id, "comment")) }));
      return reply(reviewCommentJson(c, (await c.stub.commentById(id))!), 201);
    },
  },

  // ---- requested reviewers ----
  {
    method: "GET",
    pattern: "/pulls/:number/requested_reviewers",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      await pullOr404(c, n);
      return reply({ users: (await requested(c, n)).map((r) => user(c, r.login, r.kind)), teams: [] });
    },
  },
  ...(["POST", "DELETE"] as const).map(
    (method): Route => ({
      method,
      pattern: "/pulls/:number/requested_reviewers",
      action: "pulls:triage",
      async handler(c) {
        const n = int(c.params.number, "pull request");
        const logins = strList((await body(c.req)).reviewers ?? [], "reviewers");
        const who = method === "POST" ? await collaborators(c, logins, "reviewers") : logins.map((login) => ({ login, kind: "agent" as const }));
        unwrap(await write(c, { op: "reviewers", n, who, remove: method === "DELETE" }));
        return reply(pullJson(c, (await c.stub.pull(n))!, undefined, await requested(c, n)), method === "POST" ? 201 : 200);
      },
    }),
  ),
];
