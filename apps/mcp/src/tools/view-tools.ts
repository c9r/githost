// The decision view's tools (the gateway's show_decision and view_decide; program
// tests/parity/authority.ts A-718, A-719): show_decision is `decision`'s answer drawn as a view,
// and view_decide is the view's button. Listed only to a person's connection whose client draws
// views (tools.ts toolsFor).
//
// A view acts only through a binding: what it was drawn from (the repository, the file, its blob
// and the options shown), kept as a row in the connection's own MCP session for 15 minutes
// (program design/mcp.md, "SessionDomain"), where the gateway sealed it under AUTH_SECRET. The view
// is given the row's id. A session is its principal's alone, so another connection's binding isn't
// found (the gateway's not_yours), and an expired one isn't either. A binding is made only for
// someone the decision asks who can write (`decision`'s viewer.can_decide), and the tap commits
// against the blob that was shown: a file changed since is refused (stale), never overwritten.
import { withDecided } from "@githost/lib/front-matter";
import * as CommitsClient from "@githost/repo/commits-client";
import { namedByIds, reposByIds } from "@githost/directory/read";
import { frontOf, frontValue } from "@githost/lib/front-matter";
import * as InboxClient from "@githost/repo/inbox";
import { reviews as readReviews } from "@githost/repo/reads";
import * as RecordClient from "@githost/repo/record-client";
import * as SessionClient from "../session/session-client.ts";
import type * as Session from "../session/session.ts";
import { DECISION_VIEW, FOR_YOU_VIEW, PROJECT_VIEW } from "../ui/ui.ts";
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
import { decision } from "./decision-tools.ts";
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

/** What a decision view was drawn from: the repository, the file, its blob, the options shown. */
interface DecideBinding {
  readonly repo: string;
  readonly path: string;
  /**
   * The blob shown; null for a For you row, drawn from the Inbox's card: deciding it then needs the
   * file still open with the options shown.
   */
  readonly oid: string | null;
  readonly options: readonly string[];
}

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
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** One decision a binding holds; undefined when it isn't one. */
function decideRowOf(v: unknown): DecideBinding | undefined {
  if (
    !isRecord(v) ||
    typeof v.repo !== "string" ||
    typeof v.path !== "string" ||
    !(typeof v.oid === "string" || v.oid === null) ||
    !isStrings(v.options)
  )
    return undefined;
  return { repo: v.repo, path: v.path, oid: v.oid, options: v.options };
}

/**
 * A binding's payload read back: one decision, or a For you page's (`rows`, `row` the one asked);
 * undefined when it isn't one.
 */
function decideBindingOf(
  payload: string,
  row: number | undefined,
): DecideBinding | undefined {
  let v: unknown;
  try {
    v = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (row === undefined) return decideRowOf(v);
  return isRecord(v) && Array.isArray(v.rows)
    ? decideRowOf(v.rows[row])
    : undefined;
}

const sessionAccess = (
  ctx: ToolContext,
  token: string,
): Session.DomainAccess => ({
  SessionDomain: ctx.bindings.SessionDomain,
  token,
});

/** A new binding in this connection's session; "" when the request names no session. */
async function bind(
  ctx: ToolContext,
  b: DecideBinding | SeenBinding | { readonly rows: readonly DecideBinding[] },
  use: Session.BindingUse = "view-decide",
): Promise<string> {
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
          use,
          payload: JSON.stringify(b),
          expiresAt: Date.now() + BINDING_MS,
        },
      ),
    SESSION_PURPOSE,
  );
  return bindingId;
}

/** The payload of the binding `id` names in this connection's session, if it's a live one for `use`. */
async function boundPayload(
  ctx: ToolContext,
  id: string,
  use: Session.BindingUse,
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
    return got.use === use && got.expiresAt > Date.now()
      ? got.payload
      : undefined;
  } catch {
    // Not found, expired, or another connection's session: no binding of this view's.
    return undefined;
  }
}

/**
 * The view-decide binding `id` names, if it's this connection's and live: a binding's id, or a For
 * you row's, `<id>_<row>`.
 */
