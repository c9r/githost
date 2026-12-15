// GitHub v3 issue endpoints, relative to a repository: issues, comments, labels, assignees,
// milestones, reactions and issue events (docs/api/pulls.md "Issues"). Each handler makes one or two
// Repo DO calls (plus, when assigning, one collaborator lookup): bounded by construction.
import { withBodiesHtml } from "../bodies";
import type { CollabOp } from "../repo";
import { judgeReach, parseReach, reachField } from "./reach";
import { param } from "../api/param";
import { viewing } from "../push/presence";
import {
  type CollabCtx,
  type Route,
  body,
  fail,
  int,
  isoParam,
  isoTime,
  nullStr,
  oneOf,
  optStr,
  page,
  paging,
  query,
  reply,
  str,
  strList,
  unwrap,
  user,
  bundle,
  bundleParts,
  withHeaders,
} from "./http";
import {
  commentJson,
  fileCommentJson,
  fileIssueJson,
  issueEventJson,
  issueJson,
  labelJson,
  milestoneJson,
  reactionJson,
} from "./shape";
import { viewer } from "../pulls/viewer";
import { reviewJson } from "../pulls/shape";
import type { CommentData, IssueEventRow } from "./store";
import type { VerdictRow } from "../pulls/store";
import { viaConversations } from "../conversations/routes";
import { FILE_COMMENT_BASE, MAX_FILE_COMMENTS } from "../repo/record";
import type { Conversation } from "../conversations/model";
import {
  fullOf,
  type IssueData,
  type IssuePatch,
  REACTIONS,
  type Reaction,
  type Who,
} from "./store";

const write = (c: CollabCtx, op: CollabOp) => c.stub.collab(c.actor, op);

async function issueOr404(c: CollabCtx, n: number): Promise<IssueData> {
  return (await c.stub.issue(n)) ?? fail(404, "issue not found");
}

/** Resolve logins to collaborators (one lookup); unknown logins are refused, as GitHub does. */
export async function collaborators(
  c: CollabCtx,
  logins: string[],
  field: string,
): Promise<Who[]> {
  if (logins.length === 0) return [];
  // A bare name in the owner's repository is the owner's agent of that name when it has one (it
  // wins over a user of that name), looked up in the same read.
  const mine = (l: string) => `${c.owner}/${l}`.toLowerCase();
  const all = await c.assignable([
    ...logins,
    ...logins.filter((l) => !l.includes("/")).map(mine),
  ]);
  return logins.map((l) => {
    const w =
      (l.includes("/")
        ? undefined
        : all.find((x) => x.login.toLowerCase() === mine(l))) ??
      all.find((x) => x.login.toLowerCase() === l.toLowerCase());
    return w === undefined
      ? fail(422, `${field}: ${l} cannot be assigned in this repository`)
      : { login: w.login, kind: w.kind };
  });
}

const triage = (c: CollabCtx, pull: boolean) =>
  c.can(pull ? "pulls:triage" : "issues:triage");

/** Patch fields a caller may set: everything with triage, else title/body/state on their own. */
async function patchFrom(
  c: CollabCtx,
  v: Record<string, unknown>,
  issue: IssueData | null,
): Promise<IssuePatch> {
  const mayTriage = triage(c, issue?.pull === 1);
  const own = issue === null || issue.author === c.actor.name;
  const p: IssuePatch = {};
  const title = optStr(v.title, "title", 1024);
  const bodyText = nullStr(v.body, "body");
  if (title !== undefined || bodyText !== undefined || v.state !== undefined) {
    if (!mayTriage && !own)
      fail(403, "only the author or someone with triage access can edit this");
  }
  if (title !== undefined) {
    if (title.trim() === "") fail(422, "title cannot be blank");
    p.title = title;
  }
  if (bodyText !== undefined) p.body = bodyText ?? "";
  if (v.state !== undefined)
    p.state = oneOf(
      v.state as string,
      ["open", "closed"] as const,
      "open",
      "state",
    );
  if (v.state_reason !== undefined)
    p.stateReason =
      v.state_reason === null
        ? null
        : oneOf(
            v.state_reason as string,
            ["completed", "not_planned", "reopened"] as const,
            "completed",
            "state_reason",
          );
  const triaged =
    v.labels !== undefined ||
    v.assignees !== undefined ||
    v.assignee !== undefined ||
    v.milestone !== undefined;
  if (triaged && mayTriage) {
    if (v.labels !== undefined)
      p.labels = (
        Array.isArray(v.labels) ? v.labels : fail(422, "labels must be a list")
      ).map(labelName);
    if (v.assignees !== undefined)
      p.assignees = await collaborators(
        c,
        strList(v.assignees, "assignees"),
        "assignees",
      );
    else if (v.assignee !== undefined)
      p.assignees = await collaborators(
        c,
        v.assignee === null ? [] : [str(v.assignee, "assignee", 100)],
        "assignee",
      );
    if (v.milestone !== undefined)
      p.milestone =
        v.milestone === null
          ? null
          : Number.isInteger(v.milestone)
            ? (v.milestone as number)
            : fail(422, "milestone must be a number or null");
  }
  return p;
}

