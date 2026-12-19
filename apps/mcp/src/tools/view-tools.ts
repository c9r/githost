// The views' tools (the gateway's show_for_you, now show_open; show_project and view_mark_seen):
// show_open and show_project draw what's open that names a person and where a project stands, and view_mark_seen is the
// project view's button. Listed only to a person's connection whose client draws views (tools.ts
// toolsFor).
//
// Mark seen moves only the caller's own marker for a project page, to a time no later than now: what
// the view was drawn from comes back as arguments, so a client that keeps no session (MCP
// 2026-07-28) marks as one that does. Nothing is kept between the two calls.
import { subjectLinks } from "@githost/github-shapes/notifications";
import { issueSlug } from "@githost/lib/record-page";
import { namedByIds, reposByIds } from "@githost/directory/read";
import * as InboxClient from "@githost/repo/inbox";
import { reviews as readReviews } from "@githost/repo/reads";
import * as RecordClient from "@githost/repo/record-client";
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
} from "./tool.ts";

/** What a project view showed: the reader's marker for the page, and its newest change (ms). */
interface SeenMark {
  readonly thing: string;
  readonly at: number;
}

/** A project page's marker (web's project-overview.ts names it the same): `record:<repoId>/<project>`. */
const PROJECT_MARK = /^record:\d{1,15}\/[^\p{Cc}]{1,250}$/u;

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
  otherPurposes: [CODE_PURPOSE, INBOX_PURPOSE],
  // The directory batch, the project's page, its plan, its board, the marker.
  bound: 5,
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
    const mark_seen: SeenMark | null =
      newest > 0 ? { thing, at: newest } : null;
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
      mark_seen,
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
    "The project view's Mark seen: moves your read marker for the project to the newest change the view showed, as `show_project`'s `mark_seen` gave it. It moves only your own marker, and never past now.",
  inputSchema: object(
    {
      thing: {
        type: "string",
        description: "The view's `mark_seen.thing`, as it was given.",
      },
      at: {
        type: "integer",
        minimum: 1,
        description: "The view's `mark_seen.at`, as it was given.",
      },
    },
    ["thing", "at"],
  ),
  annotations: {
    title: "Mark seen (from the view)",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: INBOX_PURPOSE,
  // The marker.
  bound: 1,
  write: true,
  view: "app",
  resource: PROJECT_VIEW,
  async handler(a, ctx) {
    const thing = str(a, "thing") ?? "";
    if (!PROJECT_MARK.test(thing))
      return badArguments("thing must be the one show_project gave");
    const given = int(a, "at", 1, Number.MAX_SAFE_INTEGER);
    if (typeof given !== "number")
      return badArguments(given ?? "at is required");
    // Nobody has seen what hasn't happened.
    const at = Math.min(given, Date.now());
    // The marker moves to the newest change the view showed, and never back.
    await ctx.call("repo", (token) =>
      InboxClient.mark(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        { accountId: ctx.principal.id },
        thing,
        { at },
      ),
    );
    return toolResult(false, { seen: true, at: iso(at) }, "marked seen");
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
              ).html_url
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
