// The pull request forms' writes (collab-forms.ts PullWrites) on repo's typed clients: reviews and
// line comments on the pulls client, the merge on the merge client, the queue on the merge-queue
// client, and decisions on the decisions client. Each write is one call with the viewer's seal
// (onRepo); naming someone (a decision handed on) adds one directory read for their id.
import { HttpError } from "@githost/lib/http-error";
import * as DecisionsClient from "@githost/repo/decisions-client";
import * as MergeClient from "@githost/repo/merge-client";
import * as MergeQueueClient from "@githost/repo/merge-queue-client";
import * as PullsClient from "@githost/repo/pulls-client";
import type * as Pulls from "@githost/repo/pulls";
import type { LineComment, PullWrites } from "../collab-forms";
import { gap } from "../gaps";
import type { Services } from "../services/request";
import { accountIds, onRepo } from "./collab";

/** A merge refused for its conflicts, with their paths when the merge box names them. */
export class MergeConflict extends HttpError {
  readonly conflicts: readonly string[];
  constructor(message: string, conflicts: readonly string[]) {
    super({ status: 405, type: "conflict", message });
    this.conflicts = conflicts;
  }
}

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "contract", message });

/** A positive integer from a form's id, or a 422. */
function idOf(raw: string, what: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw refused(`Unknown ${what}.`);
  return n;
}

const sha40 = (x: string | undefined): string | undefined =>
  x !== undefined && /^[0-9a-f]{40}$/.test(x) ? x : undefined;

// The head the form saw isn't sent with a line comment: repo's ReviewCommentCreate has no commit
// yet, so it lands at the current head (line-comment-head); the gateway placed it at the form's.
const lineOf = (c: LineComment): Pulls.ReviewCommentCreate => ({
  body: c.body,
  path: c.path,
  line: c.line,
  side: c.side,
  ...gap("line-comment-head", {}),
});