/** A label as a request names it: its name, or `{name}`. */
const labelName = (l: unknown): string =>
  typeof l === "string"
    ? l
    : typeof l === "object" &&
        l !== null &&
        "name" in l &&
        typeof l.name === "string"
      ? l.name
      : fail(422, "bad label");

const content = (v: unknown): Reaction =>
  (REACTIONS as readonly unknown[]).includes(v)
    ? (v as Reaction)
    : fail(422, `content must be one of ${REACTIONS.join(", ")}`);

/** GET and POST of an issue's or a comment's reactions (pulls/routes.ts serves review comments' with it). */
export async function reactionRoutes(
  c: CollabCtx,
  subject: "issue" | "comment",
  id: number,
): Promise<Response> {
  if (subject === "issue") await issueOr404(c, id);
  else if ((await c.stub.commentById(id)) === undefined)
    fail(404, "comment not found");
  if (c.req.method === "GET") {
    const p = paging(c.url);
    const r = await c.stub.reactionsOf(
      subject,
      id,
      query(c.url, "content"),
      p.page,
      p.perPage,
    );
    return page(
      c.url,
      r.items.map((x) => reactionJson(c, x)),
      r.total,
      p,
    );
  }
  const v = await body(c.req);
  const out = unwrap<{ id: number; created: boolean }>(
    await write(c, { op: "react", subject, id, content: content(v.content) }),
  );
  const r = await c.stub.reactionsOf(subject, id, undefined, 1, 100);
  const row = r.items.find((x) => x.id === out.id);
  return reply(
    row === undefined ? { id: out.id } : reactionJson(c, row),
    out.created ? 201 : 200,
  );
}