async function boundTo(
  ctx: ToolContext,
  id: string,
): Promise<DecideBinding | undefined> {
  const m = /^([A-Za-z0-9-]{1,64})(?:_(\d{1,2}))?$/.exec(id);
  const base = m?.[1];
  if (base === undefined) return undefined;
  const row = m?.[2] === undefined ? undefined : Number(m[2]);
  const payload = await boundPayload(ctx, base, "view-decide");
  return payload === undefined ? undefined : decideBindingOf(payload, row);
}

/** Whether a decision file is still open (no `decided:`) and lists exactly `options`. */
function openWith(text: string, options: readonly string[]): boolean {
  const front = frontOf(text);
  if (front === null) return false;
  const decided = frontValue(front.lines, "decided");
  const listed = frontValue(front.lines, "options");
  const now =
    listed === undefined ? [] : typeof listed === "string" ? [listed] : listed;
  return (
    (decided === undefined ||
      (typeof decided === "string" ? decided : decided.join("")).trim() ===
        "") &&
    now.length === options.length &&
    now.every((o, i) => o === options[i])
  );
}

/** A view tool's refusal, with the code the view and the model read (`reason`). */
const refusal = (tool: string, reason: string, msg: string): ToolResult =>
  toolResult(true, { error: msg, reason }, tool + ": " + msg);

const showDecision: Tool = {
  name: "show_decision",
  title: "Show a decision",
  description:
    "Shows the decision file `item` as a view with its question and options, where you can decide it with one tap. The answer also carries the decision's data and its page.",
  inputSchema: object(
    {
      repo: S.repo,
      item: {
        type: "string",
        description:
          "The decision file's path, a .md file in a project's decisions/ folder.",
      },
    },
    ["repo", "item"],
  ),
  annotations: { title: "Show a decision", ...READ },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [SESSION_PURPOSE],
  // `decision`'s three, and the binding.
  bound: 4,
  write: false,
  view: "show",
  resource: DECISION_VIEW,
  async handler(a, ctx) {
    const shown = await decision.handler(
      { repo: a["repo"], path: a["item"] },
      ctx,
    );
    if (shown.isError === true) return shown;
    const d = shown.structuredContent;
    const viewer = d["viewer"];
    const path = d["path"];
    const oid = d["oid"];
    const options = d["options"];
    const repo = str(a, "repo") ?? "";
    // A binding only for someone who may decide it: the view shows the options as buttons then.
    const binding =
      isRecord(viewer) &&
      viewer["can_decide"] === true &&
      typeof path === "string" &&
      typeof oid === "string" &&
      isStrings(options)
        ? await bind(ctx, { repo, path, oid, options })
        : "";
    return toolResult(false, { ...d, repo, binding });
  },
};

/**
 * The trailers that say how a person's act came (program notebooks/mcp.md, "Attribution"):
 * `Via: view`, and the client's name as it said at initialize, its control characters made spaces
 * (a newline would start a trailer of its own) and cut to 100.
 */
function viaTrailers(client: string): string {
  let line = "";
  for (const ch of client) {
    const c = ch.charCodeAt(0);
    line += c < 0x20 || c === 0x7f ? " " : ch;
  }
  const name = line.trim().slice(0, 100);
  return name === "" ? "Via: view" : "Via: view\nVia-Client: " + name;
}