/** Pull request `number`'s writes in repository `repoId`, as the viewer. */
export function repoPullWrites(
  s: Services,
  repoId: number,
  number: number,
): PullWrites {
  /** Whom a form names, as an account id: a 422 for no one by that name. */
  const idFor = async (login: string): Promise<number> => {
    const id = (await accountIds(s, [login])).get(login.toLowerCase());
    if (id === undefined) throw refused(`No one goes by ${login}`);
    return id;
  };
  const act = async (
    id: number,
    input: Parameters<typeof DecisionsClient.actOnDecision>[3],
  ): Promise<void> => {
    await onRepo(s, "repo decision act", (a) =>
      DecisionsClient.actOnDecision(a, repoId, id, input),
    );
  };
  const notYet = (what: string): never => {
    throw refused(`${what} can't be done here yet.`);
  };
  return {
    askDecision: async (to, note) => {
      const askedOf = await idFor(to);
      await onRepo(s, "repo decision ask", (a) =>
        DecisionsClient.askDecision(a, repoId, {
          kind: "merge",
          subject: number,
          askedOf,
          question: note ?? null,
        }),
      );
    },
    delegateDecision: async (id, to, note) => {
      await act(id, {
        action: "delegate",
        to: await idFor(to),
        note: note ?? null,
      });
    },
    answerDecision: async (id, verdict, note) => {
      await act(id, { action: verdict, note: note ?? null });
    },
    submitReview: async (r) => {
      const commitOid = sha40(r.head);
      const out = await onRepo(s, "repo review", (a) =>
        PullsClient.submitReview(a, repoId, number, {
          event: r.event,
          ...(r.body !== undefined ? { body: r.body } : {}),
          ...(commitOid !== undefined ? { commitOid } : {}),
        }),
      );
      return { id: out.reviewId };
    },
    // Repo keeps one pending review per reviewer: the form's id names it, and needn't be sent.
    submitPending: async (_draft, r) => {
      const out = await onRepo(s, "repo review submit", (a) =>
        PullsClient.submitPending(a, repoId, number, {
          event: r.event,
          ...(r.body !== undefined ? { body: r.body } : {}),
        }),
      );
      return { id: out.reviewId };
    },
    addPending: async (draft, c) => {
      if (draft > 0) {
        await onRepo(s, "repo review comment", (a) =>
          PullsClient.addPendingComment(a, repoId, number, lineOf(c)),
        );
        return;
      }
      // None yet: a review with no verdict is a pending one, started with this comment.
      const commitOid = sha40(c.head);
      await onRepo(s, "repo review start", (a) =>
        PullsClient.submitReview(a, repoId, number, {
          comments: [lineOf(c)],
          ...(commitOid !== undefined ? { commitOid } : {}),
        }),
      );
    },
    discardPending: async () => {
      await onRepo(s, "repo review discard", (a) =>
        PullsClient.discardPending(a, repoId, number),
      );
    },
    // A pending review's comments carry no ids yet, so one can't be changed alone.
    editPending: () =>
      gap<boolean>("pending-comments", true)
        ? notYet("Changing one comment of a pending review")
        : Promise.resolve(),
    deletePending: () =>
      gap<boolean>("pending-comments", true)
        ? notYet("Deleting one comment of a pending review")
        : Promise.resolve(),
    lineComment: async (c) => {
      const out = await onRepo(s, "repo line comment", (a) =>
        PullsClient.commentOnLine(a, repoId, number, lineOf(c)),
      );
      return { id: out.commentId };
    },
    // A reply takes its parent's path and line.
    reply: async (comment, body) => {
      const inReplyTo = idOf(comment, "comment");
      const out = await onRepo(s, "repo line reply", (a) =>
        PullsClient.commentOnLine(a, repoId, number, {
          path: "",
          line: 1,
          body,
          inReplyTo,
        }),
      );
      return { id: out.commentId };
    },
    editLine: async (comment, body) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo line comment edit", (a) =>
        PullsClient.editLineComment(a, repoId, id, body),
      );
    },
    deleteLine: async (comment) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo line comment delete", (a) =>
        PullsClient.deleteLineComment(a, repoId, id),
      );
    },
    editReview: async (review, body) => {
      const id = idOf(review, "review");
      await onRepo(s, "repo review edit", (a) =>
        PullsClient.editReview(a, repoId, number, id, body),
      );
    },
    applySuggestion: () =>
      gap<boolean>("pull-suggestions", true)
        ? notYet("Applying a suggestion")
        : Promise.resolve({ sha: "" }),
    merge: async (m) => {
      const sha = sha40(m.sha);
      try {
        const out = await onRepo(s, "repo merge", (a) =>
          MergeClient.mergePull(a, repoId, number, {
            method: m.method,
            ...(m.title !== undefined ? { commitTitle: m.title } : {}),
            ...(m.message !== undefined ? { commitMessage: m.message } : {}),
            ...(sha !== undefined ? { sha } : {}),
          }),
        );
        return { sha: out.oid };
      } catch (e) {
        // A conflict's paths ride on the refusal's body, which the client doesn't keep: the merge
        // box names them (one more call, only then). A box repo refuses to read (gone since, say)
        // leaves the conflict unnamed; anything else is thrown as it came.
        if (!(e instanceof HttpError) || e.type !== "conflict") throw e;
        const box = await onRepo(s, "repo merge box", (a) =>
          MergeClient.readMergeBox(a, repoId, number),
        ).catch((x: unknown) => {
          if (x instanceof HttpError && x.status >= 400 && x.status < 500)
            return null;
          throw x;
        });
        const methods = box?.gate.methods ?? null;
        const paths = methods === null ? [] : methods[m.method].conflicts;
        throw new MergeConflict(e.message, paths);
      }
    },
    baseRef: async () => {
      const p = await onRepo(s, "repo pull", (a) =>
        PullsClient.get(a, repoId, number),
      );
      return p.base.ref.replace(/^refs\/heads\//, "");
    },
    enqueue: async (head) => {
      const expectedHead = sha40(head);
      try {
        const entry = await onRepo(s, "repo enqueue", (a) =>
          MergeQueueClient.enqueue(a, repoId, number, {
            ...(expectedHead !== undefined ? { expectedHead } : {}),
          }),
        );
        return { base: entry.base, position: entry.position };
      } catch (e) {
        // Not ready (or no queue): auto-merge puts it in line once it is.
        if (e instanceof HttpError && e.status === 422) return null;
        throw e;
      }
    },
    // The repository's first allowed method (its merge box): a squash-only repository squashes.
    mergeWhenReady: async () => {
      const box = await onRepo(s, "repo merge box", (a) =>
        MergeClient.readMergeBox(a, repoId, number),
      );
      const method = box.allowed[0] ?? "merge";
      await onRepo(s, "repo auto-merge", (a) =>
        MergeClient.enableAutoMerge(a, repoId, number, { method }),
      );
      const p = await onRepo(s, "repo pull", (a) =>
        PullsClient.get(a, repoId, number),
      );
      return { base: p.base.ref.replace(/^refs\/heads\//, "") };
    },
    setDraft: async (draft) => {
      await onRepo(s, "repo pull draft", (a) =>
        PullsClient.edit(a, repoId, number, { draft }),
      );
    },
    dequeue: async (queued) => {
      if (queued)
        await onRepo(s, "repo dequeue", (a) =>
          MergeQueueClient.dequeue(a, repoId, number),
        );
      else
        await onRepo(s, "repo auto-merge off", (a) =>
          MergeClient.disableAutoMerge(a, repoId, number),
        );
    },
  };
}