export const issueRoutes: Route[] = [
  // ---- comments across the repository (before /issues/:number) ----
  {
    method: "GET",
    pattern: "/issues/comments",
    action: "issues:read",
    async handler(c) {
      const p = paging(c.url);
      const r = await c.stub.allIssueComments(
        isoParam(c.url, "since"),
        p.page,
        p.perPage,
      );
      return page(
        c.url,
        r.items.map((m) => commentJson(c, m)),
        r.total,
        p,
      );
    },
  },
  {
    method: "GET",
    pattern: "/issues/comments/:id",
    action: "issues:read",
    async handler(c) {
      const id = int(c.params.id, "comment");
      if (id > FILE_COMMENT_BASE) {
        const f = await fileCommentOr404(c, id);
        return reply(fileCommentJson(c, f.number, id, f.entry));
      }
      const m = await c.stub.commentById(id);
      if (m === undefined || m.path !== null)
        return fail(404, "comment not found");
      return reply(commentJson(c, m));
    },
  },
  {
    method: "PATCH",
    pattern: "/issues/comments/:id",
    action: "issues:write",
    async handler(c) {
      const id = int(c.params.id, "comment");
      if (id > FILE_COMMENT_BASE) {
        const text = str((await body(c.req)).body, "body");
        const f = await changeFileComment(c, id, "PATCH", { markdown: text });
        const edited = await fileCommentOr404(c, id);
        return reply(fileCommentJson(c, f.number, id, edited.entry));
      }
      const m = await c.stub.commentById(id);
      if (m === undefined || m.path !== null)
        return fail(404, "comment not found");
      if (m.author !== c.actor.name && !c.can("issues:triage"))
        fail(403, "only the comment's author or someone with triage access");
      const text = str((await body(c.req)).body, "body");
      unwrap(await write(c, { op: "editComment", id, body: text }));
      const edited =
        (await c.stub.commentById(id)) ?? fail(404, "comment not found");
      return reply(commentJson(c, edited));
    },
  },
  {
    method: "DELETE",
    pattern: "/issues/comments/:id",
    action: "issues:write",
    async handler(c) {
      const id = int(c.params.id, "comment");
      if (id > FILE_COMMENT_BASE) {
        await changeFileComment(c, id, "DELETE", {});
        return reply(null, 204);
      }
      const m = await c.stub.commentById(id);
      if (m === undefined || m.path !== null)
        return fail(404, "comment not found");
      if (m.author !== c.actor.name && !c.can("issues:triage"))
        fail(403, "only the comment's author or someone with triage access");
      unwrap(await write(c, { op: "deleteComment", id }));
      return reply(null, 204);
    },
  },
  {
    method: "GET",
    pattern: "/issues/comments/:id/reactions",
    action: "issues:read",
    handler: (c) => reactionRoutes(c, "comment", int(c.params.id, "comment")),
  },
  {
    method: "POST",
    pattern: "/issues/comments/:id/reactions",
    action: "issues:write",
    handler: (c) => reactionRoutes(c, "comment", int(c.params.id, "comment")),
  },
  {
    method: "DELETE",
    pattern: "/issues/comments/:id/reactions/:reaction",
    action: "issues:write",
    async handler(c) {
      unwrap(
        await write(c, {
          op: "unreact",
          subject: "comment",
          id: int(c.params.id, "comment"),
          reaction: int(c.params.reaction, "reaction"),
          admin: c.admin,
        }),
      );
      return reply(null, 204);
    },
  },

  // ---- issues ----
  {
    method: "GET",
    pattern: "/issues",
    action: "issues:read",
    async handler(c) {
      const q = c.url.searchParams;
      const p = paging(c.url);
      const r = await c.stub.issueList({
        state: oneOf(
          q.get("state"),
          ["open", "closed", "all"] as const,
          "open",
          "state",
        ),
        pulls:
          q.get("pulls") === "false"
            ? false
            : q.get("pulls") === "true"
              ? true
              : undefined,
        labels: query(c.url, "labels")
          ?.split(",")
          .map((s) => s.trim())
          .filter((s) => s !== ""),
        assignee: query(c.url, "assignee"),
        creator: query(c.url, "creator"),
        mentioned: query(c.url, "mentioned"),
        milestone: query(c.url, "milestone"),
        since: isoParam(c.url, "since"),
        sort: oneOf(
          q.get("sort"),
          ["created", "updated", "comments"] as const,
          "created",
          "sort",
        ),
        direction: oneOf(
          q.get("direction"),
          ["asc", "desc"] as const,
          "desc",
          "direction",
        ),
        ...p,
      });
      const cond = await c.conditional(r.version);
      if (cond.notModified !== null) return cond.notModified;
      return withHeaders(
        page(
          c.url,
          r.items.map((i) =>
            i.kind === "issue"
              ? issueJson(c, i.issue)
              : fileIssueJson(c, i.number, i),
          ),
          r.total,
          p,
        ),
        cond.headers,
      );
    },
  },
  {
    method: "POST",
    pattern: "/issues",
    action: "issues:write",
    async handler(c) {
      const v = await body(c.req);
      const title =
        typeof v.title === "number"
          ? String(v.title)
          : str(v.title, "title", 1024);
      if (title.trim() === "") fail(422, "title cannot be blank");
      // GitHub drops labels, assignees and milestone silently for callers without triage.
      const p = await patchFrom(
        c,
        {
          labels: v.labels,
          assignees: v.assignees,
          assignee: v.assignee,
          milestone: v.milestone,
        },
        null,
      );
      const n = unwrap<number>(
        await write(c, {
          op: "createIssue",
          title,
          body: nullStr(v.body, "body") ?? "",
          labels: p.labels ?? [],
          assignees: p.assignees ?? [],
          milestone: p.milestone ?? null,
        }),
      );
      const issue = (await c.stub.issue(n)) ?? fail(404, "issue not found");
      return reply(issueJson(c, issue), 201, {
        location: `${c.apiBase}/issues/${n}`,
      });
    },
  },
  {
    method: "GET",
    pattern: "/issues/:number",
    action: "issues:read",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const d = await c.stub.issue(n);
      if (d === null)
        return reply(fileIssueJson(c, n, opening(await fileOr404(c, n))));
      const cond = await c.conditional(d.version);
      if (cond.notModified !== null) return cond.notModified;
      const merged = d.pr?.reviewState === "merged";
      return withHeaders(
        reply({
          ...issueJson(c, d),
          viewer: viewer({
            login: c.actor.name,
            decide: c.decide,
            issue: {
              author: d.author,
              state: d.state,
              locked: d.locked === 1,
              pull: d.pull === 1,
              merged,
            },
          }),
        }),
        cond.headers,
      );
    },
  },
  {
    method: "PATCH",
    pattern: "/issues/:number",
    action: "issues:write",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const found = await c.stub.issue(n);
      if (found === null) return patchFile(c, n, await body(c.req));
      const issue = found;
      const patch = await patchFrom(c, await body(c.req), issue);
      unwrap(await write(c, { op: "updateIssue", n, patch }));
      const updated = (await c.stub.issue(n)) ?? fail(404, "issue not found");
      return reply(issueJson(c, updated));
    },
  },
  {
    // Ours: an issue's conversation in one request (http.ts bundle): the issue, a page of its
    // comments (?page=) and its events, each as its own GET. The issue page and the pull request
    // page read it.
    method: "GET",
    pattern: "/issues/:number/page",
    action: "issues:read",
    async handler(c) {
      const n = encodeURIComponent(param(c, "number"));
      const num = int(c.params.number, "issue");
      // The conversation's window on the timeline (one call): its first 50 entries, its last 50,
      // and with `timeline_from` (ours: Load more) the 100 from there. The rest is a count.
      const fromQ = query(c.url, "timeline_from");
      const from =
        fromQ !== undefined && /^\d{1,9}$/.test(fromQ) ? Number(fromQ) : null;
      const [parts, w] = await Promise.all([
        pageBundle(c, n),
        c.stub.issueTimelineWindow(
          num,
          { head: 50, slice: 100, tail: 50, from },
          fullOf(c.repo),
        ),
      ]);
      const live = new Map((w?.sources ?? []).map((i) => [i.number, i]));
      const entries = (i: number) =>
        (w?.ranges[i] ?? []).map((e) => timelineJson(c, num, e, live));
      // An issue file has no timeline of its own: its comments, as its comments route gives them.
      const fileComments =
        w === null
          ? (
              await bundleParts(c, [
                {
                  key: "comments",
                  routes: issueRoutes,
                  path: `/issues/${n}/comments`,
                  query: { per_page: "100" },
                },
              ])
            ).comments
          : undefined;
      const head = {
        status: 200,
        body:
          fileComments?.status === 200 && Array.isArray(fileComments.body)
            ? (fileComments.body as Record<string, unknown>[]).map((m) => ({
                ...m,
                event: "commented",
                actor: m.user,
              }))
            : entries(0),
        link: null,
      };
      const slice = { status: 200, body: entries(1), link: null };
      const tail = { status: 200, body: entries(2), link: null };
      // The issue's and its entries' Markdown as HTML, through the one renderer (../bodies.ts):
      // at most 3 more subrequests, whatever the page holds.
      await withBodiesHtml(c, [parts.issue, head, slice, tail]);
      // Presence (push/presence.ts): an issue's page tells the viewer's Inbox here; a pull
      // request's tabs all read …/pulls/:n/page, which tells it there, so this skips them.
      const issue = parts.issue;
      if (
        issue?.status === 200 &&
        typeof issue.body === "object" &&
        issue.body !== null &&
        !("pull_request" in issue.body)
      )
        await viewing(c, "Issue", int(c.params.number, "issue"));
      return reply({
        ...parts,
        // Ours: the conversation's window. `head` from 0, `slice` from `at.slice` (null: none),
        // `tail` from `at.tail`; `total` entries in all, so what's between is a count.
        timeline: {
          status: 200,
          body: {
            head: head.body,
            slice: slice.body,
            tail: tail.body,
            total: w?.total ?? head.body.length,
            at: w?.at ?? null,
          },
          link: null,
        },
      });
    },
  },
  {
    // Ours: the triage sidebar's menus in one request (http.ts bundle): the repository's labels,
    // open milestones and assignees, each as its own GET. (Under an issue for the URL, and read
    // with the issue's permission; the lists themselves are the repository's.)
    method: "GET",
    pattern: "/issues/:number/lists",
    action: "issues:read",
    handler: (c) => {
      int(c.params.number, "issue");
      const all = { per_page: "100" };
      // `labels_q`, `milestones_q`, `assignees_q` (ours): each menu narrowed on the server, past
      // its first page; the parts and their count stay the same.
      const q = (k: string) => {
        const v = c.url.searchParams.get(`${k}_q`)?.trim() ?? "";
        return v === "" ? {} : { q: v.slice(0, 100) };
      };
      return bundle(c, [
        {
          key: "labels",
          routes: issueRoutes,
          path: "/labels",
          query: { ...all, ...q("labels") },
        },
        {
          key: "milestones",
          routes: issueRoutes,
          path: "/milestones",
          query: { ...all, state: "open", ...q("milestones") },
        },
        {
          key: "assignees",
          routes: issueRoutes,
          path: "/assignees",
          query: { ...all, ...q("assignees") },
        },
      ]);
    },
  },
  {
    method: "PUT",
    pattern: "/issues/:number/lock",
    action: "issues:triage",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const v =
        c.req.headers.get("content-length") === "0"
          ? {}
          : await body(c.req).catch(() => ({}));
      unwrap(
        await write(c, {
          op: "lock",
          n,
          locked: true,
          reason: nullStr(v.lock_reason, "lock_reason", 40) ?? null,
        }),
      );
      return reply(null, 204);
    },
  },
  {
    method: "DELETE",
    pattern: "/issues/:number/lock",
    action: "issues:triage",
    async handler(c) {
      unwrap(
        await write(c, {
          op: "lock",
          n: int(c.params.number, "issue"),
          locked: false,
          reason: null,
        }),
      );
      return reply(null, 204);
    },
  },

  // ---- an issue's comments ----
  {
    method: "GET",
    pattern: "/issues/:number/comments",
    action: "issues:read",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const p = paging(c.url);
      const r = await c.stub.issueComments(
        n,
        isoParam(c.url, "since"),
        p.page,
        p.perPage,
      );
      if (r === null) {
        // An issue file's comments, read through its conversation's pages, with the true total;
        // past MAX_FILE_COMMENTS deep, refused (the conversation's own cursor reads on).
        const offset = (p.page - 1) * p.perPage;
        if (offset >= MAX_FILE_COMMENTS)
          fail(
            422,
            `an issue file's comments are listed ${MAX_FILE_COMMENTS} deep: read the rest through its conversation (GET /api/repos/:repo/conversations/…?cursor=)`,
          );
        const f =
          (await c.stub.numberedIssueComments(n, offset, p.perPage)) ??
          fail(404, "issue not found");
        return page(
          c.url,
          f.entries.map((e) => fileCommentJson(c, n, f.ids[e.id] ?? 0, e)),
          f.total,
          p,
        );
      }
      const cond = await c.conditional(r.version);
      if (cond.notModified !== null) return cond.notModified;
      return withHeaders(
        page(
          c.url,
          r.items.map((m) => commentJson(c, m)),
          r.total,
          p,
        ),
        cond.headers,
      );
    },
  },
  {
    method: "POST",
    pattern: "/issues/:number/comments",
    action: "issues:write",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const b = await body(c.req);
      const text = str(b.body, "body");
      if (text.trim() === "") fail(422, "body cannot be blank");
      // Ours: `reach`, how each mentioned agent hears it (issues/reach.ts), judged here: a `now`
      // stands only from someone who may write to the repository.
      const asked = parseReach(b.reach);
      if (typeof asked === "string") return fail(422, asked);
      const reach = judgeReach(text, asked, c.can("contents:write"));
      // The database first: only a number it doesn't hold is tried as an issue file.
      const r = await write(c, { op: "comment", n, body: text, reach });
      if ("error" in r && r.status === 404 && r.error === "issue not found") {
        // An issue file: a comment file beside it, through its conversation (one more read), which
        // judges the same `reach` again.
        const f = await fileOr404(c, n);
        const o = await viaConversations(
          c,
          "POST",
          `/conversations/${encodeURIComponent(f.subject.id)}/entries`,
          {
            markdown: text,
            ...(Object.keys(asked).length > 0 ? { reach: asked } : {}),
          },
        );
        const entry = typeof o.entry === "string" ? o.entry : "";
        const id = await c.stub.commentFileId(entry);
        return reply(
          fileCommentJson(c, n, id, {
            id: entry,
            author: {
              login: c.actor.name,
              name: c.actor.name,
              kind: null,
              pushed_by: null,
            },
            at: new Date().toISOString(),
            markdown: text,
            truncated: false,
            edited: null,
            ...reachField(reach),
          }),
          201,
          { location: `${c.apiBase}/issues/comments/${id}` },
        );
      }
      const id = unwrap<number>(r);
      const made =
        (await c.stub.commentById(id)) ?? fail(404, "comment not found");
      return reply(commentJson(c, made), 201, {
        location: `${c.apiBase}/issues/comments/${id}`,
      });
    },
  },

  // ---- an issue's labels ----
  {
    method: "GET",
    pattern: "/issues/:number/labels",
    action: "issues:read",
    async handler(c) {
      const i = await issueOr404(c, int(c.params.number, "issue"));
      const p = paging(c.url);
      return page(
        c.url,
        i.labels
          .slice((p.page - 1) * p.perPage, p.page * p.perPage)
          .map((l) => labelJson(c, l)),
        i.labels.length,
        p,
      );
    },
  },
  ...(["POST", "PUT"] as const).map((method): Route => ({
    method,
    pattern: "/issues/:number/labels",
    action: "issues:triage",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const raw = await c.req
        .json<unknown>()
        .catch(() => fail(400, "Problems parsing JSON"));
      // A list of names, or `{labels: [...]}`.
      const list = Array.isArray(raw)
        ? raw
        : typeof raw === "object" && raw !== null && "labels" in raw
          ? raw.labels
          : undefined;
      const names = (
        Array.isArray(list) ? list : fail(422, "labels must be a list")
      ).map(labelName);
      unwrap(
        await write(c, {
          op: "labels",
          n,
          names,
          mode: method === "PUT" ? "set" : "add",
        }),
      );
      return reply((await issueOr404(c, n)).labels.map((l) => labelJson(c, l)));
    },
  })),
  {
    method: "DELETE",
    pattern: "/issues/:number/labels",
    action: "issues:triage",
    async handler(c) {
      unwrap(
        await write(c, {
          op: "labels",
          n: int(c.params.number, "issue"),
          names: [],
          mode: "set",
        }),
      );
      return reply(null, 204);
    },
  },
  {
    method: "DELETE",
    pattern: "/issues/:number/labels/:name",
    action: "issues:triage",
    async handler(c) {
      const n = int(c.params.number, "issue");
      unwrap(
        await write(c, {
          op: "labels",
          n,
          names: [param(c, "name")],
          mode: "remove",
        }),
      );
      return reply((await issueOr404(c, n)).labels.map((l) => labelJson(c, l)));
    },
  },

  // ---- assignees ----
  ...(["POST", "DELETE"] as const).map((method): Route => ({
    method,
    pattern: "/issues/:number/assignees",
    action: "issues:triage",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const logins = strList((await body(c.req)).assignees, "assignees");
      const who =
        method === "POST"
          ? await collaborators(c, logins, "assignees")
          : logins.map((login) => ({ login, kind: "agent" as const }));
      unwrap(
        await write(c, {
          op: "assignees",
          n,
          who,
          mode: method === "POST" ? "add" : "remove",
        }),
      );
      return reply(
        issueJson(c, await issueOr404(c, n)),
        method === "POST" ? 201 : 200,
      );
    },
  })),
  {
    method: "GET",
    pattern: "/assignees",
    action: "issues:read",
    async handler(c) {
      const p = paging(c.url);
      // `q` (ours): logins containing it, for a menu that searches past its first page.
      const { items, total } = await c.assignees({
        ...p,
        q: c.url.searchParams.get("q") ?? "",
      });
      return page(
        c.url,
        items.map((w) => user(c, w.login, w.kind)),
        total,
        p,
      );
    },
  },
  {
    method: "GET",
    pattern: "/assignees/:login",
    action: "issues:read",
    async handler(c) {
      const login = param(c, "login");
      return (await c.assignable([login])).length > 0
        ? reply(null, 204)
        : reply({ message: "Not Found" }, 404);
    },
  },

  // ---- reactions and events ----
  {
    method: "GET",
    pattern: "/issues/:number/reactions",
    action: "issues:read",
    handler: (c) => reactionRoutes(c, "issue", int(c.params.number, "issue")),
  },
  {
    method: "POST",
    pattern: "/issues/:number/reactions",
    action: "issues:write",
    handler: (c) => reactionRoutes(c, "issue", int(c.params.number, "issue")),
  },
  {
    method: "DELETE",
    pattern: "/issues/:number/reactions/:reaction",
    action: "issues:write",
    async handler(c) {
      unwrap(
        await write(c, {
          op: "unreact",
          subject: "issue",
          id: int(c.params.number, "issue"),
          reaction: int(c.params.reaction, "reaction"),
          admin: c.admin,
        }),
      );
      return reply(null, 204);
    },
  },
  {
    // GitHub's timeline: an issue's comments ("commented"), a pull request's reviews
    // ("reviewed") and its events, in time order, paged with Link and a total (x-total-count),
    // so a conversation reads its ends and loads its middle a page at a time. Events that repeat
    // an entry (opened, a comment's created, a review's submitted) are left out.
    method: "GET",
    pattern: "/issues/:number/timeline",
    action: "issues:read",
    async handler(c) {
      const n = int(c.params.number, "issue");
      const p = paging(c.url);
      const r = await c.stub.issueTimeline(
        n,
        [[(p.page - 1) * p.perPage, p.perPage]],
        fullOf(c.repo),
      );
      if (r === null) {
        // An issue file's (no issue row): none of its own; or a 404.
        await issueOr404(c, n);
        return page(c.url, [], 0, p);
      }
      const live = new Map(r.sources.map((i) => [i.number, i]));
      return page(
        c.url,
        (r.ranges[0] ?? []).map((e) => timelineJson(c, n, e, live)),
        r.total,
        p,
      );
    },
  },
  ...(["events"] as const).map((what): Route => ({
    method: "GET",
    pattern: `/issues/:number/${what}`,
    action: "issues:read",
    async handler(c) {
      const n = int(c.params.number, "issue");
      await issueOr404(c, n);
      const p = paging(c.url);
      const r = await c.stub.issueEvents(n, p.page, p.perPage, fullOf(c.repo));
      const live = new Map(r.sources.map((i) => [i.number, i]));
      return page(
        c.url,
        r.items.map((e) => issueEventJson(c, e, live)),
        r.total,
        p,
      );
    },
  })),

  // ---- labels ----
  {
    method: "GET",
    pattern: "/labels",
    action: "issues:read",
    async handler(c) {
      const p = paging(c.url);
      // `q` (ours): names containing it, for a menu that searches past its first page.
      const r = await c.stub.labels(
        p.page,
        p.perPage,
        c.url.searchParams.get("q") ?? "",
      );
      return page(
        c.url,
        r.items.map((l) => labelJson(c, l)),
        r.total,
        p,
      );
    },
  },
  {
    method: "POST",
    pattern: "/labels",
    action: "issues:triage",
    async handler(c) {
      const v = await body(c.req);
      const name = str(v.name, "name", 100);
      const color = optStr(v.color, "color", 7);
      const description = nullStr(v.description, "description", 100);
      const l = unwrap<Parameters<typeof labelJson>[1]>(
        await write(c, {
          op: "saveLabel",
          old: null,
          name,
          ...(color !== undefined ? { color } : {}),
          ...(description !== undefined ? { description } : {}),
        }),
      );
      return reply(labelJson(c, l), 201);
    },
  },
  {
    method: "GET",
    pattern: "/labels/:name",
    action: "issues:read",
    async handler(c) {
      const l =
        (await c.stub.label(param(c, "name"))) ?? fail(404, "label not found");
      return reply(labelJson(c, l));
    },
  },
  {
    method: "PATCH",
    pattern: "/labels/:name",
    action: "issues:triage",
    async handler(c) {
      const v = await body(c.req);
      const name = optStr(v.new_name ?? v.name, "new_name", 100);
      const color = optStr(v.color, "color", 7);
      const description = nullStr(v.description, "description", 100);
      const l = unwrap<Parameters<typeof labelJson>[1]>(
        await write(c, {
          op: "saveLabel",
          old: param(c, "name"),
          ...(name !== undefined ? { name } : {}),
          ...(color !== undefined ? { color } : {}),
          ...(description !== undefined ? { description } : {}),
        }),
      );
      return reply(labelJson(c, l));
    },
  },
  {
    method: "DELETE",
    pattern: "/labels/:name",
    action: "issues:triage",
    async handler(c) {
      unwrap(await write(c, { op: "deleteLabel", name: param(c, "name") }));
      return reply(null, 204);
    },
  },

  // ---- milestones ----
  {
    method: "GET",
    pattern: "/milestones",
    action: "issues:read",
    async handler(c) {
      const q = c.url.searchParams;
      const p = paging(c.url);
      const r = await c.stub.milestones(
        oneOf(
          q.get("state"),
          ["open", "closed", "all"] as const,
          "open",
          "state",
        ),
        oneOf(
          q.get("sort"),
          ["due_on", "completeness"] as const,
          "due_on",
          "sort",
        ),
        oneOf(q.get("direction"), ["asc", "desc"] as const, "asc", "direction"),
        p.page,
        p.perPage,
        // `q` (ours): titles containing it.
        q.get("q") ?? "",
      );
      return page(
        c.url,
        r.items.map((m) => milestoneJson(c, m)),
        r.total,
        p,
      );
    },
  },
  {
    method: "POST",
    pattern: "/milestones",
    action: "issues:triage",
    async handler(c) {
      const v = await body(c.req);
      const title = str(v.title, "title", 255);
      const description = nullStr(v.description, "description") ?? null;
      const state =
        v.state === undefined
          ? undefined
          : oneOf(
              v.state as string,
              ["open", "closed"] as const,
              "open",
              "state",
            );
      const dueOn =
        v.due_on === undefined || v.due_on === null
          ? null
          : isoTime(str(v.due_on, "due_on", 40), "due_on");
      const m = unwrap<Parameters<typeof milestoneJson>[1]>(
        await write(c, {
          op: "saveMilestone",
          n: null,
          title,
          description,
          ...(state !== undefined ? { state } : {}),
          dueOn,
        }),
      );
      return reply(milestoneJson(c, m), 201);
    },
  },
  {
    method: "GET",
    pattern: "/milestones/:number",
    action: "issues:read",
    async handler(c) {
      const m =
        (await c.stub.milestone(int(c.params.number, "milestone"))) ??
        fail(404, "milestone not found");
      return reply(milestoneJson(c, m));
    },
  },
  {
    method: "PATCH",
    pattern: "/milestones/:number",
    action: "issues:triage",
    async handler(c) {
      const v = await body(c.req);
      const n = int(c.params.number, "milestone");
      const title = optStr(v.title, "title", 255);
      const description = nullStr(v.description, "description");
      const state =
        v.state === undefined
          ? undefined
          : oneOf(
              v.state as string,
              ["open", "closed"] as const,
              "open",
              "state",
            );
      const dueOn =
        v.due_on === undefined
          ? undefined
          : v.due_on === null
            ? null
            : isoTime(str(v.due_on, "due_on", 40), "due_on");
      const m = unwrap<Parameters<typeof milestoneJson>[1]>(
        await write(c, {
          op: "saveMilestone",
          n,
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(dueOn !== undefined ? { dueOn } : {}),
        }),
      );
      return reply(milestoneJson(c, m));
    },
  },
  {
    method: "DELETE",
    pattern: "/milestones/:number",
    action: "issues:triage",
    async handler(c) {
      unwrap(
        await write(c, {
          op: "deleteMilestone",
          n: int(c.params.number, "milestone"),
        }),
      );
      return reply(null, 204);
    },
  },
];

