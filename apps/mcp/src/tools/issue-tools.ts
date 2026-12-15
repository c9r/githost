// The issue tools (program design/mcp.md, "Issues"): issues, issue, open_issue, update_issue,
// comment, edit_comment and delete_comment, onto the repository object's issues routes
// (repo/issues-client.ts) with S(mcp, collab) on the caller's seal. In the target the database
// issues are the only issues; issue files come back with the record and conversations aspects,
// and `promote` with them (collab-port, 2026-12-14).
//
// Every tool resolves `owner/name` and the logins it names in one directory batch, then makes one
// Repo call; a read names the people in its answer with one more batch. The Repo takes and answers
// account ids, and decides who may be named, assigned or mentioned.
//
// The answers are compact, for a model: logins for ids, ISO times, the page's URL. They become
// rest's shared shapes when rest's issues area lands (design/mcp.md, "Shared REST composition").
import {
  namedByIds,
  repoAndLogins,
  type DirectoryRepo,
  type Named,
  type WriteNames,
} from "@githost/directory/read";
import * as InboxClient from "@githost/repo/inbox";
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import { candidates } from "@githost/rest/bodies";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const COLLAB_PURPOSE = "collab";

/** GitHub's most assignees on one issue. */
const MAX_ASSIGNEES = 10;
/** The most labels one call sets. */
const MAX_LABELS = 50;
/** A page of issues: the Repo's MAX_PAGE. */
const MAX_LIST = 100;

const WRITE_ONCE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const EDIT = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const S = {
  repo: {
    type: "string",
    description: 'The repository, "owner/name".',
  },
  number: {
    type: "integer",
    minimum: 1,
    description:
      "The issue's number (a pull request's number reads its issue part).",
  },
  markdown: { type: "string", description: "The text, in Markdown." },
  comment: {
    type: "integer",
    minimum: 1,
    description: "The comment's id, from `issue`.",
  },
  logins: (what: string) => ({
    type: "array",
    items: { type: "string" },
    maxItems: MAX_ASSIGNEES,
    description: what + ": logins (an owned agent as owner/name).",
  }),
  labels: {
    type: "array",
    items: { type: "string" },
    maxItems: MAX_LABELS,
    description: "Label names (a new name makes the label).",
  },
} as const;

/** `owner/name`, split; the message when it isn't one. */
function repoName(
  a: ToolArgs,
): { readonly owner: string; readonly name: string } | string {
  const full = str(a, "repo");
  const m = full === undefined ? null : /^([^/\s]+)\/([^/\s]+)$/.exec(full);
  if (m === null || m[1] === undefined || m[2] === undefined)
    return 'repo must be "owner/name"';
  return { owner: m[1], name: m[2] };
}

/** A list of strings argument, at most `max`; undefined when absent; the message when it's wrong. */
function strings(
  a: ToolArgs,
  k: string,
  max: number,
): readonly string[] | undefined | string {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > max ||
    !v.every((x): x is string => typeof x === "string" && x !== "")
  )
    return k + " must be a list of at most " + String(max) + " names";
  return v;
}

/** A required integer argument from 1; the message when it's missing or wrong. */
function positive(a: ToolArgs, k: string): number | string {
  const n = int(a, k, 1, Number.MAX_SAFE_INTEGER);
  return n === undefined ? k + " is required" : n;
}

/**
 * The account ids `logins` name, as the directory read them: an owned agent by `owner/name`, a
 * person or organization by login. The message naming the first it doesn't know.
 */
function idsOf(
  names: WriteNames,
  logins: readonly string[],
): readonly number[] | string {
  const ids: number[] = [];
  for (const login of logins) {
    const key = login.toLowerCase();
    const id = login.includes("/")
      ? names.agents.get(key)?.id
      : names.accounts.get(key)?.id;
    if (id === undefined) return "no account or agent is named " + login;
    ids.push(id);
  }
  return ids;
}

/**
 * Who a text @mentions, as ids, from the logins rest's bodies link (bodies.ts candidates). An
 * `owner/name` is that owned agent. A bare `@name` is the repository owner's agent of that name
 * when there is one, as the engine links it, else the person. Unknown names mention no one.
 */
