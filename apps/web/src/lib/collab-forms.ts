// The form posts that issue and pull request pages share: comment, react, close / reopen, edit
// the title and text, labels, assignees, milestone. Each page posts back to itself, then
// redirects (303) with `done=` or `failed=` so a reload never repeats an action.
import { HttpError } from "@githost/lib/http-error";
import { ApiError, type Api } from "./api";
import { formText } from "./form";
import type { ReactionContent } from "./collab";
import { REACTIONS } from "./collab";
import { reachChoices, type Choice } from "./reach";

export type Outcome = { done: string; anchor?: string | undefined };

/** What a reaction is on, as the forms name it. */
export type ReactTarget =
  | { issue: string }
  | { comment: string }
  | { reviewComment: string };

/** An issue edit as the forms make it: people by login, labels by name. */
export interface IssueUpdate {
  title?: string | undefined;
  body?: string | undefined;
  state?: "open" | "closed" | undefined;
  state_reason?: "completed" | "not_planned" | undefined;
  labels?: string[] | undefined;
  assignees?: string[] | undefined;
  milestone?: number | null | undefined;
}

/**
 * The writes the shared forms make on one issue or pull request's conversation: repo's issues
 * client (lib/repo/collab-writes.ts), or the gateway's for a page not yet ported.
 */
export interface IssueWrites {
  /** A comment, and how each agent it mentions hears it (`reach`, from the reach line: lib/reach.ts). */
  comment(body: string, reach: Record<string, Choice>): Promise<{ id: number }>;
  update(patch: IssueUpdate): Promise<void>;
  /** A conversation comment's new text, or null to delete it. */
  changeComment(entry: string, markdown: string | null): Promise<void>;
  react(target: ReactTarget, content: ReactionContent): Promise<void>;
}

/** The gateway's conversation writes, for a page not yet ported (pending-pages.ts). */
export function gatewayIssueWrites(
  api: Api,
  repo: string,
  n: string,
): IssueWrites {
  return {
    comment: (body, reach) => api.issueComment(repo, n, body, reach),
    update: async (patch) => {
      await api.updateIssue(repo, n, patch);
    },
    changeComment: async (entry, markdown) => {
      await api.changeComment(repo, `issue:${n}`, entry, markdown);
    },
    react: async (target, content) => {
      await api.react(repo, target, content);
    },
  };
}

/** Run one shared action on issue (or pull request) `n`. Returns null if `action` isn't one of them. */
export async function issueAction(
  w: IssueWrites,
  form: FormData,
  noun: "issue" | "pull request",
): Promise<Outcome | null> {
  const action = formText(form, "action");
  const body = formText(form, "body").trim();
  // How each mentioned agent hears the comment, when the reach line was there (lib/reach.ts).
  const reach = reachChoices(form);
  switch (action) {
    case "comment": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const c = await w.comment(body, reach);
      return { done: "Comment posted.", anchor: `issuecomment-${c.id}` };
    }
    case "close":
    case "close-not-planned": {
      const reason =
        action === "close-not-planned" ||
        formText(form, "reason") === "not_planned"
          ? "not_planned"
          : "completed";
      if (body !== "") await w.comment(body, reach);
      await w.update({
        state: "closed",
        ...(noun === "issue" ? { state_reason: reason } : {}),
      });
      return {
        done:
          noun === "issue"
            ? reason === "not_planned"
              ? "Closed as not planned."
              : "Closed as completed."
            : "Closed without merging.",
      };
    }
    case "reopen": {
      if (body !== "") await w.comment(body, reach);
      await w.update({ state: "open" });
      return { done: "Reopened." };
    }
    // A comment's Edit and Delete (Comment's ⋯ menu): through the conversation, as on an issue file.
    case "edit-comment":
    case "delete-comment": {
      // A pull request's conversation comments are its issue's: the same database rows.
      const entry = formText(form, "entry");
      const text = formText(form, "markdown").trim();
      if (action === "edit-comment" && text === "")
        throw new ApiError(422, "A comment needs some text.");
      await w.changeComment(entry, action === "edit-comment" ? text : null);
      return action === "edit-comment"
        ? { done: "Comment updated.", anchor: `issuecomment-${entry}` }
        : { done: "Comment deleted." };
    }
    case "edit": {
      const title = formText(form, "title").trim();
      if (title === "") throw new ApiError(422, "The title can't be empty.");
      await w.update({
        title,
        body: formText(form, "body"),
      });
      return { done: "Saved." };
    }
    case "react": {
      const content = formText(form, "content") as ReactionContent;
      if (!REACTIONS.some((r) => r.content === content))
        throw new ApiError(422, "Unknown reaction.");
      const [kind, id] = formText(form, "target").split(":");
      if (id === undefined || id === "")
        throw new ApiError(422, "Nothing to react to.");
      await w.react(
        kind === "comment"
          ? { comment: id }
          : kind === "review-comment"
            ? { reviewComment: id }
            : { issue: id },
        content,
      );
      const anchor = formText(form, "anchor");
      return {
        done: "Reaction added.",
        ...(/^[\w-]+$/.test(anchor) ? { anchor } : {}),
      };
    }
    case "labels": {
      const labels = form.getAll("label").map(String).filter(Boolean);
      const extra = formText(form, "new_label").trim();
      if (extra !== "" && !labels.includes(extra)) labels.push(extra);
      await w.update({ labels });
      return {
        done:
          labels.length > 0
            ? `Labels set: ${labels.join(", ")}.`
            : "Labels cleared.",
      };
    }
    case "assignees": {
      const assignees = form.getAll("assignee").map(String).filter(Boolean);
      await w.update({ assignees });
      return {
        done:
          assignees.length > 0
            ? `Assigned to ${assignees.join(", ")}.`
            : "No one is assigned now.",
      };
    }
    case "milestone": {
      const m = formText(form, "milestone");
      await w.update({
        milestone: m !== "" ? Number(m) : null,
      });
      return { done: m !== "" ? "Milestone set." : "Milestone removed." };
    }
    default:
      return null;
  }
}

