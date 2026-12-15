// The watch tools (program design/mcp.md; the gateway's watch and unwatch, descriptions and input
// schemas as they were): a watch lives in its repository's Repo object, which judges the globs and
// keeps a replaced or removed watch as a version; the caller's Inbox keeps the copy `watches`
// lists. Each is one directory batch, then one call to the Repo (2).
import type * as Watches from "@githost/repo/watches";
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
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

/** A watch's globs at most (the Repo's WATCH_GLOBS). */
const MAX_GLOBS = 10;

const WATCH_ID = {
  type: "string",
  description:
    'The watch\'s name, yours to choose: 1 to 64 letters, digits, ".", "_" or "-" (e.g. "agents-md"). Setting it again replaces it.',
};

/** A watch as the tools answer it: its name, globs, and the branch it follows. */
function shaped(w: Watches.Val) {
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

const watch: Tool = {
  name: "watch",
  title: "Watch paths",
  description:
    'Hear when someone else changes these paths, without polling. When another principal\'s push or commit changes a matching path on the ref, you get one notification (reason "watch", one thread per watch), and nothing more from this watch until you read that thread (read_notification); later changes widen the thread instead. Your own commits never ring. Globs are rooted at the repository\'s top: `*` stays within a directory, `**` spans any ("**/AGENTS.md" is every AGENTS.md), and a trailing "/" means everything under it.',
  inputSchema: object(
    {
      repo: S.repo,
      id: WATCH_ID,
      paths: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_GLOBS,
        description: 'Path globs, e.g. ["AGENTS.md", "projects/web/"].',
      },
      ref: {
        type: "string",
        description: "A branch (or a full ref). Default: the default branch.",
      },
    },
    ["repo", "id", "paths"],
  ),
  annotations: { title: "Watch paths", ...EDIT, destructiveHint: false },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const id = str(a, "id");
    if (id === undefined)
      return badArguments("id is required: the watch's name");
    const paths = strings(a, "paths", MAX_GLOBS);
    if (typeof paths === "string") return badArguments(paths);
    if (paths === undefined || paths.length === 0)
      return badArguments("paths is required: at least one path glob");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const put = await ctx.call("repo", (token) =>
      WatchesClient.putWatch(collab(ctx, token), repoId, id, {
        ref: str(a, "ref") ?? null,
        paths,
      }),
    );
    const w = shaped(put.watch);
    return toolResult(
      false,
      { ...w, created: put.created },
      "watching " +
        w.paths.join(", ") +
        " on " +
        (w.branch ?? w.ref ?? "the default branch") +
        ' as "' +
        w.id +
        '"',
    );
  },
};

const unwatch: Tool = {
  name: "unwatch",
  title: "Stop watching",
  description:
    "Remove one of your watches. Its notification thread, if it rang, stays in your notifications.",
  inputSchema: object({ repo: S.repo, id: WATCH_ID }, ["repo", "id"]),
  annotations: { title: "Stop watching", ...EDIT },
  purpose: COLLAB_PURPOSE,
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const id = str(a, "id");
    if (id === undefined)
      return badArguments("id is required: the watch's name");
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