/** The issue page's issue, as its own GET would give it (http.ts bundle). */
const pageBundle = (c: CollabCtx, n: string) =>
  bundleParts(c, [{ key: "issue", routes: issueRoutes, path: `/issues/${n}` }]);

/** The issue file numbered `n` (docs/api/record.md "Numbers for issue files"), or a 404. One DO read. */
async function fileOr404(c: CollabCtx, n: number) {
  return (await c.stub.numberedIssue(n)) ?? fail(404, "issue not found");
}

/**
 * PATCH /issues/:number on an issue file: its state, labels and assignees set through its
 * conversation (a commit as the caller), then the file read again. A title or body is the file's
 * text, changed by a commit, not here.
 */
async function patchFile(c: CollabCtx, n: number, v: Record<string, unknown>) {
  const f = await fileOr404(c, n);
  if (v.title !== undefined || v.body !== undefined)
    fail(
      422,
      `#${n} is the issue file ${f.subject.path ?? ""}: change its title or text by committing to it`,
    );
  const assignees =
    v.assignees !== undefined
      ? v.assignees
      : typeof v.assignee === "string"
        ? [v.assignee]
        : v.assignee === null
          ? []
          : undefined;
  const labels = Array.isArray(v.labels)
    ? v.labels.map((l: unknown) =>
        typeof l === "object" && l !== null && "name" in l ? l.name : l,
      )
    : v.labels;
  const payload = {
    ...(v.state !== undefined ? { state: v.state } : {}),
    ...(assignees !== undefined ? { assignees } : {}),
    ...(labels !== undefined ? { labels } : {}),
  };
  if (Object.keys(payload).length > 0)
    await viaConversations(
      c,
      "PATCH",
      `/conversations/${encodeURIComponent(f.subject.id)}`,
      payload,
    );
  return reply(
    fileIssueJson(c, n, opening((await c.stub.numberedIssue(n)) ?? f)),
  );
}