const METHODS = ["merge", "squash", "rebase"] as const;

/**
 * The pull request actions: review (comment, approve, request changes), merge with a method,
 * line comments, replies, applying a suggestion. Also the action names the Overview
 * posts (approve, reject, verdict, merge). Returns null if `action` isn't one of them.
 */
export async function pullAction(
  api: Api,
  repo: string,
  n: string,
  form: FormData,
): Promise<Outcome | null> {
  let action = formText(form, "action");
  const body = formText(form, "body").trim();
  let event = formText(form, "event").toUpperCase();
  if (action === "approve") {
    action = "review";
    event = "APPROVE";
  }
  if (action === "reject") {
    action = "review";
    event = "REQUEST_CHANGES";
  }
  if (action === "verdict") {
    action = "review";
    event =
      formText(form, "verdict") === "reject" ? "REQUEST_CHANGES" : "APPROVE";
  }
  switch (action) {
    case "review": {
      // Delegate (docs/api/record.md "Delegation"): hand the decision you hold to someone (or back to the
      // asker), or, with none held (the author's row), ask someone to decide the merge.
      if (event === "DELEGATE") {
        const named = formText(form, "delegate").trim().replace(/^@/, "");
        const to =
          named !== "" ? named : formText(form, "delegate_default").trim();
        if (to === "")
          throw new ApiError(
            422,
            "Name who should decide: a user or an agent.",
          );
        const id = Number(form.get("decision"));
        const note = body !== "" ? body : undefined;
        if (id > 0) await api.delegateDecision(repo, id, to, note);
        else await api.askDecision(repo, Number(n), to, note);
        return {
          done: `Asked ${to}. They answer in your place; you're told when they do.`,
        };
      }
      if (
        event !== "APPROVE" &&
        event !== "REQUEST_CHANGES" &&
        event !== "COMMENT"
      )
        throw new ApiError(422, "Choose comment, approve or request changes.");
      if (event === "REQUEST_CHANGES" && body === "")
        throw new ApiError(
          422,
          "Requesting changes takes a note saying what to change.",
        );
      // Your pending review: submitted with this answer as one review, its line comments with it.
      const draft = Number(form.get("pending"));
      if (draft > 0) {
        const r = await api.submitPending(repo, n, draft, {
          event,
          ...(body !== "" ? { body } : {}),
        });
        const held = Number(form.get("decision"));
        if (held > 0 && event !== "COMMENT")
          await api.answerDecision(
            repo,
            held,
            event === "APPROVE" ? "approve" : "feedback",
            body !== "" ? body : undefined,
          );
        return {
          done:
            event === "APPROVE"
              ? "Approved, with your review comments."
              : event === "REQUEST_CHANGES"
                ? "Review sent: the author sees your comments together."
                : "Review sent.",
          anchor: `pullrequestreview-${r.id}`,
        };
      }
      if (event === "COMMENT" && body === "")
        throw new ApiError(422, "A review comment needs some text.");
      const head = formText(form, "head");
      const r = await api.submitReview(repo, n, {
        event,
        ...(body !== "" ? { body } : {}),
        ...(/^[0-9a-f]{40}$/.test(head) ? { commit_id: head } : {}),
      });
      // A decision the viewer holds on this pull is answered too, so it closes with the review.
      const held = Number(form.get("decision"));
      if (held > 0 && event !== "COMMENT")
        await api.answerDecision(
          repo,
          held,
          event === "APPROVE" ? "approve" : "feedback",
          body !== "" ? body : undefined,
        );
      return {
        done:
          event === "APPROVE"
            ? "Approved."
            : event === "REQUEST_CHANGES"
              ? "Feedback sent. The author sees it in the conversation and its event feed."
              : "Review comment posted.",
        anchor: `pullrequestreview-${r.id}`,
      };
    }
    case "merge": {
      const m = formText(form, "method", "merge");
      const method = (METHODS as readonly string[]).includes(m)
        ? (m as (typeof METHODS)[number])
        : "merge";
      const title = formText(form, "commit_title").trim();
      const message = formText(form, "commit_message", body).trim();
      const sha = formText(form, "head");
      const r = await api.mergePull(repo, n, {
        merge_method: method,
        ...(title !== "" ? { commit_title: title } : {}),
        ...(message !== "" ? { commit_message: message } : {}),
        ...(/^[0-9a-f]{40}$/.test(sha) ? { sha } : {}),
      });
      // The Overview's quick merge doesn't say the base; ask (one call) to say where it went.
      const base = formText(form, "base");
      const into =
        base !== ""
          ? base
          : await api
              .pull(repo, n)
              .then((p) => p.base.ref)
              .catch(() => "");
      const how =
        method === "squash"
          ? ", squashed into one commit"
          : method === "rebase"
            ? ", rebased"
            : "";
      return {
        done: `Merged${into !== "" ? ` into ${into}` : ""} as ${r.sha.slice(0, 8)}${how}.`,
      };
    }
    case "enqueue": {
      // "Merge when ready" (a merge queue base): auto-merge on; the pull request joins the queue
      // as soon as it's ready, which may be at once.
      // Ready now: straight into line (enqueuePullRequest). Not yet (422, what's missing): auto-merge,
      // which puts it in line once it is.
      const head = formText(form, "head");
      const entry = await api
        .enqueue(repo, n, /^[0-9a-f]{40}$/.test(head) ? head : undefined)
        .catch((e) => {
          if (e instanceof ApiError && e.status === 422) return null;
          throw e;
        });
      if (entry !== null)
        return {
          done: `Added to the ${entry.base_ref} merge queue, ${ordinal(entry.position)} in line.`,
          anchor: "merge",
        };
      const p = await api.mergeWhenReady(repo, n);
      return {
        done: `It joins the ${p.base.ref} merge queue once it's ready.`,
        anchor: "merge",
      };
    }
    case "ready":
    case "draft": {
      const draft = action === "draft";
      await api.setDraft(repo, n, draft);
      return {
        done: draft ? "Converted to draft." : "Marked ready for review.",
        anchor: "merge",
      };
    }
    case "dequeue": {
      const queued = formText(form, "queued") === "1";
      await api.dequeue(repo, n, queued);
      return {
        done: queued
          ? "Removed from the merge queue."
          : "It won't join the merge queue.",
        anchor: "merge",
      };
    }
    case "line-comment": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const path = formText(form, "path");
      const line = Number(form.get("line"));
      const side = formText(form, "side") === "LEFT" ? "LEFT" : "RIGHT";
      const head = formText(form, "head");
      if (path === "" || !(line > 0))
        throw new ApiError(422, "Choose a line to comment on.");
      // "Start a review" / "Add review comment": into your pending review, seen by you alone
      // until you submit it.
      if (formText(form, "mode") === "review") {
        const one = {
          body,
          path,
          line,
          side,
          ...(/^[0-9a-f]{40}$/.test(head) ? { commit_id: head } : {}),
        };
        const draft = Number(form.get("pending"));
        if (draft > 0) await api.addPendingComment(repo, n, draft, one);
        else
          await api.startPending(repo, n, {
            comments: [one],
            ...(/^[0-9a-f]{40}$/.test(head) ? { commit_id: head } : {}),
          });
        return {
          done: `Added to your review: ${path}:${line}. Only you see it until you finish your review.`,
          anchor: "review",
        };
      }
      const c = await api.reviewComment(repo, n, {
        body,
        path,
        line,
        side,
        ...(/^[0-9a-f]{40}$/.test(head) ? { commit_id: head } : {}),
      });
      return {
        done: `Commented on ${path}:${line}.`,
        anchor: `discussion_r${c.id}`,
      };
    }
    case "pending-edit": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const id = formText(form, "comment");
      await api.editReviewComment(repo, id, body);
      return { done: "Pending comment updated.", anchor: `discussion_r${id}` };
    }
    case "line-edit": {
      // A posted line comment, edited in place (its author, or anyone who may triage).
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const id = formText(form, "comment");
      await api.editReviewComment(repo, id, body);
      return { done: "Comment updated.", anchor: `discussion_r${id}` };
    }
    case "edit-review": {
      // A submitted review's body, by its author: GitHub keeps no way to delete one.
      const text = formText(form, "markdown").trim();
      if (text === "")
        throw new ApiError(422, "A review's comment needs some text.");
      const id = formText(form, "entry");
      await api.editReview(repo, n, id, text);
      return { done: "Review updated.", anchor: `pullrequestreview-${id}` };
    }
    case "line-delete": {
      await api.deleteReviewComment(repo, formText(form, "comment"));
      return { done: "Comment deleted." };
    }
    case "pending-delete": {
      await api.deleteReviewComment(repo, formText(form, "comment"));
      return { done: "Pending comment deleted.", anchor: "review" };
    }
    case "discard-review": {
      await api.deletePending(repo, n, formText(form, "pending"));
      return {
        done: "Review discarded: its comments are gone, and nobody saw them.",
      };
    }
    case "reply": {
      if (body === "") throw new ApiError(422, "A reply needs some text.");
      const id = formText(form, "comment");
      const c = await api.replyReviewComment(repo, n, id, body);
      return { done: "Reply posted.", anchor: `discussion_r${c.id}` };
    }
    case "apply": {
      const id = formText(form, "comment");
      const r = await api.applySuggestions(repo, n, [id]);
      return {
        done: `Suggestion applied as ${r.sha.slice(0, 8)}: the pull request has a new head.`,
      };
    }
    default:
      return null;
  }
}

