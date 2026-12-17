// The views' tools (the gateway's show_for_you, now show_open; show_project and view_mark_seen):
// show_open and show_project draw what's open that names a person and where a project stands, and view_mark_seen is the
// project view's button. Listed only to a person's connection whose client draws views (tools.ts
// toolsFor).
//
// A view acts only through a binding: what it was drawn from, kept as a row in the connection's own
// MCP session for 15 minutes (program design/mcp.md, "SessionDomain"), where the gateway sealed it
// under AUTH_SECRET. The view is given the row's id. A session is its principal's alone, so another
// connection's binding isn't found (the gateway's not_yours), and an expired one isn't either.
import { subjectLinks } from "@githost/github-shapes/notifications";
import { issueSlug } from "@githost/lib/record-page";
import { namedByIds, reposByIds } from "@githost/directory/read";
import * as InboxClient from "@githost/repo/inbox";
import { reviews as readReviews } from "@githost/repo/reads";
import * as RecordClient from "@githost/repo/record-client";
import * as SessionClient from "../session/session-client.ts";
import type * as Session from "../session/session.ts";
import { OPEN_VIEW, PROJECT_VIEW } from "../ui/ui.ts";
import { CODE_PURPOSE, readText } from "./code-tools.ts";
import {
  COLLAB_PURPOSE,
  INBOX_PURPOSE,
  S,
  collab,
  isResult,
  iso,
  loginOf,
  repoName,
  resolve,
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

/** S(mcp, session): mcp's own call to the connection's session, where the bindings are. */
const SESSION_PURPOSE = "session";
/** How long a view may act on what it drew. */
const BINDING_MS = 15 * 60_000;

/** What a project view showed: the reader's marker for the page, and its newest change (ms). */
interface SeenBinding {
  readonly thing: string;
  readonly at: number;
}

/** A seen binding's payload read back; undefined when it isn't one. */
function seenBindingOf(payload: string): SeenBinding | undefined {
  let v: unknown;
  try {
    v = JSON.parse(payload);
  } catch {
    return undefined;
  }
  return isRecord(v) &&
    typeof v.thing === "string" &&
    /^record:\d+\//.test(v.thing) &&
    typeof v.at === "number" &&
    Number.isSafeInteger(v.at) &&
    v.at > 0
    ? { thing: v.thing, at: v.at }
    : undefined;
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const sessionAccess = (
  ctx: ToolContext,
  token: string,
): Session.DomainAccess => ({
  SessionDomain: ctx.bindings.SessionDomain,
  token,
});

/** A new binding in this connection's session; "" when the request names no session. */
async function bind(ctx: ToolContext, b: SeenBinding): Promise<string> {
  const session = ctx.session;
  if (session === undefined) return "";
  const bindingId = crypto.randomUUID();
  await ctx.call(
    "mcp",
    (token) =>
      SessionClient.putBinding(
        sessionAccess(ctx, token),
        { sessionId: session.id, bindingId },
        {
          use: "view-mark-seen",
          payload: JSON.stringify(b),
          expiresAt: Date.now() + BINDING_MS,
        },
      ),
    SESSION_PURPOSE,
  );
  return bindingId;
}

/**
 * The payload of the binding `id` names in this connection's session, if it's a live one. Mark seen
 * is the one use a binding has, and its payload is read back as one (seenBindingOf).
 */
async function boundPayload(
  ctx: ToolContext,
  id: string,
): Promise<string | undefined> {
  const session = ctx.session;
  if (session === undefined || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
    return undefined;
  try {
    const got = await ctx.call(
      "mcp",
      (token) =>
        SessionClient.binding(sessionAccess(ctx, token), {
          sessionId: session.id,
          bindingId: id,
        }),
      SESSION_PURPOSE,
    );
    return got.expiresAt > Date.now() ? got.payload : undefined;
  } catch {
    // Not found, expired, or another connection's session: no binding of this view's.
    return undefined;
  }
}

/** A view tool's refusal, with the code the view and the model read (`reason`). */
const refusal = (tool: string, reason: string, msg: string): ToolResult =>
  toolResult(true, { error: msg, reason }, tool + ": " + msg);

/** The board's column for work under way. */
const DOING = /^(doing|in progress|in-progress|wip)$/i;
/** Doing cards and unseen changes the project view lists; it counts the rest. */
const DOING_SHOWN = 5;
const CHANGED_SHOWN = 10;

/** A status document's opening: its first paragraph that isn't a heading, at most 600 characters. */
function openingOf(md: string | null | undefined): string {
  if (typeof md !== "string") return "";
  const paras = md
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== "" && !p.startsWith("#"));
  return (paras[0] ?? "").slice(0, 600);
}

/** A plan's outline: its second-level headings. */
const outlineOf = (md: string | undefined): string[] =>
  md === undefined
    ? []
    : [...md.matchAll(/^##\s+(.+)$/gm)]
        .map((m) => (m[1] ?? "").trim())
        .slice(0, 12);

const showProject: Tool = {
  name: "show_project",
  title: "Show a project",
  description:
    "Shows where a project stands as a view: its status's opening, its plan's outline, its board's counts with what's in Doing and who has it, and what changed since you last looked. Read-only, with links to the project and its board. Showing it doesn't mark it seen: that's the view's Mark seen.",
  inputSchema: object(
    {
      repo: S.repo,
      project: {
        type: "string",
        description: 'The project\'s directory, e.g. "projects/web".',
      },
    },
    ["repo", "project"],
  ),
  annotations: { title: "Show a project", ...READ },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [CODE_PURPOSE, INBOX_PURPOSE, SESSION_PURPOSE],
  // The directory batch, the project's page, its plan, its board, the marker, the binding.
  bound: 6,
  write: false,
  view: "show",
  resource: PROJECT_VIEW,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const project = (str(a, "project") ?? "").replace(/^\/+|\/+$/g, "");
    if (
      project === "" ||
      project.split("/").some((x) => x === "" || x === "." || x === "..")
    )
      return badArguments(
        "project must be a project's path in the program repository",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const page = await ctx.call("repo", (token) =>
      RecordClient.readRecord(collab(ctx, token), repoId, project),
    );
    const planPath = page.project?.plan?.path ?? page.plan?.path;
    const plan =
      planPath === undefined
        ? undefined
        : await readText(ctx, names.repo, planPath, "show_project");
    const board = await ctx
      .call("repo", (token) =>
        RecordClient.readBoard(collab(ctx, token), repoId, { project }),
      )
      .catch(() => undefined);
    // The reader's marker for this page, read (at 0 never moves it), as web's project page reads it.
    const thing = "record:" + String(repoId) + "/" + project;
    const mark = await ctx.call(
      "repo",
      (token) =>
        InboxClient.mark(
          { InboxDomain: ctx.bindings.InboxDomain, token },
          { accountId: ctx.principal.id },
          thing,
          { at: 0 },
        ),
      INBOX_PURPOSE,
    );
    const seen =
      mark.previous !== null && mark.previous > 0 ? mark.previous : null;
    const activity = page.projectActivity;
    const unseen = activity.filter((c) => seen === null || c.at > seen);
    const changed = unseen.slice(0, CHANGED_SHOWN).map((c) => ({
      subject: c.subject,
      date: iso(c.at),
      author: c.author.name,
    }));
    const newest = Math.max(0, ...activity.map((c) => c.at));
    // Mark seen moves the reader's marker to the newest change this view showed, and no further.
    const binding = newest > 0 ? await bind(ctx, { thing, at: newest }) : "";
    const doingCol = board?.columns.find(
      (c) => c.value !== null && DOING.test(c.value),
    );
    const repoPage = ctx.links + "/" + names.repo.owner + "/" + names.repo.name;
    const pageUrl =
      repoPage +
      "/projects/" +
      project.split("/").map(encodeURIComponent).join("/");
    const opening = openingOf(page.status?.markdown);
    const out = {
      repo: names.repo.owner + "/" + names.repo.name,
      project,
      page: pageUrl,
      board_page:
        repoPage +
        "/board/" +
        project.split("/").map(encodeURIComponent).join("/"),
      status: {
        path: page.status?.path ?? null,
        opening: opening !== "" ? opening : (page.project?.statusLine ?? ""),
      },
      plan: {
        path: planPath ?? null,
        outline:
          plan !== undefined && "text" in plan ? outlineOf(plan.text) : [],
      },
      board:
        board === undefined
          ? null
          : {
              columns: board.columns.map((c) => ({
                value: c.value,
                count: c.count,
              })),
              doing_more: Math.max(0, (doingCol?.count ?? 0) - DOING_SHOWN),
              doing: (doingCol?.cards ?? []).slice(0, DOING_SHOWN).map((c) => ({
                title: c.title,
                assignees: c.assignees,
                page:
                  repoPage +
                  "/issues/" +
                  issueSlug(c.path)
                    .split("/")
                    .map(encodeURIComponent)
                    .join("/"),
              })),
            },
      changed,
      changed_more: unseen.length - changed.length,
      seen_at: seen === null ? null : iso(seen),
      binding,
    };
    return toolResult(
      false,
      out,
      project +
        " in " +
        out.repo +
        ": " +
        (out.status.opening.split("\n")[0] ?? "") +
        " " +
        pageUrl,
    );
  },
};

const viewMarkSeen: Tool = {
  name: "view_mark_seen",
  title: "Mark seen (from the view)",
  description:
    "The project view's Mark seen: records that you've seen what the view showed, up to its newest change, as you. Only for the view that drew it.",
  inputSchema: object(
    { binding: { type: "string", description: "The view's binding." } },
    ["binding"],
  ),
  annotations: {
    title: "Mark seen (from the view)",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: INBOX_PURPOSE,
  otherPurposes: [SESSION_PURPOSE],
  // The binding, the marker.
  bound: 2,
  write: true,
  view: "app",
  resource: PROJECT_VIEW,
  async handler(a, ctx) {
    const payload = await boundPayload(ctx, str(a, "binding") ?? "");
    const b = payload === undefined ? undefined : seenBindingOf(payload);
    if (b === undefined)
      return refusal(
        "view_mark_seen",
        "not_yours",
        "that view wasn't drawn for this connection in the last 15 minutes: show the project again",
      );
    // The marker moves to the newest change the view showed, and never back.
    await ctx.call("repo", (token) =>
      InboxClient.mark(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        { accountId: ctx.principal.id },
        b.thing,
        { at: b.at },
      ),
    );
    return toolResult(false, { seen: true, at: iso(b.at) }, "marked seen");
  },
};

/** Rows a page of what's open; and how far into each source it reads. */
const OPEN_PAGE = 3;
const OPEN_READ = 30;

/** What's open that names you, by the GitHub mechanism that names you. */
type OpenKind = "review" | "assigned" | "mention" | "goal_done";

interface OpenItem {
  readonly kind: OpenKind;
  readonly title: string;
  readonly repo: string;
  readonly page: string;
  readonly at: string;
  readonly number?: number;
  readonly author?: string;
}

/** A notification's reason, as the kind of row it is; undefined for those the view leaves out. */
const KIND_OF: Readonly<Record<string, OpenKind>> = {
  assign: "assigned",
  mention: "mention",
  team_mention: "mention",
  goal_closed: "goal_done",
};

/** Each kind's words in the text answer, as the view says them. */
const SAID: Readonly<Record<OpenKind, string>> = {
  review: "Review requested",
  assigned: "Assigned",
  mention: "Mentioned",
  goal_done: "Goal closed",
};

const showOpen: Tool = {
  name: "show_open",
  title: "Show what's open",
  description:
    "Shows what's open that names you across your programs as a view, through GitHub's own mechanisms: open pull requests whose review is requested of you, and your unread notifications for an assignment, a mention (an open question is an issue, often labeled `question`, that mentions you) or a goal you set that was closed. Newest first, " +
    String(OPEN_PAGE) +
    " at a time (`page` for more). Every row links to its page. Showing it marks nothing as seen.",
  inputSchema: object(
    {
      page: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "Which page: 1 is the newest.",
      },
    },
    [],
  ),
  annotations: { title: "Show what's open", ...READ },
  purpose: INBOX_PURPOSE,
  otherPurposes: ["reads"],
  // The review requests, the notifications, and the repositories' and the authors' names.
  bound: 4,
  write: false,
  view: "show",
  resource: OPEN_VIEW,
  async handler(a, ctx) {
    const page = int(a, "page", 1, 10);
    if (typeof page === "string") return badArguments(page);
    const p = page ?? 1;
    const inbox = (token: string) => ({
      InboxDomain: ctx.bindings.InboxDomain,
      token,
    });
    const me = { accountId: ctx.principal.id };
    const reviews = await ctx.call(
      "repo",
      (token) =>
        readReviews(
          { RepoService: ctx.bindings.RepoService, token },
          {
            filter: "involved",
            state: "open",
            kind: "pull",
            repoId: null,
            cursor: null,
            limit: OPEN_READ,
          },
        ),
      "reads",
    );
    const threads = await ctx.call("repo", (token) =>
      InboxClient.threads(inbox(token), me, {
        all: false,
        participating: false,
        since: null,
        before: null,
        repoId: null,
        cursor: null,
        limit: 50,
      }),
    );
    const requested = reviews.reviews.filter(
      (r) =>
        r.pull !== null &&
        r.pull.waitingOn.kind === "reviewers" &&
        r.pull.waitingOn.accounts.includes(ctx.principal.id),
    );
    const reviewing = new Set(
      requested.map((r) => String(r.repoId) + "#" + String(r.number)),
    );
    // A pull request whose review is requested is listed once, as a review.
    const named = threads.threads.filter(
      (t) =>
        t.repo !== null &&
        KIND_OF[t.reason] !== undefined &&
        !(
          t.subject.type === "PullRequest" &&
          reviewing.has(
            String(t.repo.repoId) + "#" + String(t.subject.number ?? ""),
          )
        ),
    );
    const repos = await reposByIds(ctx.directory, [
      ...requested.map((r) => r.repoId),
      ...named.flatMap((t) => (t.repo === null ? [] : [t.repo.repoId])),
    ]);
    const authors = await namedByIds(ctx.directory, [
      ...new Set(requested.map((r) => r.authorId)),
    ]);
    const full = (id: number): string | undefined => {
      const r = repos.get(id);
      return r === undefined ? undefined : r.owner + "/" + r.name;
    };
    const items: OpenItem[] = [];
    for (const r of requested) {
      const repo = full(r.repoId);
      if (repo === undefined) continue;
      items.push({
        kind: "review",
        title: r.title,
        repo,
        number: r.number,
        author: loginOf(authors, r.authorId) ?? "",
        page: ctx.links + "/" + repo + "/pull/" + String(r.number),
        at: iso(r.updatedAt) ?? "",
      });
    }
    for (const t of named) {
      const kind = KIND_OF[t.reason];
      const repo = t.repo === null ? undefined : full(t.repo.repoId);
      if (kind === undefined || repo === undefined) continue;
      items.push({
        kind,
        title: t.subject.title,
        repo,
        // Its web page, absolute: the Inbox keeps a by-id path (or none).
        page:
          t.subject.url !== ""
            ? subjectLinks(
                ctx.links,
                repo,
                t.subject.type,
                t.subject.url,
                t.subject.number,
              )
                .html_url
            : ctx.links + "/" + repo,
        at: iso(t.updatedAt) ?? "",
      });
    }
    items.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
    const shown = items.slice((p - 1) * OPEN_PAGE, p * OPEN_PAGE);
    const more = items.length > p * OPEN_PAGE;
    const lines = shown.map(
      (i) => SAID[i.kind] + ": " + i.title + " (" + i.repo + ") " + i.page,
    );
    return toolResult(
      false,
      {
        items: shown,
        page: p,
        more,
        total: items.length,
        ...(threads.withheld === undefined
          ? {}
          : { withheld: threads.withheld }),
      },
      shown.length === 0
        ? threads.withheld === undefined
          ? "Nothing open names you."
          : "Nothing open that you may see here names you. Your token or grant leaves out: " +
            threads.withheld.join(", ") +
            "."
        : lines.join("\n") +
            (more
              ? "\n" +
                String(items.length - p * OPEN_PAGE) +
                " more: page " +
                String(p + 1)
              : ""),
    );
  },
};

export { showOpen, showProject, viewMarkSeen };
