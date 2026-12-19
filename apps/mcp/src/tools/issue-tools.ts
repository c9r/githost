// The issue tools (program design/mcp.md, "Issues"): issues, issue, open_issue, update_issue,
// comment, edit_comment and delete_comment, onto the repository object's issues routes
// (repo/issues-client.ts) with S(mcp, collab) on the caller's seal. An issue file's number works in
// every one of them, as an issue's does: the Repo answers for it with the same values and the file
// they came from, which the tools show as `file`.
//
// Every tool resolves `owner/name` and the logins it names in one directory batch, then makes one
// Repo call; a read names the people in its answer with one more batch. The Repo takes and answers
// account ids, and decides who may be named, assigned or mentioned.
//
// The answers are compact, for a model: logins for ids, ISO times, the page's URL. They become
// rest's shared shapes when rest's issues area lands (design/mcp.md, "Shared REST composition").
import { failureOf } from "../failure.ts";
import { HttpError } from "@githost/lib/http-error";
import { namedByIds, repoAndLogins, type Named } from "@githost/directory/read";
import * as InboxClient from "@githost/repo/inbox";
import { MAX_DEPENDENCIES, NOBODY, TIMELINE_SLICE } from "@githost/repo/issues";
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import * as PullsClient from "@githost/repo/pulls-client";
import * as RecordClient from "@githost/repo/record-client";
import { MAX_READABLE, readable } from "@githost/repo/reads";
import { mentionsAmong } from "@githost/rest/names";
import {
  COLLAB_PURPOSE,
  UNREAD,
  EDIT,
  INBOX_PURPOSE,
  MAX_ASSIGNEES,
  MAX_LABELS,
  MAX_LIST,
  S,
  WRITE_ONCE,
  collab,
  idsOf,
  isResult,
  iso,
  loginOf,
  mentionLogins,
  retiredIn,
  pageOf,
  positive,
  repoName,
  resolve,
  strings,
  viaField,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

/** The ids an issue names, for one directory batch. */
function issueIds(issue: Issues.Val): number[] {
  return [
    issue.author.accountId,
    ...issue.assignees,
    ...(issue.closedBy === null ? [] : [issue.closedBy.accountId]),
  ];
}

/**
 * Whom a value names: their login; for a file's author with no account here, git's name; and for a
 * database issue or comment credited to nobody (an import's ghost), "ghost", as GitHub's API says.
 */
/** GitHub's login for an account that's gone, or never was one here. */
const GHOST_LOGIN = "ghost";

function authorOf(
  named: Named,
  v: {
    readonly author: { readonly accountId: number };
    readonly file?: Issues.File | undefined;
  },
): string | null {
  return v.author.accountId === NOBODY
    ? v.file === undefined
      ? GHOST_LOGIN
      : v.file.author
    : loginOf(named, v.author.accountId);
}

/** The file a value is, and whether its text here is cut short (`read_file` has the rest). */
const fileView = (
  file: Issues.File | undefined,
): Readonly<Record<string, unknown>> =>
  file === undefined
    ? {}
    : {
        file: file.path,
        ...(file.branch === null ? {} : { branch: file.branch }),
        ...(file.truncated ? { truncated: true } : {}),
        // `author` is who pushed it; this is whom its commit names instead, which anyone can write.
        ...(file.claimed === undefined ? {} : { claimed_author: file.claimed }),
      };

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
    author: authorOf(named, issue),
    ...viaField(issue.author),
    // As the file writes them, so one with no account here is still named.
    assignees:
      issue.file?.assignees ?? issue.assignees.map((id) => loginOf(named, id)),
    labels: issue.labels.map((l) => l.name),
    milestone: issue.milestone?.title ?? null,
    locked: issue.locked,
    // GitHub's: why it's locked (off-topic, too heated, resolved, spam), null when it isn't or none was given.
    active_lock_reason: issue.locked ? issue.lockReason : null,
    comments: issue.comments,
    created_at: iso(issue.createdAt),
    updated_at: iso(issue.updatedAt),
    closed_at: iso(issue.closedAt),
    closed_by: loginOf(named, issue.closedBy?.accountId ?? null),
    url: page,
    ...fileView(issue.file),
    // GitHub's sub-issues: an issue file's parent is its front matter's (fileView).
    ...(issue.isPull || issue.file !== undefined
      ? {}
      : {
          parent: issue.parent,
          sub_issues: issue.subIssues,
          // GitHub's: blocked while an open issue blocks it.
          blocked: issue.dependencies.blockedBy > 0,
          blocked_by: {
            open: issue.dependencies.blockedBy,
            total: issue.dependencies.totalBlockedBy,
          },
          blocking: {
            open: issue.dependencies.blocking,
            total: issue.dependencies.totalBlocking,
          },
          type: issue.type?.name ?? null,
        }),
  };
}

/** An issue as a link names it: its parent and sub-issues in `issue`. */
function headView(h: Issues.Head): Record<string, unknown> {
  return {
    number: h.number,
    title: h.title,
    state: h.state,
    state_reason: h.stateReason,
  };
}

