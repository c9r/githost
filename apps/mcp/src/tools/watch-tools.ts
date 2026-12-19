// The watch tools (program design/mcp.md; the gateway's watch and unwatch, descriptions and input
// schemas as they were): a watch lives in its repository's Repo object, which judges the globs and
// keeps a replaced or removed watch as a version; the caller's Inbox keeps the copy `watches`
// lists. Each is one directory batch, then one call to the Repo (2).
import { thingOf, thingShape } from "@githost/github-shapes/notifications";
import type * as Watches from "@githost/repo/watches";
import * as IssuesClient from "@githost/repo/issues-client";
import * as WatchesClient from "@githost/repo/watches-client";
import {
  COLLAB_PURPOSE,
  EDIT,
  S,
  collab,
  isResult,
  repoName,
  resolve,
  strings,
} from "./collab-kit.ts";
import {
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

/** A watch's globs at most (the Repo's WATCH_GLOBS). */
const MAX_GLOBS = 10;

const WATCH_ID = {
  type: "string",
  description:
    'The watch\'s name, yours to choose: 1 to 64 letters, digits, ".", "_" or "-" (e.g. "agents-md"). Setting it again replaces it.',
};

/** A watch as the tools answer it: its name, and its globs and branch, or the thing it waits on. */
function shaped(w: Watches.Val) {
  if (w.once !== undefined)
    return {
      id: w.watchId,
      ...thingShape(w.once.thing),
      why: w.once.why,
      expires_at: new Date(w.once.expiresAt).toISOString(),
    };
  return {
    id: w.watchId,
    paths: w.paths,
    ref: w.ref,
    branch:
      w.ref !== null && w.ref.startsWith("refs/heads/")
        ? w.ref.slice("refs/heads/".length)
        : null,
  };
}

/** The issue or pull request `watch` or `unwatch` names: its number; undefined when it names neither. */
function subscribable(
  a: Readonly<Record<string, unknown>>,
): number | string | undefined {
  const issue = a["issue"];
  const pull = a["pull_request"];
  const given = issue ?? pull;
  if (given === undefined || given === null) return undefined;
  if (
    issue !== undefined &&
    issue !== null &&
    pull !== undefined &&
    pull !== null
  )
    return "name one issue or pull_request, not both";
  const also = ["commit", "run", "paths", "ref"].find(
    (f) => a[f] !== undefined && a[f] !== null,
  );
  if (also !== undefined)
    return also + " doesn't go with an issue or pull_request: make two watches";
  return typeof given === "number" && Number.isSafeInteger(given) && given > 0
    ? given
    : "issue and pull_request are numbers";
}

/** Subscribe to, or unsubscribe from, an issue or pull request: one directory batch, one Repo call. */
async function subscribe(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  number: number,
  on: boolean,
): Promise<ToolResult> {
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  const repoId = names.repo.id;
  const kept = await ctx.call("repo", (token) =>
    IssuesClient.subscribeIssue(collab(ctx, token), repoId, number, on),
  );
  const where = r.owner + "/" + r.name + "#" + String(number);
  return toolResult(
    false,
    { repo: r.owner + "/" + r.name, number, subscribed: kept.subscribed },
    on
      ? "subscribed to " +
          where +
          ": you hear its comments and changes while it's open, until you unwatch it (to be told only once, when it's done, give id and why instead)"
      : "unsubscribed from " +
          where +
          ": you hear of it again only when someone mentions you, assigns you or asks your review",
  );
}

/** `watch` on one thing: kept until it's done, or answered now when it is already. */
async function watchOnce(
  ctx: ToolContext,
  repoId: number,
  id: string,
  ask: { readonly thing: Watches.Thing; readonly why: string },
): Promise<ToolResult> {
  const put = await ctx.call("repo", (token) =>
    WatchesClient.putOnce(collab(ctx, token), repoId, id, ask),
  );
  if ("done" in put)
    return toolResult(
      false,
      { id, ...thingShape(ask.thing), done: put.done.what },
      "already done: " + put.done.what + ". No watch was kept.",
    );
  return toolResult(
    false,
    { ...shaped(put.watch), waits_for: put.waitsFor },
    "waiting for " +
      put.waitsFor +
      "; you'll be told once, as \"" +
      put.watch.watchId +
      '"',
  );
}

const watch: Tool = {
  name: "watch",
  title: "Watch paths, or wait for one thing",
  description:
    "Be told, without polling. Name an `issue` or `pull_request` alone to subscribe to it: you hear its comments, its cross-references and its changes while it's open, delivered into your session, until you unwatch it. You're subscribed already to what you opened, were assigned or mentioned on, commented on, or named in a status; `watches` with `repo` lists them. Give `id` and `why` with it instead to be told once, when it closes (an issue) or merges or closes (a pull request), and not of every comment. Name a `commit` or `run` (with `id` and `why`) and you're told once when it's done, with your own `why`, and the watch is gone: `commit` (every githost build of it has finished, or none runs), `run` (that build finished). After a push, watch the commit: you don't need a run's number. The answer says what it's waiting for, or `done` if it already is. If you're asleep it wakes you, except that with no budget covering you only your own tree's acts do, and those of people who can write there; anyone else's waits for your next turn. After 30 days you're told it hasn't happened. Or name `paths` and hear when someone else changes them: when another principal's push or commit changes a matching path on the ref, you get one notification (reason \"watch\", one thread per watch), and nothing more from this watch until you read that thread (read_notification); later changes widen the thread instead. Your own commits never ring. Globs are rooted at the repository's top: `*` stays within a directory, `**` spans any (\"**/AGENTS.md\" is every AGENTS.md), and a trailing \"/\" means everything under it.",
  inputSchema: object(
    {
      repo: S.repo,
      id: WATCH_ID,
      commit: {
        type: "string",
        description:
          "Wait for this commit's builds: its full 40-character sha.",
      },
      run: {
        type: "integer",
        minimum: 1,
        description: "Wait for this build (a workflow run) to finish.",
      },
      issue: {
        type: "integer",
        minimum: 1,
        description:
          "This issue, by its number. Alone: subscribe to it (a numbered issue only: an issue kept as a file has no subscriptions yet). With `id` and `why`: be told once when it closes.",
      },
      pull_request: {
        type: "integer",
        minimum: 1,
        description:
          "This pull request, by its number. Alone: subscribe to it. With `id` and `why`: be told once when it merges or closes.",
      },
      why: {
        type: "string",
        maxLength: 500,
        description:
          "Why you're waiting and what you mean to do then, which makes it a wait for one thing: required with a commit or run, and with an issue or pull_request it waits for that to close instead of subscribing. You're told it with the answer, when you may have forgotten.",
      },
      paths: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_GLOBS,
        description: 'Path globs, e.g. ["AGENTS.md", "projects/web/"].',
      },
      ref: {
        type: "string",
        description:
          "With paths: a branch (or a full ref). Default: the default branch.",
      },
    },
    ["repo"],
  ),
  annotations: {
    title: "Watch paths, or wait for one thing",
    ...EDIT,
    destructiveHint: false,
  },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = subscribable(a);
    if (typeof number === "string") return badArguments(number);
    // An issue or pull request alone is followed; with a `why`, it's waited for once, as a commit is.
    if (number !== undefined && str(a, "why") === undefined)
      return subscribe(ctx, r, number, true);
    const id = str(a, "id");
    if (id === undefined)
      return badArguments(
        number === undefined
          ? "id is required: the watch's name"
          : "id is required with why: the name of the wait (or leave out why to subscribe)",
      );
    const named = thingOf(a);
    if (named !== undefined) {
      if ("wrong" in named) return badArguments(named.wrong);
      const why = str(a, "why");
      if (why === undefined)
        return badArguments(
          "why is required: why you're waiting, which you're told with the answer",
        );
      const names = await resolve(ctx, r.owner, r.name, []);
      if (isResult(names)) return names;
      return watchOnce(ctx, names.repo.id, id, { thing: named.thing, why });
    }
    const paths = strings(a, "paths", MAX_GLOBS);
    if (typeof paths === "string") return badArguments(paths);
    if (paths === undefined || paths.length === 0)
      return badArguments(
        "paths is required: at least one path glob (or name one commit, run, issue or pull_request to wait for)",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const put = await ctx.call("repo", (token) =>
      WatchesClient.putWatch(collab(ctx, token), repoId, id, {
        ref: str(a, "ref") ?? null,
        paths,
      }),
    );
    const w = put.watch;
    return toolResult(
      false,
      { ...shaped(w), created: put.created },
      "watching " +
        w.paths.join(", ") +
        " on " +
        (w.ref === null
          ? "the default branch"
          : w.ref.replace(/^refs\/heads\//, "")) +
        ' as "' +
        w.watchId +
        '"',
    );
  },
};

const unwatch: Tool = {
  name: "unwatch",
  title: "Stop watching",
  description:
    "Remove one of your watches by its `id` (a wait for an issue or pull request too), or, with an `issue` or `pull_request` and no `id`, unsubscribe from it: you hear of it again only when someone mentions you, assigns you or asks your review, or you watch it again. Its notification thread, if it rang, stays in your notifications.",
  inputSchema: object(
    {
      repo: S.repo,
      id: WATCH_ID,
      issue: {
        type: "integer",
        minimum: 1,
        description: "Unsubscribe from this issue, by its number.",
      },
      pull_request: {
        type: "integer",
        minimum: 1,
        description: "Unsubscribe from this pull request, by its number.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "Stop watching", ...EDIT },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = subscribable(a);
    if (typeof number === "string") return badArguments(number);
    const id = str(a, "id");
    if (number !== undefined && id === undefined)
      return subscribe(ctx, r, number, false);
    if (id === undefined)
      return badArguments(
        "id is required: the watch's name (or an issue or pull_request to unsubscribe from)",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    await ctx.call("repo", (token) =>
      WatchesClient.deleteWatch(collab(ctx, token), repoId, id),
    );
    return toolResult(false, { removed: id }, "removed");
  },
};

export { watch, unwatch };
