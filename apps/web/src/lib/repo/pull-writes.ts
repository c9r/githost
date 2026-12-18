// The pull request forms' writes (collab-forms.ts PullWrites) on repo's typed clients: reviews and
// line comments on the pulls client, the merge on the merge client, the queue on the merge-queue
// client, and decisions on the decisions client. Each write is one call with the viewer's seal
// (onRepo); naming someone (a decision handed on, a review's @mentions) adds one directory read for
// their ids, and submitting a pending review one more for its drafts, which tell no one until then.
import { leftOutNotice } from "@githost/rest/bodies";
import { mentionsOf, noOne } from "./collab-writes";
import { HttpError } from "@githost/lib/http-error";
import * as DecisionsClient from "@githost/repo/decisions-client";
import * as MergeClient from "@githost/repo/merge-client";
import * as MergeQueueClient from "@githost/repo/merge-queue-client";
import * as PullsClient from "@githost/repo/pulls-client";
import type { LineComment, PullWrites } from "../collab-forms";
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

// A line comment carries the head the form drew its diff at, so it lands on the line that was read:
// repo refuses it (409) once the head has moved, and the form says so in the reader's words.
const lineOf = (c: LineComment): PullsClient.WireLineComment => {
  const commitOid = sha40(c.head);
  return {
    body: c.body,
    path: c.path,
    line: c.line,
    side: c.side,
    ...(commitOid !== undefined ? { commitOid } : {}),
  };
};

/**
 * An update of the head branch that repo refused, said for the reader: what stood in the way, that
 * nothing changed, and what to do. Any other refusal (a protected branch, a push hook) as it came.
 */
function updateRefused(e: unknown, method: "merge" | "rebase"): never {
  if (!(e instanceof HttpError)) throw e;
  const say = (message: string): never => {
    throw new HttpError({ status: e.status, type: e.type, message });
  };
  if (/^merge conflict/.test(e.message))
    return say(
      method === "rebase"
        ? "The branch wasn't changed: its commits conflict with the base branch when they're replayed on it. Try a merge commit, or rebase it yourself and push"
        : "The branch wasn't changed: it conflicts with the base branch. Merge or rebase it yourself, resolve the conflicts and push",
    );
  if (e.status === 409 || /^expected head sha/.test(e.message))
    return say(
      "The branch wasn't changed: someone pushed to it while you were looking. Look at the new commits, then update it",
    );
  throw e;
}

/** A line comment refused because the head moved since its diff was read, said for the reader. */
function headMoved(e: unknown): never {
  if (e instanceof HttpError && e.status === 409)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "The branch moved since this diff was drawn, so the comment wasn't posted. Reload Files changed and comment on the new diff",
    });
  throw e;
}

/** Pull request `number`'s writes in `repo`, as the viewer. */
export function repoPullWrites(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  number: number,
): PullWrites {
  const { repoId, full } = repo;
  /** Whom a form names, as an account id: a 422 for no one by that name. */
  const idFor = async (login: string): Promise<number> => {
    const id = (await accountIds(s, [login])).get(login.toLowerCase());
    if (id === undefined) throw refused(noOne([login]));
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
  return {
    requestReviewers: async (add, remove) => {
      // One directory read for every name, then a request and a withdrawal (repo's 422 for one
      // who can't review: the author, or someone without read).
      const ids = await accountIds(s, [...add, ...remove]);
      const idsOf = (logins: readonly string[]) =>
        logins.map((l) => {
          const id = ids.get(l.toLowerCase());
          if (id === undefined) throw refused(noOne([l]));
          return id;
        });
      const adding = idsOf(add);
      const removing = idsOf(remove);
      // Asked first: repo refuses a request whole (the author, or past the most a pull request
      // takes), and by then nobody's request has been withdrawn, so someone is always still asked.
      if (adding.length > 0)
        await onRepo(s, "repo request reviewers", (a) =>
          PullsClient.requestReviewers(
            a,
            repoId,
            number,
            { reviewers: adding },
            "add",
          ),
        );
      if (removing.length > 0)
        await onRepo(s, "repo withdraw reviewers", (a) =>
          PullsClient.requestReviewers(
            a,
            repoId,
            number,
            { reviewers: removing },
            "remove",
          ),
        );
    },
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
      // A note on a review is the review's body, so it tells whom it names.
      const told = await mentionsOf(s, full, [note]);
      await act(id, { action: verdict, note: note ?? null, ...told });
    },
    submitReview: async (r) => {
      const commitOid = sha40(r.head);
      const told = await mentionsOf(s, full, [r.body]);
      const out = await onRepo(s, "repo review", (a) =>
        PullsClient.submitReview(a, repoId, number, {
          event: r.event,
          ...(r.body !== undefined ? { body: r.body } : {}),
          ...(commitOid !== undefined ? { commitOid } : {}),
          ...told,
        }),
      ).catch(headMoved);
      return { id: out.reviewId };
    },
    // Repo keeps one pending review per reviewer: the form's id names it, and needn't be sent.
    submitPending: async (_draft, r) => {
      const pending = await onRepo(s, "repo pending review", (a) =>
        PullsClient.pendingReview(a, repoId, number),
      );
      const said = [r.body, ...pending.comments.map((c) => c.body)];
      const told = await mentionsOf(s, full, said);
      const out = await onRepo(s, "repo review submit", (a) =>
        PullsClient.submitPending(a, repoId, number, {
          event: r.event,
          ...(r.body !== undefined ? { body: r.body } : {}),
          ...told,
        }),
      );
      return { id: out.reviewId, leftOut: leftOutNotice(said, full) };
    },
    addPending: async (draft, c) => {
      if (draft > 0) {
        await onRepo(s, "repo review comment", (a) =>
          PullsClient.addPendingComment(a, repoId, number, lineOf(c)),
        ).catch(headMoved);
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
    // One draft comment of the viewer's pending review, by its id (pendingOf).
    editPending: async (comment, body) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo pending comment edit", (a) =>
        PullsClient.editPendingComment(a, repoId, number, id, body),
      );
    },
    deletePending: async (comment) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo pending comment delete", (a) =>
        PullsClient.deletePendingComment(a, repoId, number, id),
      );
    },
    lineComment: async (c) => {
      const told = await mentionsOf(s, full, [c.body]);
      const out = await onRepo(s, "repo line comment", (a) =>
        PullsClient.commentOnLine(a, repoId, number, { ...lineOf(c), ...told }),
      ).catch(headMoved);
      return { id: out.commentId };
    },
    // A reply takes its parent's path and line.
    reply: async (comment, body) => {
      const inReplyTo = idOf(comment, "comment");
      const told = await mentionsOf(s, full, [body]);
      const out = await onRepo(s, "repo line reply", (a) =>
        PullsClient.commentOnLine(a, repoId, number, {
          path: "",
          line: 1,
          body,
          inReplyTo,
          ...told,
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
    // One review comment's suggestion, committed onto the head branch as the viewer.
    applySuggestion: async (comment) => {
      const id = idOf(comment, "comment");
      const out = await onRepo(s, "repo apply suggestion", (a) =>
        PullsClient.applySuggestions(a, repoId, number, [id]),
      );
      return { sha: out.sha };
    },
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
    updateBranch: async ({ method, head }) => {
      const expected = sha40(head);
      await onRepo(s, "repo update branch", (a) =>
        MergeClient.updateBranch(a, repoId, number, {
          method,
          ...(expected !== undefined ? { expected } : {}),
        }),
      ).catch((e: unknown) => updateRefused(e, method));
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