/**
 * The comment file a REST id names (repo/record.ts commentFileId), or a 404: an id whose file has
 * gone names nothing, never the comment after it. One DO read.
 */
async function fileCommentOr404(c: CollabCtx, id: number) {
  const f = await c.stub.fileComment(id);
  return f === null || f.number === null
    ? fail(404, "comment not found")
    : { ...f, number: f.number };
}

/**
 * PATCH or DELETE of a comment file by its REST id: its author, or someone with triage access,
 * through its conversation (a commit as the caller), which refuses a file changed or gone since.
 */
async function changeFileComment(
  c: CollabCtx,
  id: number,
  method: "PATCH" | "DELETE",
  payload: Record<string, unknown>,
) {
  const f = await fileCommentOr404(c, id);
  if (f.entry.author?.login !== c.actor.name && !c.can("issues:triage"))
    fail(403, "only the comment's author or someone with triage access");
  await viaConversations(
    c,
    method,
    `/conversations/${encodeURIComponent(`file:${f.issue}`)}/entries/${encodeURIComponent(f.entry.id)}`,
    payload,
  );
  return f;
}

/** A file conversation's subject and its opening's text, as fileIssueJson reads them. */
const opening = (v: Conversation) => ({
  subject: v.subject,
  markdown: v.entries[0]?.markdown ?? "",
});

/**
 * A timeline entry as GitHub's timeline gives it: a comment with `event: "commented"` and its
 * author as `actor`, a review with `event: "reviewed"`, or an event.
 */
function timelineJson(
  c: CollabCtx,
  n: number,
  e:
    | { kind: "commented"; comment: CommentData }
    | { kind: "reviewed"; review: VerdictRow }
    | { kind: "event"; event: IssueEventRow },
  live: Map<number, IssueData>,
) {
  if (e.kind === "commented") {
    const j = commentJson(c, e.comment);
    return { ...j, event: "commented", actor: j.user };
  }
  if (e.kind === "reviewed")
    return { ...reviewJson(c, n, e.review), event: "reviewed" };
  return issueEventJson(c, e.event, live);
}