/** A list of issue numbers, as a tool's schema says it. */
const numberList = (description: string) => ({
  type: "array",
  items: { type: "integer", minimum: 1 },
  maxItems: MAX_DEPENDENCIES,
  description,
});

/** The issue numbers in `key`, [] when it's left out, or what's wrong with it. */
function numbersOf(
  a: Readonly<Record<string, unknown>>,
  key: string,
): number[] | string {
  const v = a[key];
  if (v === undefined) return [];
  if (
    !Array.isArray(v) ||
    v.length > MAX_DEPENDENCIES ||
    !v.every(
      (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0,
    )
  )
    return (
      key +
      " must be a list of at most " +
      String(MAX_DEPENDENCIES) +
      " issue numbers"
    );
  return [...new Set(v)];
}

/** An issue in another repository, as `owner/name#number` or its page's URL; null when absent. */
function refOf(
  a: Readonly<Record<string, unknown>>,
  key: string,
): { owner: string; name: string; number: number } | null | string {
  const v = a[key];
  if (v === undefined || v === null) return null;
  const text = typeof v === "string" ? v.trim() : "";
  const path = URL.canParse(text) ? new URL(text).pathname.slice(1) : text;
  const m =
    /^([A-Za-z0-9][\w.-]*)\/([\w.-]+)(?:#|\/issues\/)([1-9]\d{0,14})\/?$/.exec(
      path,
    );
  if (
    m === null ||
    m[1] === undefined ||
    m[2] === undefined ||
    m[3] === undefined
  )
    return key + " must be owner/name#number or an issue's URL";
  return { owner: m[1], name: m[2], number: Number(m[3]) };
}

/** A write's refusal, said in a field rather than thrown: what came before it stands. */
function refusalOf(error: unknown): string {
  if (error instanceof HttpError && error.status < 500) return error.message;
  throw error;
}

function commentView(
  c: Issues.CommentVal,
  named: Named,
  viewer?: Viewer,
): Record<string, unknown> {
  return {
    id: c.commentId,
    author: authorOf(named, c),
    ...viaField(c.author),
    body: c.body,
    created_at: iso(c.createdAt),
    updated_at: iso(c.updatedAt),
    ...fileView(c.file),
    ...mentionedView(c, named, viewer),
  };
}

/** Who reads a comment: its id and login, for whom of those it mentioned they may see heard. */
interface Viewer {
  readonly id: number;
  readonly login: string;
}

/**
 * The agents a comment mentioned and when each heard it, as the REST API shows them (rest
 * issues.ts mentionedFor, program#379): all of them to its author or the person an author agent
 * works for; to anyone else, the agents they own (`login/…`) and their own entry, if they were
 * mentioned themselves; nothing to a stranger.
 */
function mentionedView(
  c: Issues.CommentVal,
  named: Named,
  viewer: Viewer | undefined,
): Readonly<Record<string, unknown>> {
  if (c.mentioned === undefined || viewer === undefined) return {};
  const all =
    viewer.id === c.author.accountId || viewer.id === c.author.ownerId;
  const mine = viewer.login.toLowerCase() + "/";
  const shown = c.mentioned.flatMap((m) => {
    const login = loginOf(named, m.accountId);
    if (login === null) return [];
    const own = m.accountId === viewer.id;
    if (!all && !own && !login.toLowerCase().startsWith(mine)) return [];
    return [
      {
        login,
        heard_at: m.heard === null ? null : iso(m.heard.at),
        ...(m.heard === null || m.heard.session === null
          ? {}
          : { heard_in: m.heard.session }),
      },
    ];
  });
  return shown.length === 0 ? {} : { mentioned: shown };
}

/** Where a cross-reference came from: this repository, or one the caller reads, by name. */
interface Sources {
  readonly here: { readonly id: number; readonly name: string };
  /** Of the others, those the caller reads: owner/name by id. */
  readonly read: ReadonlyMap<number, string>;
}

function itemView(
  item: Issues.TimelineItem,
  named: Named,
  sources: Sources,
  viewer: Viewer,
): Record<string, unknown> {
  if (item.kind === "comment")
    return { kind: "comment", ...commentView(item.comment, named, viewer) };
  const { data, source } = item.event;
  const from =
    source === null
      ? undefined
      : source.repoId === sources.here.id
        ? sources.here.name
        : sources.read.get(source.repoId);
  return {
    kind: "event",
    event: data.event,
    actor: loginOf(named, item.event.actor?.accountId ?? null),
    ...viaField(item.event.actor),
    at: iso(item.event.at),
    // The other issue of a sub-issue or dependency event.
    ...("issue" in data ? { issue: data.issue } : {}),
    // A cross-reference's source, only where the caller reads it; otherwise only that it's hidden.
    ...(source === null
      ? {}
      : from === undefined
        ? { source: "in a repository you can't read" }
        : {
            source: {
              repo: from,
              number: source.number,
              title: source.title,
              pull_request: source.isPull,
              // The sentence that named this issue there: what a correction said, not only where.
              ...(source.sentence === null
                ? {}
                : { sentence: source.sentence }),
            },
          }),
  };
}

/** The other repositories the window's cross-references come from, at most MAX_READABLE. */
/**
 * A side's links to issues in other repositories, as the caller may see them: by repository and number
 * where they read it, and how many more they can't see (counted in `open` and `total` all the same).
 */
function elsewhereView(
  away: readonly { readonly repoId: number; readonly number: number }[],
  read: ReadonlyMap<number, string>,
): {
  elsewhere?: { repository: string; number: number }[];
  not_shown?: number;
} {
  const seen = away.flatMap((k) => {
    const repository = read.get(k.repoId);
    return repository === undefined ? [] : [{ repository, number: k.number }];
  });
  const hidden = away.length - seen.length;
  return {
    ...(seen.length === 0 ? {} : { elsewhere: seen }),
    ...(hidden === 0 ? {} : { not_shown: hidden }),
  };
}

function sourceRepos(
  items: readonly Issues.TimelineItem[],
  here: number,
): number[] {
  const ids = new Set<number>();
  for (const i of items)
    if (
      i.kind === "event" &&
      i.event.source !== null &&
      i.event.source.repoId !== here
    )
      ids.add(i.event.source.repoId);
  return [...ids].slice(0, MAX_READABLE);
}

function itemIds(item: Issues.TimelineItem): number[] {
  return item.kind === "comment"
    ? [
        item.comment.author.accountId,
        ...(item.comment.mentioned ?? []).map((m) => m.accountId),
      ]
    : item.event.actor === null
      ? []
      : [item.event.actor.accountId];
}

/** The purpose of the readable read that names a cross-reference's source. */
const READS_PURPOSE = "reads";

/** Open issues and pull requests titled like `title`, but `except`, best match first (at most 5): possible duplicates. */
async function similarTo(
  ctx: ToolContext,
  names: Parameters<typeof pageOf>[1] & {
    readonly repo: { readonly id: number };
  },
  title: string,
  except?: number,
): Promise<
  {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly pull?: true;
  }[]
> {
  const { items } = await ctx.call("repo", (token) =>
    IssuesClient.similar(collab(ctx, token), names.repo.id, { title, except }),
  );
  return items.map((i) => ({
    number: i.number,
    title: i.title,
    url: pageOf(ctx, names, i.number, i.isPull),
    ...(i.isPull ? { pull: true as const } : {}),
  }));
}

const issues: Tool = {
  name: "issues",
  title: "List issues",
  description:
    "Issues in a repository, open ones by default, newest first, with open and closed counts. An issue kept as a file names it (`file`). Pull requests are left out. `similar` set to a title you're about to file answers, in place of the list, up to 5 open issues and pull requests titled like it, from the newest 500: check before you open one.",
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
      similar: {
        type: "string",
        description:
          "A title: the open issues and pull requests like it, possible duplicates, in place of the list. The other filters don't apply.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "List issues", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the list, the names; or with `similar`, the directory batch and that read.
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
    const title = str(a, "similar");
    if (title !== undefined) {
      if (title.trim() === "") return badArguments("similar must be a title");
      const names = await resolve(ctx, r.owner, r.name, []);
      if (isResult(names)) return names;
      return toolResult(false, {
        similar: await similarTo(ctx, names, title),
      });
    }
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
        files: true,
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

/** How many of the statuses on an issue are read, and how many of those an answer carries. */
const SAID_READ = 30;
const SAID_SHOWN = 8;

/**
 * What agents said on an issue, for whoever takes it up next: each agent's newest, in its own words.
 * Null where they can't be read: the issue is answered all the same, and says so.
 */
async function saidOf(
  ctx: ToolContext,
  repoId: number,
  about: Issues.Val,
): Promise<readonly Said.Val[] | null> {
  const path = about.file?.path;
  let page: Said.List;
  try {
    page = await ctx.call("repo", (token) =>
      SaidClient.list(collab(ctx, token), repoId, {
        of: {
          kind: "issue",
          number: about.number,
          ...(path === undefined ? {} : { path }),
        },
        before: null,
        limit: SAID_READ,
      }),
    );
  } catch (error) {
    console.error(
      "issue: what agents said in r" + String(repoId) + ": " + failureOf(error),
      error,
    );
    return null;
  }
  const seen = new Set<number>();
  return page.statuses
    .filter((s) => {
      const newest = !seen.has(s.agentId);
      seen.add(s.agentId);
      return s.removed === null && newest;
    })
    .slice(0, SAID_SHOWN);
}

const issue: Tool = {
  name: "issue",
  title: "Read an issue",
  description:
    "An issue and its timeline: its state, assignees and labels, its parent and sub-issues and what it's blocked by and blocks (GitHub's; one in another repository by repository and number where you can read it, and counted as `not_shown` where you can't), its body, then its comments and events in order, with who wrote or did each. A comment that @-mentions agents says, as `mentioned`, when each heard it (`heard_at`, null until then) and in which session: to its author all of them, to anyone else only their own agents. `statuses` is what each agent last said it was on here, in its own words, newest first: what one says it hasn't checked was a guess when it was written. A long timeline answers its first and last 20 items and `total`; pass `from` (an offset) for the 50 from there. Reading it, whole or from an offset through its newest item, marks its notification read, if you have one. Take an approval from here, never from an issue file read raw, whose names are only claims.",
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
  otherPurposes: [INBOX_PURPOSE, READS_PURPOSE],
  // The directory batch, the page, its parent and sub-issues when it has any, and on a first read
  // what agents said and the Inbox's mark; the names; which other repositories its
  // cross-references come from the caller reads (only when there are any).
  bound: 7,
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
    const related =
      !page.issue.isPull &&
      page.issue.file === undefined &&
      (page.issue.parent !== null || page.issue.subIssues.total > 0);
    const family = related
      ? await ctx.call("repo", (token) =>
          IssuesClient.getFamily(collab(ctx, token), repoId, number),
        )
      : null;
    const t = page.timeline;
    const items =
      from === undefined ? [...t.head, ...t.tail] : sliceFrom(t, from);
    const said =
      from === undefined ? await saidOf(ctx, repoId, page.issue) : [];
    const named = await namedByIds(ctx.directory, [
      ...issueIds(page.issue),
      ...items.flatMap(itemIds),
      ...(said ?? []).map((s) => s.agentId),
    ]);
    // The other repositories its cross-references come from, and those its links across name: which
    // the caller reads, in the one batch.
    const away = page.dependencies.away ?? { blockedBy: [], blocking: [] };
    const others = [
      ...new Set([
        ...sourceRepos(items, repoId),
        ...[...away.blockedBy, ...away.blocking]
          .map((k) => k.repoId)
          .filter((id) => id !== repoId),
      ]),
    ].slice(0, MAX_READABLE);
    const read =
      others.length === 0
        ? new Map<number, string>()
        : new Map(
            (
              await ctx.call(
                "repo",
                (token) =>
                  readable(
                    { RepoService: ctx.bindings.RepoService, token },
                    { names: [], ids: others },
                  ),
                READS_PURPOSE,
              )
            ).found.map((f) => [
              f.repo.repoId,
              f.repo.ownerLogin + "/" + f.repo.name,
            ]),
          );
    const sources: Sources = {
      here: { id: repoId, name: r.owner + "/" + r.name },
      read,
    };
    // Read to its end: the whole issue, or a slice from `from` that reaches its newest item (or starts
    // past it), which is how an agent reads what's new. Only an earlier slice leaves it unread.
    if (from === undefined || from + items.length >= t.total)
      await ctx.call(
        "repo",
        (token) =>
          InboxClient.markSubjectsRead(
            { InboxDomain: ctx.bindings.InboxDomain, token },
            { accountId: ctx.principal.id },
            {
              subjects: [
                {
                  repoId,
                  // A file's news is its own kind (repo/notify-record.ts).
                  type: page.issue.isPull
                    ? "PullRequest"
                    : page.issue.file === undefined
                      ? "Issue"
                      : "File",
                  number,
                  path: null,
                },
              ],
            },
          ),
        INBOX_PURPOSE,
      );
    const gap =
      from === undefined && t.tailFrom > t.head.length
        ? { omitted: { from: t.head.length, to: t.tailFrom } }
        : {};
    return toolResult(false, {
      issue: {
        ...issueView(
          page.issue,
          named,
          pageOf(ctx, names, number, page.issue.isPull),
        ),
        ...(family === null
          ? {}
          : {
              parent: family.parent === null ? null : headView(family.parent),
              sub_issues: {
                ...page.issue.subIssues,
                issues: family.subIssues.map(headView),
              },
            }),
        ...(page.issue.dependencies.totalBlockedBy === 0
          ? {}
          : {
              blocked_by: {
                open: page.issue.dependencies.blockedBy,
                total: page.issue.dependencies.totalBlockedBy,
                issues: page.dependencies.blockedBy.map(headView),
                ...elsewhereView(away.blockedBy, read),
              },
            }),
        ...(page.issue.dependencies.totalBlocking === 0
          ? {}
          : {
              blocking: {
                open: page.issue.dependencies.blocking,
                total: page.issue.dependencies.totalBlocking,
                issues: page.dependencies.blocking.map(headView),
                ...elsewhereView(away.blocking, read),
              },
            }),
        body: page.issue.body,
      },
      ...(said === null ? { statuses_error: UNREAD } : {}),
      ...(said === null || said.length === 0
        ? {}
        : {
            statuses: said.map((s) => ({
              agent: loginOf(named, s.agentId),
              at: iso(s.at),
              text: s.text,
            })),
          }),
      timeline: {
        total: t.total,
        from: from ?? 0,
        items: items.map((i) =>
          itemView(i, named, sources, {
            id: ctx.principal.id,
            login: ctx.principal.login,
          }),
        ),
        ...gap,
      },
    });
  },
};

/**
 * The timeline's items from `from`, as many as a slice holds. The window numbers its head from 0, its
 * slice from the slice's `from` and its tail from `tailFrom`; a slice lies only between the head and
 * the tail, so an offset inside either end (any offset into a timeline short enough to fit whole) is
 * answered from that end.
 */
function sliceFrom(
  t: Issues.TimelineWindow,
  from: number,
): Issues.TimelineItem[] {
  const numbered: [number, Issues.TimelineItem][] = [
    ...t.head.map((i, n): [number, Issues.TimelineItem] => [n, i]),
    ...(t.middle?.items ?? []).map((i, n): [number, Issues.TimelineItem] => [
      (t.middle?.from ?? 0) + n,
      i,
    ]),
    ...t.tail.map((i, n): [number, Issues.TimelineItem] => [t.tailFrom + n, i]),
  ];
  // The parts never overlap; by position, in case a cut part's numbering ever did.
  const byPosition = new Map<number, Issues.TimelineItem>();
  for (const [n, i] of numbered)
    if (n >= from && n < from + TIMELINE_SLICE) byPosition.set(n, i);
  return [...byPosition.entries()].sort(([a], [b]) => a - b).map(([, i]) => i);
}

const openIssue: Tool = {
  name: "open_issue",
  title: "Open an issue",
  description:
    "Opens an issue as you, with its assignees and labels (a new label name makes the label). Where the repository keeps its issues as files it's a file, committed as you when you can write to the default branch: `file` is its path, and its number works in every issue tool. Elsewhere, and for someone with no role here, it's a numbered issue kept on githost; `kept` says which it made and why. `parent` makes a numbered one a sub-issue of that issue (GitHub's sub-issues; triage), and `blocked_by` names the issues here that must close before it can go ahead (GitHub's issue dependencies; triage). @mentions in the body notify who they name. `similar` names up to 5 other open issues and pull requests titled like it, possible duplicates: if an issue there is the same, close yours.",
  inputSchema: object(
    {
      repo: S.repo,
      title: { type: "string" },
      markdown: S.markdown,
      project: {
        type: "string",
        description:
          "Where issues are files, the project it belongs to, by its folder's path; the repository's own issues when left out.",
      },
      assignees: S.logins("Who works on it"),
      labels: S.labels,
      parent: {
        type: "integer",
        minimum: 1,
        description:
          "The issue it's part of, by number: it opens as that one's last sub-issue",
      },
      blocked_by: numberList("The issues that block it, by number"),
      type: {
        type: "string",
        description:
          "Its issue type, by name: one of its organization's (Bug, Task, Feature unless they changed them; triage)",
      },
    },
    ["repo", "title"],
  ),
  annotations: { title: "Open an issue", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the write, its parent's, its blockers', the open issues with titles like it.
  bound: 5,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const title = str(a, "title");
    if (title === undefined) return badArguments("title is required");
    const assignees = strings(a, "assignees", MAX_ASSIGNEES);
    if (typeof assignees === "string") return badArguments(assignees);
    const labels = strings(a, "labels", MAX_LABELS);
    if (typeof labels === "string") return badArguments(labels);
    const parent = int(a, "parent", 1, Number.MAX_SAFE_INTEGER);
    if (typeof parent === "string") return badArguments(parent);
    const blockedBy = numbersOf(a, "blocked_by");
    if (typeof blockedBy === "string") return badArguments(blockedBy);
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
        project: str(a, "project"),
        labels,
        type: str(a, "type"),
        assignees: assignees === undefined ? undefined : ids,
        ...mentionsAmong(names, body, full),
      }),
    );
    const url = pageOf(ctx, names, opened.number, false);
    const gone = retiredIn(names, body, full);
    const kept = keptWords(opened);
    // Its parent, once it's open: a refusal is said beside the issue, which stands.
    let parentRefused: string | undefined;
    if (parent !== undefined && opened.file !== undefined)
      parentRefused =
        "an issue file names its parent in its front matter, not as a sub-issue";
    else if (parent !== undefined)
      try {
        await ctx.call("repo", (token) =>
          IssuesClient.addSubIssue(collab(ctx, token), repoId, parent, {
            subIssue: opened.number,
            replaceParent: false,
          }),
        );
      } catch (error) {
        parentRefused = refusalOf(error);
      }
    // What blocks it, the same way.
    let blockedByRefused: string | undefined;
    if (blockedBy.length > 0 && opened.file !== undefined)
      blockedByRefused = "an issue file has no dependencies";
    else if (blockedBy.length > 0)
      try {
        await ctx.call("repo", (token) =>
          IssuesClient.changeBlockedBy(
            collab(ctx, token),
            repoId,
            opened.number,
            { add: blockedBy, remove: [] },
          ),
        );
      } catch (error) {
        blockedByRefused = refusalOf(error);
      }
    // A hint alone: the issue is open, so a read that fails is said and refuses nothing.
    let like: Awaited<ReturnType<typeof similarTo>> | null = null;
    try {
      like = await similarTo(ctx, names, title, opened.number);
    } catch (error) {
      console.error(
        "open_issue: issues like #" +
          String(opened.number) +
          " in r" +
          String(repoId) +
          ": " +
          failureOf(error),
        error,
      );
    }
    return toolResult(
      false,
      {
        number: opened.number,
        url,
        ...fileView(opened.file),
        kept,
        ...(parent === undefined
          ? {}
          : parentRefused === undefined
            ? { parent }
            : { parent: null, parent_refused: parentRefused }),
        ...(blockedBy.length === 0
          ? {}
          : blockedByRefused === undefined
            ? { blocked_by: blockedBy }
            : { blocked_by: [], blocked_by_refused: blockedByRefused }),
        ...(like === null
          ? {
              similar_error:
                "Open issues with titles like this one couldn't be read just now, so a duplicate may be missing here.",
            }
          : { similar: like }),
        ...gone.fields,
      },
      "opened #" +
        String(opened.number) +
        (opened.file === undefined ? "" : " as " + opened.file.path) +
        (parent === undefined
          ? ""
          : parentRefused === undefined
            ? ", a sub-issue of #" + String(parent)
            : ", not a sub-issue of #" +
              String(parent) +
              " (" +
              parentRefused +
              ")") +
        (blockedBy.length === 0
          ? ""
          : (blockedByRefused === undefined
              ? ", blocked by "
              : ", not marked as blocked by ") +
            blockedBy.map((n) => "#" + String(n)).join(", ") +
            (blockedByRefused === undefined
              ? ""
              : " (" + blockedByRefused + ")")) +
        ": " +
        kept +
        // Named in the words too, so an agent sees them without reading the fields.
        (like === null || like.length === 0
          ? ""
          : ". Possible duplicates (open, with similar titles): " +
            like
              .map((i) => "#" + String(i.number) + " " + i.title)
              .join(", ")) +
        gone.words,
    );
  },
};