function mentionIds(
  names: WriteNames,
  text: string | undefined,
  full: string,
): readonly number[] {
  const owner = full.slice(0, full.indexOf("/")).toLowerCase();
  const ids = new Set<number>();
  for (const login of mentionLogins(text, full)) {
    const key = login.toLowerCase();
    const id = key.includes("/")
      ? names.agents.get(key)?.id
      : (names.agents.get(owner + "/" + key)?.id ??
        names.accounts.get(key)?.id);
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/** The logins a text might mention, for the directory batch: rest's candidates. */
function mentionLogins(
  text: string | undefined,
  full: string,
): readonly string[] {
  return text === undefined ? [] : candidates(text, full).logins;
}

/** A login for each id the directory named; the id as text for one it doesn't know. */
function loginOf(named: Named, id: number | null): string | null {
  if (id === null) return null;
  return (
    named.accounts.get(id)?.login ?? named.agents.get(id)?.login ?? String(id)
  );
}

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

/** The ids an issue names, for one directory batch. */
function issueIds(issue: Issues.Val): number[] {
  return [
    issue.author.accountId,
    ...issue.assignees,
    ...(issue.closedBy === null ? [] : [issue.closedBy.accountId]),
  ];
}

function issueView(
  issue: Issues.Val,
  named: Named,
  page: string,
): Record<string, unknown> {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    state_reason: issue.stateReason,
    pull_request: issue.isPull,
    author: loginOf(named, issue.author.accountId),
    assignees: issue.assignees.map((id) => loginOf(named, id)),
    labels: issue.labels.map((l) => l.name),
    milestone: issue.milestone?.title ?? null,
    locked: issue.locked,
    comments: issue.comments,
    created_at: iso(issue.createdAt),
    updated_at: iso(issue.updatedAt),
    closed_at: iso(issue.closedAt),
    closed_by: loginOf(named, issue.closedBy?.accountId ?? null),
    url: page,
  };
}

function commentView(
  c: Issues.CommentVal,
  named: Named,
): Record<string, unknown> {
  return {
    id: c.commentId,
    author: loginOf(named, c.author.accountId),
    body: c.body,
    created_at: iso(c.createdAt),
    updated_at: iso(c.updatedAt),
  };
}

function itemView(
  item: Issues.TimelineItem,
  named: Named,
): Record<string, unknown> {
  if (item.kind === "comment")
    return { kind: "comment", ...commentView(item.comment, named) };
  const { data } = item.event;
  return {
    kind: "event",
    event: data.event,
    actor: loginOf(named, item.event.actor?.accountId ?? null),
    at: iso(item.event.at),
  };
}

function itemIds(item: Issues.TimelineItem): number[] {
  return item.kind === "comment"
    ? [item.comment.author.accountId]
    : item.event.actor === null
      ? []
      : [item.event.actor.accountId];
}

/** The page people read an issue or pull request on, under the repository's current name. */
function pageOf(
  ctx: ToolContext,
  names: Resolved,
  number: number,
  pull: boolean,
): string {
  const full = names.repo.owner + "/" + names.repo.name;
  return (
    ctx.links + "/" + full + (pull ? "/pull/" : "/issues/") + String(number)
  );
}

/** A write's names whose repository was found. */
interface Resolved extends WriteNames {
  readonly repo: DirectoryRepo;
}

/** The repository, and the ids `logins` name; a tool error when the repository isn't found. */
async function resolve(
  ctx: ToolContext,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<Resolved | ToolResult> {
  const names = await repoAndLogins(ctx.directory, owner, name, logins);
  const { repo } = names;
  if (repo === undefined)
    return toolResult(
      true,
      { status: 404, error: "Not Found" },
      "no repository " + owner + "/" + name + " you can see",
    );
  return { ...names, repo };
}

const isResult = (x: Resolved | ToolResult): x is ToolResult => "content" in x;

function collab(ctx: ToolContext, token: string): IssuesClient.CollabAccess {
  return { RepoDomain: ctx.bindings.RepoDomain, token };
}

const issues: Tool = {
  name: "issues",
  title: "List issues",
  description:
    "Issues in a repository, open ones by default, newest first, with open and closed counts. Pull requests are left out.",
  inputSchema: object(
    {
      repo: S.repo,
      state: { type: "string", enum: ["open", "closed", "all"] },
      assignee: {
        type: "string",
        description: 'A login, "none" or "any".',
      },
      labels: S.labels,
      sort: { type: "string", enum: ["created", "updated", "comments"] },
      cursor: { type: "string", description: "The previous answer's `next`." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIST,
        description: "At most this many (default 30).",
      },
    },
    ["repo"],
  ),
  annotations: { title: "List issues", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the list, the names.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const limit = int(a, "limit", 1, MAX_LIST);
    if (typeof limit === "string") return badArguments(limit);
    const labels = strings(a, "labels", MAX_LABELS);
    if (typeof labels === "string") return badArguments(labels);
    const state = str(a, "state");
    if (
      state !== undefined &&
      state !== "open" &&
      state !== "closed" &&
      state !== "all"
    )
      return badArguments("state must be open, closed or all");
    const sort = str(a, "sort");
    if (
      sort !== undefined &&
      sort !== "created" &&
      sort !== "updated" &&
      sort !== "comments"
    )
      return badArguments("sort must be created, updated or comments");
    const assignee = str(a, "assignee");
    const byLogin =
      assignee !== undefined && assignee !== "none" && assignee !== "any";
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      byLogin ? [assignee] : [],
    );
    if (isResult(names)) return names;
    let who: number | "none" | "any" | undefined;
    if (byLogin) {
      const ids = idsOf(names, [assignee]);
      if (typeof ids === "string") return badArguments(ids);
      who = ids[0];
    } else who = assignee;
    const repoId = names.repo.id;
    const list = await ctx.call("repo", (token) =>
      IssuesClient.list(collab(ctx, token), repoId, {
        state,
        sort,
        labels,
        assignee: who,
        cursor: str(a, "cursor"),
        limit: limit ?? 30,
      }),
    );
    const named = await namedByIds(ctx.directory, list.items.flatMap(issueIds));
    return toolResult(false, {
      issues: list.items.map((i) =>
        issueView(i, named, pageOf(ctx, names, i.number, i.isPull)),
      ),
      counts: list.counts,
      next: list.next,
    });
  },
};

const issue: Tool = {
  name: "issue",
  title: "Read an issue",
  description:
    "An issue and its timeline: its state, assignees and labels, its body, then its comments and events in order, with who wrote or did each. A long timeline answers its first and last 20 items and `total`; pass `from` (an offset) for the 50 from there. Reading it marks its notification read, if you have one.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      from: {
        type: "integer",
        minimum: 0,
        description:
          "The timeline's items from this offset (50), in place of its first and last.",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "Read an issue", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the page, the names, and (on a first read) the Inbox's mark.
  bound: 4,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const from = int(a, "from", 0, Number.MAX_SAFE_INTEGER);
    if (typeof from === "string") return badArguments(from);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const page = await ctx.call("repo", (token) =>
      IssuesClient.page(collab(ctx, token), repoId, number, {
        timelineFrom: from,
      }),
    );
    const t = page.timeline;
    const items = t.middle !== null ? t.middle.items : [...t.head, ...t.tail];
    const named = await namedByIds(ctx.directory, [
      ...issueIds(page.issue),
      ...items.flatMap(itemIds),
    ]);
    if (from === undefined)
      await ctx.call("repo", (token) =>
        InboxClient.markSubjectsRead(
          { InboxDomain: ctx.bindings.InboxDomain, token },
          { accountId: ctx.principal.id },
          {
            subjects: [
              {
                repoId,
                type: page.issue.isPull ? "PullRequest" : "Issue",
                number,
                path: null,
              },
            ],
          },
        ),
      );
    const gap =
      t.middle === null && t.tailFrom > t.head.length
        ? { omitted: { from: t.head.length, to: t.tailFrom } }
        : {};
    return toolResult(false, {
      issue: {
        ...issueView(
          page.issue,
          named,
          pageOf(ctx, names, number, page.issue.isPull),
        ),
        body: page.issue.body,
      },
      timeline: {
        total: t.total,
        from: t.middle?.from ?? 0,
        items: items.map((i) => itemView(i, named)),
        ...gap,
      },
    });
  },
};