const viewDecide: Tool = {
  name: "view_decide",
  title: "Decide (from the view)",
  description:
    "The decision view's button: commits `decided: <option>` to the decision the view showed, as you, labeled as made in the view. Only for the view that drew it; refused if the decision changed since. Answers with a new binding for the file as it now is, so the view can change the answer.",
  inputSchema: object(
    {
      binding: { type: "string", description: "The view's binding." },
      option: { type: "string", description: "The option tapped." },
    },
    ["binding", "option"],
  ),
  annotations: {
    title: "Decide (from the view)",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [CODE_PURPOSE, SESSION_PURPOSE],
  // The binding, the directory batch, the file's text, the commit, the new binding.
  bound: 5,
  write: true,
  view: "app",
  resource: DECISION_VIEW,
  async handler(a, ctx) {
    const b = await boundTo(ctx, str(a, "binding") ?? "");
    if (b === undefined)
      return refusal(
        "view_decide",
        "not_yours",
        "that view wasn't drawn for this connection in the last 15 minutes: show the decision again",
      );
    const option = str(a, "option") ?? "";
    if (!b.options.includes(option))
      return badArguments(
        "option must be one of those shown: " + b.options.join(", "),
      );
    const r = repoName({ repo: b.repo });
    if (typeof r === "string") return badArguments(r);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const read = await readText(ctx, names.repo, b.path, "view_decide");
    if (!("oid" in read)) return read;
    // What was shown is what's decided: a file changed since it was drawn isn't decided from it. A
    // For you row showed the Inbox's card, not a blob: the file must still be open, its options those.
    if (b.oid === null ? !openWith(read.text, b.options) : read.oid !== b.oid)
      return refusal(
        "view_decide",
        "stale",
        "the decision changed since it was shown: show it again",
      );
    const decided = withDecided(read.text, option);
    if ("refused" in decided)
      return refusal(
        "view_decide",
        "stale",
        decided.refused === "not an option"
          ? option + " isn't one of " + b.path + "'s options: show it again"
          : b.path + " is no longer a decision file",
      );
    const repoId = names.repo.id;
    const done = await ctx.call("repo", (token) =>
      CommitsClient.commitFiles(collab(ctx, token), repoId, {
        message:
          "Decided: " +
          option +
          "\n\n" +
          viaTrailers(ctx.session?.clientName ?? ""),
        edits: [{ path: b.path, content: decided.text, base: read.oid }],
      }),
    );
    const now = done.blobs[b.path];
    const page =
      ctx.links +
      "/" +
      names.repo.owner +
      "/" +
      names.repo.name +
      "/decisions/" +
      b.path.split("/").map(encodeURIComponent).join("/");
    return toolResult(
      false,
      {
        decided: option,
        commit: done.commit,
        page,
        // The file as it now is, so the view can change the answer.
        binding: now === undefined ? "" : await bind(ctx, { ...b, oid: now }),
      },
      "decided: " + page,
    );
  },
};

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
    const binding =
      newest > 0
        ? await bind(ctx, { thing, at: newest }, "view-mark-seen")
        : "";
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
                  c.path.split("/").map(encodeURIComponent).join("/"),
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
    const payload = await boundPayload(
      ctx,
      str(a, "binding") ?? "",
      "view-mark-seen",
    );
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

/** For you's rows a page, as main's; and how far into each source it reads. */
const FOR_YOU_PAGE = 3;
const FOR_YOU_READ = 30;
/** A binding's payload at most (the session's MAX_BINDING_PAYLOAD is 4096 bytes), with room. */
const ROWS_PAYLOAD = 3800;

interface ForYouItem {
  readonly kind: "decision" | "review" | "goal_done";
  readonly title: string;
  readonly repo: string;
  readonly page: string;
  readonly at: string;
  readonly path?: string;
  readonly options?: readonly string[];
  readonly recommend?: string | null;
  readonly asked_by?: string | null;
  readonly number?: number;
  readonly author?: string;
  binding?: string;
}

const showForYou: Tool = {
  name: "show_for_you",
  title: "Show what needs you",
  description:
    "Shows what needs you across your programs as a view: decisions asked of you (each answerable in place), review requests waiting on you, and goals you set that are claimed done, newest first, " +
    String(FOR_YOU_PAGE) +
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
  annotations: { title: "Show what needs you", ...READ },
  purpose: INBOX_PURPOSE,
  otherPurposes: ["reads", SESSION_PURPOSE],
  // The decisions asked, the review requests, the notifications, the repositories' and the
  // authors' names, and the page's one binding.
  bound: 6,
  write: false,
  view: "show",
  resource: FOR_YOU_VIEW,
  async handler(a, ctx) {
    const page = int(a, "page", 1, 10);
    if (typeof page === "string") return badArguments(page);
    const p = page ?? 1;
    const inbox = (token: string) => ({
      InboxDomain: ctx.bindings.InboxDomain,
      token,
    });
    const me = { accountId: ctx.principal.id };
    const asked = await ctx.call("repo", (token) =>
      InboxClient.decisions(inbox(token), me, {
        repoIds: [],
        cursor: null,
        limit: FOR_YOU_READ,
      }),
    );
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
            limit: FOR_YOU_READ,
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
    const decisions = asked.decisions.filter(
      (d) => d.open && d.card["kind"] === "file",
    );
    const waiting = reviews.reviews.filter(
      (r) =>
        r.pull !== null &&
        r.pull.waitingOn.kind === "reviewers" &&
        r.pull.waitingOn.accounts.includes(ctx.principal.id),
    );
    const goals = threads.threads.filter(
      (t) => t.reason === "goal_closed" && t.repo !== null,
    );
    const repos = await reposByIds(ctx.directory, [
      ...decisions.map((d) => d.repoId),
      ...waiting.map((r) => r.repoId),
      ...goals.flatMap((t) => (t.repo === null ? [] : [t.repo.repoId])),
    ]);
    const named = await namedByIds(ctx.directory, [
      ...new Set(waiting.map((r) => r.authorId)),
    ]);
    const full = (id: number): string | undefined => {
      const r = repos.get(id);
      return r === undefined ? undefined : r.owner + "/" + r.name;
    };
    const segs = (path: string): string =>
      path.split("/").map(encodeURIComponent).join("/");
    const items: ForYouItem[] = [];
    for (const d of decisions) {
      const repo = full(d.repoId);
      if (repo === undefined) continue;
      const card = d.card;
      const asker = card["askedBy"];
      const updated = card["updatedAt"];
      items.push({
        kind: "decision",
        title: typeof card["title"] === "string" ? card["title"] : d.path,
        repo,
        path: d.path,
        page: ctx.links + "/" + repo + "/decisions/" + segs(d.path),
        at: iso(typeof updated === "number" ? updated : d.askedAt) ?? "",
        options: isStrings(card["options"]) ? card["options"] : [],
        recommend:
          typeof card["recommend"] === "string" ? card["recommend"] : null,
        asked_by:
          isRecord(asker) && typeof asker["name"] === "string"
            ? asker["name"]
            : null,
      });
    }
    for (const r of waiting) {
      const repo = full(r.repoId);
      if (repo === undefined) continue;
      items.push({
        kind: "review",
        title: r.title,
        repo,
        number: r.number,
        author: loginOf(named, r.authorId) ?? "",
        page: ctx.links + "/" + repo + "/pull/" + String(r.number),
        at: iso(r.updatedAt) ?? "",
      });
    }
    for (const t of goals) {
      const repo = t.repo === null ? undefined : full(t.repo.repoId);
      if (repo === undefined) continue;
      items.push({
        kind: "goal_done",
        title: t.subject.title,
        repo,
        page: t.subject.url !== "" ? t.subject.url : ctx.links + "/" + repo,
        at: iso(t.updatedAt) ?? "",
      });
    }
    items.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
    const shown = items.slice((p - 1) * FOR_YOU_PAGE, p * FOR_YOU_PAGE);
    // The page's decision rows share one binding, each row its own `<id>_<n>`, as long as they fit.
    const rows: DecideBinding[] = [];
    const rowOf = new Map<ForYouItem, number>();
    for (const i of shown) {
      if (i.kind !== "decision" || i.path === undefined) continue;
      const row = {
        repo: i.repo,
        path: i.path,
        oid: null,
        options: i.options ?? [],
      };
      if (JSON.stringify({ rows: [...rows, row] }).length > ROWS_PAYLOAD) break;
      rowOf.set(i, rows.length);
      rows.push(row);
    }
    const id = rows.length === 0 ? "" : await bind(ctx, { rows });
    if (id !== "") for (const [i, n] of rowOf) i.binding = id + "_" + String(n);
    const more = items.length > p * FOR_YOU_PAGE;
    const lines = shown.map(
      (i) =>
        (i.kind === "decision"
          ? "Decide"
          : i.kind === "review"
            ? "Review"
            : "Confirm done") +
        ": " +
        i.title +
        " (" +
        i.repo +
        ") " +
        i.page,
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
          ? "Nothing needs you right now."
          : "Nothing you may see here needs you. Your token or grant leaves out: " +
            threads.withheld.join(", ") +
            "."
        : lines.join("\n") +
            (more
              ? "\n" +
                String(items.length - p * FOR_YOU_PAGE) +
                " more: page " +
                String(p + 1)
              : ""),
    );
  },
};

export { showDecision, showForYou, showProject, viewDecide, viewMarkSeen };