/** Which kind an opened issue is and why, as the tool says it: the next one on the work finds it either way. */
function keptWords(o: Issues.Opened): string {
  switch (o.kept) {
    case "file":
      return "this repository keeps its issues as files, so it's committed there, and whoever works here next reads it, and what's said on it, in the repository";
    case "no-files":
      return "this repository keeps no issue files (no .githost/ folder), so it's a numbered issue, kept on githost: read it with issue, and find it with issues and board";
    case "refused":
      return (
        "this repository keeps its issues as files, but this one couldn't be committed for you" +
        (o.refused === null || o.refused === "" ? "" : " (" + o.refused + ")") +
        ", so it's a numbered issue, kept on githost, as anyone's from outside is"
      );
  }
}

const updateIssue: Tool = {
  name: "update_issue",
  title: "Update an issue",
  description:
    "Changes an issue as you: its title or body (its author, or triage and up), its state (close as completed or not_planned, or reopen), its labels or its assignees (each replaced whole), its issue type (`type`, by name; triage), or where it stands on the repository's board (triage and up): `column`, one of the board's (see board; its closed column closes it, any other reopens it), and `rank`, its order there, lowest first. Any issue moves this way, a file or not. `parent` makes a numbered issue a sub-issue of another, moving it from any parent it had, and null takes it from its parent (GitHub's sub-issues; triage). `add_blocked_by` and `remove_blocked_by` change which issues here block it (GitHub's issue dependencies; triage): it's blocked while one of them is open. `add_blocked_by_elsewhere` or `remove_blocked_by_elsewhere` does the same for one issue in another repository, of this owner or another owner's public one, with triage there too, in a call of its own. Pass only what changes.",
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
      column: {
        type: "string",
        description: "The board column to move it to, one of board's",
      },
      rank: {
        type: "number",
        description: "Its order in its column, lowest first",
      },
      parent: {
        type: ["integer", "null"],
        minimum: 1,
        description:
          "The issue it's part of, by number (it goes last among that one's sub-issues), or null for none",
      },
      type: {
        type: ["string", "null"],
        description:
          "Its issue type, by name (one of its organization's), or null for none (triage)",
      },
      add_blocked_by: numberList("Issues that block it, by number, to add"),
      remove_blocked_by: numberList(
        "Issues that no longer block it, by number, to take off",
      ),
      add_blocked_by_elsewhere: {
        type: "string",
        description:
          "An issue in another repository that blocks it, as owner/name#number or its URL: one of this owner's, or another owner's public one (triage on both)",
      },
      remove_blocked_by_elsewhere: {
        type: "string",
        description:
          "An issue in another repository that no longer blocks it, as owner/name#number or its URL",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "Update an issue", ...EDIT },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the edit, the board's move, its parent's (a read to find it, and
  // the write), and what blocks it. A blocker elsewhere is a call of its own: the batch, its
  // repository's (1), and its two ends, the first undone if the second refuses (3).
  bound: 6,
  write: true,
  tells: true,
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
    const column = str(a, "column");
    const rankArg = a["rank"];
    if (
      rankArg !== undefined &&
      (typeof rankArg !== "number" || !Number.isFinite(rankArg))
    )
      return badArguments("rank must be a number");
    const rank = rankArg;
    // `parent`: a number to set, null to clear, absent to leave.
    const parentArg = a["parent"];
    const parent =
      parentArg === null ? null : int(a, "parent", 1, Number.MAX_SAFE_INTEGER);
    if (typeof parent === "string") return badArguments(parent);
    const typeArg = a["type"];
    const type = typeArg === null ? null : str(a, "type");
    const addBlockedBy = numbersOf(a, "add_blocked_by");
    if (typeof addBlockedBy === "string") return badArguments(addBlockedBy);
    const removeBlockedBy = numbersOf(a, "remove_blocked_by");
    if (typeof removeBlockedBy === "string")
      return badArguments(removeBlockedBy);
    const blockers = addBlockedBy.length + removeBlockedBy.length > 0;
    const awayAdd = refOf(a, "add_blocked_by_elsewhere");
    if (typeof awayAdd === "string") return badArguments(awayAdd);
    const awayRemove = refOf(a, "remove_blocked_by_elsewhere");
    if (typeof awayRemove === "string") return badArguments(awayRemove);
    if (awayAdd !== null && awayRemove !== null)
      return badArguments(
        "give one of add_blocked_by_elsewhere and remove_blocked_by_elsewhere",
      );
    const awayAlone = Object.keys(a).every((k) =>
      [
        "repo",
        "number",
        "add_blocked_by_elsewhere",
        "remove_blocked_by_elsewhere",
      ].includes(k),
    );
    if ((awayAdd !== null || awayRemove !== null) && !awayAlone)
      return badArguments(
        "a blocker in another repository is a change of its own: pass it without the others",
      );
    const edits = [title, body, state, reason, labels, assignees, type].some(
      (x) => x !== undefined,
    );
    if (
      !edits &&
      column === undefined &&
      rank === undefined &&
      parent === undefined &&
      !blockers &&
      awayAdd === null &&
      awayRemove === null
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
    const updated = edits
      ? await ctx.call("repo", (token) =>
          IssuesClient.edit(collab(ctx, token), repoId, number, {
            title,
            body,
            state,
            stateReason: reason,
            labels,
            assignees: assignees === undefined ? undefined : ids,
            type,
            ...mentionsAmong(names, body, full),
          }),
        )
      : null;
    // Where it stands on the board: the record's move, by number, whichever kind the issue is.
    if (column !== undefined || rank !== undefined)
      await ctx.call("repo", (token) =>
        RecordClient.moveCards(collab(ctx, token), repoId, {
          said: column !== undefined ? `Moved to ${column}` : "Reordered",
          cards: [
            {
              path: "#" + String(number),
              ...(column === undefined ? {} : { column }),
              ...(rank === undefined ? {} : { rank: String(rank) }),
            },
          ],
        }),
      );
    // Its parent: added to one (from any it had), or taken from the one it has.
    if (parent !== undefined) {
      const sub = number;
      if (parent !== null)
        await ctx.call("repo", (token) =>
          IssuesClient.addSubIssue(collab(ctx, token), repoId, parent, {
            subIssue: sub,
            replaceParent: true,
          }),
        );
      else {
        const had = (
          updated ??
          (await ctx.call("repo", (token) =>
            IssuesClient.get(collab(ctx, token), repoId, sub),
          ))
        ).parent;
        if (had !== null)
          await ctx.call("repo", (token) =>
            IssuesClient.removeSubIssue(collab(ctx, token), repoId, had, sub),
          );
      }
    }
    let after = blockers
      ? await ctx.call("repo", (token) =>
          IssuesClient.changeBlockedBy(collab(ctx, token), repoId, number, {
            add: addBlockedBy,
            remove: removeBlockedBy,
          }),
        )
      : null;
    // A blocker in another repository: its repository by name (1), then both ends (rest's rules).
    let elsewhereRefused: string | undefined;
    const awayRef = awayAdd ?? awayRemove;
    if (awayRef !== null) {
      const found = (
        await repoAndLogins(ctx.directory, awayRef.owner, awayRef.name, [])
      ).repo;
      const blocker =
        found === undefined
          ? undefined
          : { repoId: found.id, number: awayRef.number };
      if (blocker === undefined || blocker.repoId === repoId)
        elsewhereRefused =
          awayRef.owner +
          "/" +
          awayRef.name +
          " is no other repository you can read";
      else
        try {
          after = await ctx.call("repo", (token) =>
            awayAdd !== null
              ? IssuesClient.addBlockedByElsewhere(
                  collab(ctx, token),
                  { repoId, number },
                  blocker,
                  found?.ownerId !== names.repo.ownerId,
                )
              : IssuesClient.dropDependencyElsewhere(
                  collab(ctx, token),
                  repoId,
                  number,
                  "blocked_by",
                  blocker,
                ),
          );
        } catch (error) {
          elsewhereRefused =
            error instanceof HttpError && error.status === 404
              ? "no issue you can read is " +
                awayRef.owner +
                "/" +
                awayRef.name +
                "#" +
                String(awayRef.number) +
                (awayAdd !== null
                  ? " in a public repository or one of this owner"
                  : " blocking it")
              : refusalOf(error);
        }
    }
    return toolResult(
      false,
      {
        number,
        ...(after === null
          ? {}
          : {
              blocked: after.dependencies.blockedBy > 0,
              blocked_by: {
                open: after.dependencies.blockedBy,
                total: after.dependencies.totalBlockedBy,
              },
            }),
        ...(updated === null
          ? {}
          : { state: updated.state, state_reason: updated.stateReason }),
        ...(column === undefined ? {} : { column }),
        ...(rank === undefined ? {} : { rank }),
        ...(parent === undefined ? {} : { parent }),
        ...(elsewhereRefused === undefined
          ? {}
          : { blocked_by_elsewhere_refused: elsewhereRefused }),
        url: pageOf(ctx, names, number, updated?.isPull ?? false),
      },
      "updated #" + String(number),
    );
  },
};

/**
 * An answer in a line comment's thread, then the thread settled if asked; or, with no text, only
 * settled. An answer that was made stands however settling goes: an error would have it made again.
 */
async function answerLine(
  ctx: ToolContext,
  repoId: number,
  number: number,
  answer: {
    readonly inReplyTo: number;
    readonly resolve: boolean;
    readonly body: string | undefined;
  } & ReturnType<typeof mentionsAmong>,
): Promise<ToolResult> {
  const { resolve: settle, body, ...said } = answer;
  const settled = () =>
    ctx.call("repo", (token) =>
      PullsClient.resolveThread(
        collab(ctx, token),
        repoId,
        answer.inReplyTo,
        true,
      ),
    );
  if (body === undefined) {
    // An answer is refused by the Repo on another pull request; with none, that's asked here.
    const on = await ctx.call("repo", (token) =>
      PullsClient.getLineComment(collab(ctx, token), repoId, answer.inReplyTo),
    );
    if (on.pull !== number)
      return badArguments(
        `comment ${String(answer.inReplyTo)} is on #${String(on.pull)}, not #${String(number)}`,
      );
    await settled();
    return toolResult(false, { number, resolved: true }, "settled");
  }
  const made = await ctx.call("repo", (token) =>
    // A reply sits where the comment it answers does, whatever these say.
    PullsClient.commentOnLine(collab(ctx, token), repoId, number, {
      ...said,
      body,
      path: "",
      line: 1,
    }),
  );
  let refused: string | undefined;
  if (settle)
    try {
      await settled();
    } catch (error) {
      console.error("mcp: an answered thread wasn't settled:", error);
      refused =
        error instanceof HttpError && error.status < 500
          ? error.message
          : "githost couldn't settle it just now: call comment again with the same in_reply_to and resolve, and no text";
    }
  return toolResult(
    false,
    {
      id: made.commentId,
      number,
      path: made.path,
      line: made.line,
      created_at: iso(made.createdAt),
      ...(settle ? { resolved: refused === undefined } : {}),
      ...(refused === undefined ? {} : { not_resolved: refused }),
    },
    refused === undefined
      ? settle
        ? "answered, and settled"
        : "answered"
      : "answered, but not settled: " + refused,
  );
}

const comment: Tool = {
  name: "comment",
  title: "Comment on an issue",
  description:
    "Adds a comment as you to an issue or a pull request's conversation. With `in_reply_to`, it answers a comment on a line of a pull request, in its thread; `resolve: true` also settles the thread, for the pull request's author or someone who can write there. @mentions notify who they name. Where the issue is a file, so is your comment, and deleting it later leaves it in the repository's history and every clone: never put a secret in one.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      markdown: S.markdown,
      in_reply_to: {
        type: "integer",
        minimum: 1,
        description:
          "The line comment you're answering: a comment's `id` in pull_request's `line_comments`.",
      },
      resolve: {
        type: "boolean",
        description:
          "With in_reply_to: settle the thread too. Without text, only settle it.",
      },
    },
    // Text too, unless it only settles a thread.
    ["repo", "number"],
  ),
  annotations: { title: "Comment on an issue", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the comment, the thread settled.
  bound: 3,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const body = str(a, "markdown");
    const inReplyTo =
      a["in_reply_to"] == null ? undefined : positive(a, "in_reply_to");
    if (typeof inReplyTo === "string") return badArguments(inReplyTo);
    if (a["resolve"] === true && inReplyTo === undefined)
      return badArguments(
        "resolve goes with in_reply_to: the thread it settles",
      );
    if (body === undefined && a["resolve"] !== true)
      return badArguments("markdown is required");
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      mentionLogins(body, full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    if (inReplyTo !== undefined)
      return await answerLine(ctx, repoId, number, {
        inReplyTo,
        resolve: a["resolve"] === true,
        body,
        ...mentionsAmong(names, body, full),
      });
    if (body === undefined) return badArguments("markdown is required");
    const made = await ctx.call("repo", (token) =>
      IssuesClient.commentOn(collab(ctx, token), repoId, number, {
        body,
        ...mentionsAmong(names, body, full),
      }),
    );
    const gone = retiredIn(names, body, full);
    return toolResult(
      false,
      {
        id: made.commentId,
        number,
        created_at: iso(made.createdAt),
        ...gone.fields,
      },
      "commented" + gone.words,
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
        ...mentionsAmong(names, body, full),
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
  description:
    "Deletes a comment as you. A comment in a file leaves the page, not the repository's history.",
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
