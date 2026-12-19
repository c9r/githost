// The merge tools (program design/mcp.md, "Pulls"): merge_pull_request and cancel_merge, onto the
// repository object's merge routes (repo/merge-client.ts) with S(mcp, collab) on the caller's seal.
// `now` is MergePath's PUT /pulls/:n/merge; `auto` arms auto-merge, which merges as its enabler when
// the gate passes (entering the base's merge queue instead, when the base has one); `queue` puts it
// in the base's merge queue now (repo/merge-queue-client.ts). cancel_merge undoes either.
import { namedByIds } from "@githost/directory/read";
import { blockerHint, blockerPeople } from "@githost/github-shapes/pulls";
import { HttpError } from "@githost/lib/http-error";
import type * as Merge from "@githost/repo/merge";
import { bypassWords } from "@githost/repo/merge-bypass";
import * as MergeClient from "@githost/repo/merge-client";
import type * as MergeQueue from "@githost/repo/merge-queue";
import * as MergeQueueClient from "@githost/repo/merge-queue-client";
import type * as Pulls from "@githost/repo/pulls";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  pageOf,
  positive,
  repoName,
  resolve,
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

const MERGE_WHEN = ["now", "auto", "queue"] as const;
const CANCEL_FROM = ["auto", "queue"] as const;
const METHODS = ["merge", "squash", "rebase"] as const;

/** A commit id: 40 hex digits (SHA-1) or 64 (SHA-256). */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A queue entry as a tool reports it: where it stands, at which head. */
function entryView(e: MergeQueue.EntryVal): Record<string, unknown> {
  return {
    base: e.base,
    position: e.position,
    state: e.state,
    head: e.head,
    enqueued_at: new Date(e.enqueuedAt).toISOString(),
  };
}

/** A blocker as a tool reports it: the rule, what it says, and what would meet it. */
function blockerView(
  b: Merge.Blocker,
  loginOf: (id: number) => string | undefined,
): Record<string, string> {
  return { rule: b.rule, reason: b.reason, hint: blockerHint(b, loginOf) };
}