const openIssue: Tool = {
  name: "open_issue",
  title: "Open an issue",
  description:
    "Opens an issue as you, with its assignees and labels (a new label name makes the label). @mentions in the body notify who they name.",
  inputSchema: object(
    {
      repo: S.repo,
      title: { type: "string" },
      markdown: S.markdown,
      assignees: S.logins("Who works on it"),
      labels: S.labels,
    },
    ["repo", "title"],
  ),
  annotations: { title: "Open an issue", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the write.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const title = str(a, "title");
    if (title === undefined) return badArguments("title is required");
    const assignees = strings(a, "assignees", MAX_ASSIGNEES);
    if (typeof assignees === "string") return badArguments(assignees);
    const labels = strings(a, "labels", MAX_LABELS);
    if (typeof labels === "string") return badArguments(labels);
    const body = str(a, "markdown");
    const full = r.owner + "/" + r.name;
    const names = await resolve(ctx, r.owner, r.name, [
      ...(assignees ?? []),
      ...mentionLogins(body, full),
    ]);
    if (isResult(names)) return names;
    const ids = idsOf(names, assignees ?? []);
    if (typeof ids === "string") return badArguments(ids);
    const repoId = names.repo.id;
    const opened = await ctx.call("repo", (token) =>
      IssuesClient.open(collab(ctx, token), repoId, {
        title,
        body,
        labels,
        assignees: assignees === undefined ? undefined : ids,
        mentions: mentionIds(names, body, full),
      }),
    );
    const url = pageOf(ctx, names, opened.number, false);
    return toolResult(
      false,
      { number: opened.number, url },
      "opened #" + String(opened.number),
    );
  },
};