/** A refused merge, in words: conflicts listed, the base moving, the head moving. */
export function mergeFailure(e: unknown): string {
  if (
    e instanceof ApiError &&
    Array.isArray(e.body.conflicts) &&
    e.body.conflicts.length > 0
  )
    return `The merge has conflicts in ${(e.body.conflicts as string[]).join(", ")}; the branch needs a rebase onto the base branch.`;
  if (e instanceof ApiError && e.status === 409 && /head/i.test(e.message))
    return "A new revision was pushed while you were looking. Review the new head, then merge.";
  if (e instanceof ApiError && e.status === 409)
    return "The base branch moved while merging. Try again.";
  return failure(e);
}

/** A user-facing sentence for a refused action. */
export function failure(e: unknown): string {
  // ApiError is the gateway client's; HttpError is repo's clients' (lib's), read alike.
  if (!(e instanceof ApiError) && !(e instanceof HttpError)) throw e;
  if (e.status >= 500) throw e;
  if (e.status === 403)
    return `You aren't allowed to do that here (${e.message}).`;
  if (e.status === 404) return "It isn't there any more, or you can't see it.";
  return e.message.endsWith(".") ? e.message : `${e.message}.`;
}

/** The redirect after a post: back to `here` with the outcome, and to an anchor if given. */
export function after(
  here: string,
  r: {
    done?: string | undefined;
    failed?: string | undefined;
    anchor?: string | undefined;
  },
): string {
  const q = new URLSearchParams();
  const failed = r.failed ?? "";
  if (failed !== "") q.set("failed", failed);
  else if (r.done !== undefined && r.done !== "") q.set("done", r.done);
  const sep = here.includes("?") ? "&" : "?";
  return `${here}${sep}${q}${r.anchor !== undefined && r.anchor !== "" && failed === "" ? `#${r.anchor}` : ""}`;
}

/** 1st, 2nd, 3rd, 4th… */
export const ordinal = (k: number) =>
  `${k}${k % 100 >= 11 && k % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][k % 10] ?? "th")}`;