const mergePullRequest: Tool = {
  name: "merge_pull_request",
  title: "Merge a pull request",
  description:
    "Lands a pull request as you. `when`: `now` merges it at once (refused, with every blocker and its hint, if the branch's rules aren't met yet); `auto` enables auto-merge, so it merges as you when its reviews and checks pass (through the base's merge queue, when it has one); `queue` puts it in the base branch's merge queue, which tests it on top of what's ahead and merges it with the branch's own method. `merge_method` (merge, squash or rebase; default merge) and the commit's title and message apply to now and auto. Give `sha`, the head you reviewed, and it merges only if the head is still that commit. You need merge rights on the base branch, and your path grants must cover what it changes.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      when: { type: "string", enum: [...MERGE_WHEN] },
      merge_method: { type: "string", enum: [...METHODS] },
      commit_title: { type: "string" },
      commit_message: { type: "string" },
      sha: {
        type: "string",
        description: "The head commit you expect (now and queue).",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "Merge a pull request", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the merge (or arming auto-merge, or entering the queue); a refused merge
  // adds the merge box, for its blockers, and the names of the people they're about.
  bound: 4,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const when =
      a.when === undefined ? "now" : MERGE_WHEN.find((w) => w === a.when);
    if (when === undefined)
      return badArguments("when must be now, auto or queue");
    const method: Pulls.MergeMethod | undefined =
      a.merge_method === undefined
        ? "merge"
        : METHODS.find((m) => m === a.merge_method);
    if (method === undefined)
      return badArguments("merge_method must be merge, squash or rebase");
    const sha = str(a, "sha");
    if (sha !== undefined && !OID.test(sha))
      return badArguments("sha must be a full commit id");
    if (when === "auto" && sha !== undefined)
      return badArguments(
        "auto-merge merges whatever head passes: leave out sha",
      );
    const commitTitle = str(a, "commit_title");
    const commitMessage = str(a, "commit_message");
    if (
      when === "queue" &&
      (a.merge_method !== undefined ||
        commitTitle !== undefined ||
        commitMessage !== undefined)
    )
      return badArguments(
        "the merge queue merges with the branch's own method: leave out merge_method, commit_title and commit_message",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const page = pageOf(ctx, names, number, true);
    if (when === "queue") {
      const entry = await ctx.call("repo", (token) =>
        MergeQueueClient.enqueue(collab(ctx, token), repoId, number, {
          expectedHead: sha,
        }),
      );
      return toolResult(
        false,
        { queued: entryView(entry), url: page },
        "in the merge queue for " +
          entry.base +
          ", position " +
          String(entry.position),
      );
    }
    if (when === "auto") {
      const armed = await ctx.call("repo", (token) =>
        MergeClient.enableAutoMerge(collab(ctx, token), repoId, number, {
          method,
          commitTitle,
          commitMessage,
        }),
      );
      return toolResult(
        false,
        {
          auto_merge: {
            method: armed.method,
            commit_title: armed.commitTitle,
            commit_message: armed.commitMessage,
          },
          url: page,
        },
        "auto-merge enabled: it merges when its reviews and checks pass",
      );
    }
    try {
      const done = await ctx.call("repo", (token) =>
        MergeClient.mergePull(collab(ctx, token), repoId, number, {
          method,
          commitTitle,
          commitMessage,
          sha,
        }),
      );
      return toolResult(
        false,
        {
          merged: true,
          sha: done.oid,
          method: done.method,
          url: page,
          bypass: done.bypass,
        },
        "merged as " +
          done.oid +
          (done.bypass === null ? "" : ", " + bypassWords(done.bypass)),
      );
    } catch (error) {
      // The gate refused: the merge box says each blocker and what would meet it. A conflict or
      // anything else is the refusal itself.
      if (
        !(error instanceof HttpError) ||
        error.status !== 405 ||
        error.type !== "not-mergeable"
      )
        throw error;
      return await refusedWithBlockers(ctx, repoId, number, error, page);
    }
  },
};

/** A merge the gate refused, with the merge box's blockers as the caller sees them now. */
async function refusedWithBlockers(
  ctx: ToolContext,
  repoId: number,
  number: number,
  error: HttpError,
  page: string,
): Promise<ToolResult> {
  const box = await ctx.call("repo", (token) =>
    MergeClient.readMergeBox(collab(ctx, token), repoId, number),
  );
  const named = await namedByIds(
    ctx.directory,
    blockerPeople(box.gate.blockers),
  );
  const blockers = box.gate.blockers.map((b) =>
    blockerView(
      b,
      (id) => named.accounts.get(id)?.login ?? named.agents.get(id)?.login,
    ),
  );
  // The gate may have cleared between the refusal and the read: then the refusal says it.
  const why =
    blockers.length === 0
      ? error.message
      : blockers.map((b) => b.reason).join("; ");
  return toolResult(
    true,
    {
      error: error.message,
      status: error.status,
      mergeable_state: box.gate.mergeableState,
      merge_blockers: blockers,
      url: page,
    },
    "merge_pull_request: not mergeable yet: " + why,
  );
}

const cancelMerge: Tool = {
  name: "cancel_merge",
  title: "Stop a pull request merging",
  description:
    "Undoes merge_pull_request's waiting: `from: auto` (the default) turns auto-merge off; `from: queue` takes it out of the merge queue (the entries behind it are retested without it). Whoever turned it on or queued it, the author, or anyone who may merge into the base branch. Undoing what isn't on succeeds.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      from: {
        type: "string",
        enum: [...CANCEL_FROM],
        description:
          "What to take it out of: auto-merge (the default) or the merge queue.",
      },
    },
    ["repo", "number"],
  ),
  annotations: {
    title: "Stop a pull request merging",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the disarm or the dequeue.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const from =
      a.from === undefined ? "auto" : CANCEL_FROM.find((f) => f === a.from);
    if (from === undefined) return badArguments("from must be auto or queue");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    await ctx.call("repo", (token) =>
      from === "queue"
        ? MergeQueueClient.dequeue(collab(ctx, token), repoId, number)
        : MergeClient.disableAutoMerge(collab(ctx, token), repoId, number),
    );
    return toolResult(
      false,
      { url: pageOf(ctx, names, number, true) },
      from === "queue" ? "out of the merge queue" : "auto-merge off",
    );
  },
};

export { cancelMerge, mergePullRequest };