const updateIssue: Tool = {
  name: "update_issue",
  title: "Update an issue",
  description:
    "Changes an issue as you: its title or body (its author, or triage and up), its state (close as completed or not_planned, or reopen), its labels or its assignees (each replaced whole). Pass only what changes.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      title: { type: "string" },
      markdown: S.markdown,
      state: { type: "string", enum: ["open", "closed"] },
      state_reason: {
        type: "string",
        enum: ["completed", "not_planned", "reopened"],
      },
      labels: S.labels,
      assignees: S.logins("Who works on it, replacing who did"),
    },
    ["repo", "number"],
  ),
  annotations: { title: "Update an issue", ...EDIT },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const assignees = strings(a, "assignees", MAX_ASSIGNEES);
    if (typeof assignees === "string") return badArguments(assignees);
    const labels = strings(a, "labels", MAX_LABELS);
    if (typeof labels === "string") return badArguments(labels);
    const state = str(a, "state");
    if (state !== undefined && state !== "open" && state !== "closed")
      return badArguments("state must be open or closed");
    const reason = str(a, "state_reason");
    if (
      reason !== undefined &&
      reason !== "completed" &&
      reason !== "not_planned" &&
      reason !== "reopened"
    )
      return badArguments(
        "state_reason must be completed, not_planned or reopened",
      );
    const title = str(a, "title");
    const body = str(a, "markdown");
    if (
      [title, body, state, reason, labels, assignees].every(
        (x) => x === undefined,
      )
    )
      return badArguments("pass at least one thing to change");
    const full = r.owner + "/" + r.name;
    const names = await resolve(ctx, r.owner, r.name, [
      ...(assignees ?? []),
      ...mentionLogins(body, full),
    ]);
    if (isResult(names)) return names;
    const ids = idsOf(names, assignees ?? []);
    if (typeof ids === "string") return badArguments(ids);
    const repoId = names.repo.id;
    const updated = await ctx.call("repo", (token) =>
      IssuesClient.edit(collab(ctx, token), repoId, number, {
        title,
        body,
        state,
        stateReason: reason,
        labels,
        assignees: assignees === undefined ? undefined : ids,
        mentions: mentionIds(names, body, full),
      }),
    );
    return toolResult(
      false,
      {
        number,
        state: updated.state,
        state_reason: updated.stateReason,
        url: pageOf(ctx, names, number, updated.isPull),
      },
      "updated #" + String(number),
    );
  },
};

const comment: Tool = {
  name: "comment",
  title: "Comment on an issue",
  description:
    "Adds a comment as you to an issue or a pull request's conversation. @mentions notify who they name.",
  inputSchema: object(
    { repo: S.repo, number: S.number, markdown: S.markdown },
    ["repo", "number", "markdown"],
  ),
  annotations: { title: "Comment on an issue", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const body = str(a, "markdown");
    if (body === undefined) return badArguments("markdown is required");
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      mentionLogins(body, full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const made = await ctx.call("repo", (token) =>
      IssuesClient.commentOn(collab(ctx, token), repoId, number, {
        body,
        mentions: mentionIds(names, body, full),
      }),
    );
    return toolResult(
      false,
      { id: made.commentId, number, created_at: iso(made.createdAt) },
      "commented",
    );
  },
};

const editComment: Tool = {
  name: "edit_comment",
  title: "Edit a comment",
  description: "Replaces a comment's text as you.",
  inputSchema: object(
    { repo: S.repo, comment: S.comment, markdown: S.markdown },
    ["repo", "comment", "markdown"],
  ),
  annotations: { title: "Edit a comment", ...EDIT },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const id = positive(a, "comment");
    if (typeof id === "string") return badArguments(id);
    const body = str(a, "markdown");
    if (body === undefined) return badArguments("markdown is required");
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      mentionLogins(body, full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const edited = await ctx.call("repo", (token) =>
      IssuesClient.editComment(collab(ctx, token), repoId, id, {
        body,
        mentions: mentionIds(names, body, full),
      }),
    );
    return toolResult(
      false,
      { id, number: edited.issue, updated_at: iso(edited.updatedAt) },
      "edited",
    );
  },
};

const deleteComment: Tool = {
  name: "delete_comment",
  title: "Delete a comment",
  description: "Deletes a comment as you.",
  inputSchema: object({ repo: S.repo, comment: S.comment }, [
    "repo",
    "comment",
  ]),
  annotations: { title: "Delete a comment", ...EDIT },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const id = positive(a, "comment");
    if (typeof id === "string") return badArguments(id);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    await ctx.call("repo", (token) =>
      IssuesClient.deleteComment(collab(ctx, token), repoId, id),
    );
    return toolResult(false, { id, deleted: true }, "deleted");
  },
};

export {
  comment,
  deleteComment,
  editComment,
  issue,
  issues,
  openIssue,
  updateIssue,
};
