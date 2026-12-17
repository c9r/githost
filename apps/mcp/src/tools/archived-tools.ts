// archived_refs and remove_archived (docs/api/archived-refs.md): the tips a force push or a deletion
// replaced, kept for the restore window, listed and removed for good. Through the Repo's
// `GET /refs/kept` and `DELETE /refs/kept/:seq` on S(mcp, collab) for the caller's seal, as api's
// REST routes call them: the Repo decides who may read them (who can write there) and remove one
// (members:admin). An administrator removes what a force push or a deletion left, the commits only
// it reached going with it, so the storage comes back.
import { keptName } from "@githost/repo/refs";
import * as RefsClient from "@githost/repo/refs-client";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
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

const BRANCH_OR_TAG = /^refs\/(heads|tags)\/./;
/** A kept tip's name: `refs/archive/<ref without refs/>/<yyyymmddThhmmss>Z-<seq>`. */
const KEPT_NAME = /^refs\/archive\/.+\/\d{8}T\d{6}Z-(\d+)$/;
const MAX_PAGE = 100;

const archivedRefs: Tool = {
  name: "archived_refs",
  title: "Archived refs",
  description:
    "The tips a force push or a branch's deletion replaced, which githost keeps for a while so they can be put back, newest first: each with its `name` (refs/archive/…), the ref, the commit and when it expires. Give `ref` for every one kept for that ref. For who can write to the repository. Remove one for good with remove_archived.",
  inputSchema: object(
    {
      repo: S.repo,
      ref: {
        type: "string",
        description:
          "Only this ref's, every one kept: refs/heads/<branch> or refs/tags/<tag>.",
      },
      before: {
        type: "integer",
        minimum: 1,
        description: "The next page: the `next` of the one before.",
      },
      limit: { type: "integer", minimum: 1, maximum: MAX_PAGE },
    },
    ["repo"],
  ),
  annotations: { title: "Archived refs", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory read, the Repo's list.
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const ref = str(a, "ref");
    if (ref !== undefined && !BRANCH_OR_TAG.test(ref))
      return badArguments(
        "ref is a branch or tag: refs/heads/<branch> or refs/tags/<tag>",
      );
    const before = int(a, "before", 1, Number.MAX_SAFE_INTEGER);
    if (typeof before === "string") return badArguments(before);
    const limit = int(a, "limit", 1, MAX_PAGE);
    if (typeof limit === "string") return badArguments(limit);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const page = await ctx.call("repo", (token) =>
      RefsClient.listKept(collab(ctx, token), repoId, {
        ref,
        before,
        limit: limit ?? 30,
      }),
    );
    // The Repo's cursor is the last seq, as text; `before` takes it back as the integer.
    const next = page.next === null ? null : Number(page.next);
    const items = page.items.map((k) => ({
      name: keptName(k),
      ref: k.ref,
      sha: k.oid,
      replaced_at: new Date(k.at).toISOString(),
      expires_at: new Date(k.expiresAt).toISOString(),
      reason: k.reason,
    }));
    return toolResult(
      false,
      { archived: items, next },
      items.length === 0
        ? "None kept."
        : String(items.length) +
            " kept" +
            (next === null ? "." : "; more with before: " + String(next) + "."),
    );
  },
};

const removeArchived: Tool = {
  name: "remove_archived",
  title: "Remove an archived ref",
  description:
    "Remove one kept tip for good (`archive`: its `name` from archived_refs, refs/archive/…): it can't be put back, and the commits only it reached go when githost next reclaims storage. By an administrator of the repository.",
  inputSchema: object(
    {
      repo: S.repo,
      archive: {
        type: "string",
        description: "The kept tip, as archived_refs names it: refs/archive/….",
      },
    },
    ["repo", "archive"],
  ),
  annotations: {
    title: "Remove an archived ref",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  // The directory read, the Repo's removal.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const name = str(a, "archive");
    const seq = Number(name === undefined ? "" : KEPT_NAME.exec(name)?.[1]);
    if (name === undefined || !Number.isSafeInteger(seq) || seq < 1)
      return badArguments(
        "archive is a kept tip's, as archived_refs gives it: refs/archive/<ref>/<time>Z-<n>",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const removed = await ctx.call("repo", (token) =>
      RefsClient.removeKept(collab(ctx, token), repoId, { seq, name }),
    );
    return toolResult(
      false,
      { archive: name, ...removed },
      "Removed " +
        name +
        " for good; the commits only it reached go when githost next reclaims storage.",
    );
  },
};

export { archivedRefs, removeArchived };
