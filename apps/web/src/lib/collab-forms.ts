// The form posts that issue and pull request pages share: comment, react, close / reopen, edit
// the title and text, labels, assignees, milestone. Each page posts back to itself, then
// redirects (303) with `done=` or `failed=` so a reload never repeats an action.
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "./api";
import { titleAndBody, untouched, wasOf } from "./edit-conflict";
import { formText } from "./form";
import type { ReactionContent } from "./collab";
import { REACTIONS, names } from "./collab";

export type Outcome = {
  done: string;
  /** Why the rest of it wasn't done, when `done` is only a part: a comment posted, its close refused. */
  failed?: string | undefined;
  anchor?: string | undefined;
};

/** What a reaction is on, as the forms name it. */
export type ReactTarget =
  | { issue: string }
  | { comment: string }
  | { reviewComment: string };

/** An issue edit as the forms make it: people by login, labels by name. */
export interface IssueUpdate {
  title?: string | undefined;
  body?: string | undefined;
  /** What the form showed before it was edited (lib/edit-conflict.ts): refused if it changed since. */
  title_was?: string | undefined;
  body_was?: string | undefined;
  state?: "open" | "closed" | undefined;
  state_reason?: "completed" | "not_planned" | undefined;
  labels?: string[] | undefined;
  assignees?: string[] | undefined;
  milestone?: number | null | undefined;
  /** Its issue type by name; null takes it off. */
  type?: string | null | undefined;
}

/**
 * The writes the shared forms make on one issue or pull request's conversation: repo's issues
 * client (lib/repo/collab-writes.ts).
 */
export interface IssueWrites {
  /** A comment. Who it mentions is read from its text; who wrote it decides how each agent hears it. */
  comment(body: string): Promise<{ id: number }>;
  update(patch: IssueUpdate): Promise<void>;
  /** A conversation comment's new text (`was`: the text its edit began from), or null to delete it. */
  changeComment(
    entry: string,
    markdown: string | null,
    was?: string,
  ): Promise<void>;
  /** The viewer's reaction, given (`on`) or taken back. Either is done when it was so already. */
  react(
    target: ReactTarget,
    content: ReactionContent,
    on: boolean,
  ): Promise<void>;
  /** The viewer subscribes to it (Subscribe), or unsubscribes (docs/using/notifications.md#subscriptions). */
  subscribe(on: boolean): Promise<void>;
  /**
   * Make it a sub-issue of `to` (moving it from any parent it has), or take it from `from`, the
   * parent the page showed, with `to` null.
   */
  setParent(to: number | null, from: number | null): Promise<void>;
  /** Say that issue `other` blocks this one, or that this one blocks it; or, with `on` false, no longer. */
  changeDependency(
    side: "blocked_by" | "blocking",
    other: number,
    on: boolean,
  ): Promise<void>;
  /**
   * The repository's issues, other than this one, whose titles hold `words` (the last may be the
   * start of one), most recently updated first: at most `limit`.
   */
  issuesTitled(words: string, limit: number): Promise<TitledIssue[]>;
}

/** A review verdict, as the forms and GitHub name them. */
export type Verdict = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

/** A comment on one line of a pull request's diff, as the forms make it. */
export interface LineComment {
  body: string;
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  /** The head it was written against, when the form says. */
  head?: string | undefined;
}

/**
 * The writes the pull request forms make (pullAction): reviews and line comments, decisions, the
 * merge and its queue, on repo's clients (lib/repo/pull-writes.ts). People are named by login; ids
 * are as the forms post them.
 */
export interface PullWrites {
  /**
   * GitHub's review requests (requested_reviewers), by login: request `add`, then withdraw
   * `remove`'s, so a refused request leaves who was asked as it was.
   */
  requestReviewers(
    add: readonly string[],
    remove: readonly string[],
  ): Promise<void>;
  /** A comment on its conversation, as issueAction's "comment" posts. */
  comment(body: string): Promise<{ id: number }>;
  answerDecision(
    id: number,
    verdict: "approve" | "feedback",
    note: string | undefined,
  ): Promise<void>;
  submitReview(r: {
    event: Verdict;
    body?: string | undefined;
    head?: string | undefined;
  }): Promise<{ id: number }>;
  /** The viewer's pending review (`draft`), submitted with this verdict. */
  submitPending(
    draft: number,
    r: { event: Verdict; body?: string | undefined },
  ): Promise<{
    id: number;
    /** Who its summary and drafts named and weren't told, in words (bodies.ts leftOutNotice). */
    leftOut?: string | undefined;
  }>;
  /** A line comment into the viewer's pending review (`draft`; 0 starts one). */
  addPending(draft: number, c: LineComment): Promise<void>;
  discardPending(draft: string): Promise<void>;
  /** An edit's `was` is the text it began from: refused if that changed since. */
  editPending(comment: string, body: string, was?: string): Promise<void>;
  deletePending(comment: string): Promise<void>;
  lineComment(c: LineComment): Promise<{ id: number }>;
  reply(comment: string, body: string): Promise<{ id: number }>;
  editLine(comment: string, body: string, was?: string): Promise<void>;
  deleteLine(comment: string): Promise<void>;
  editReview(review: string, body: string, was?: string): Promise<void>;
  applySuggestion(comment: string): Promise<{ sha: string }>;
  merge(m: {
    method: (typeof METHODS)[number];
    title?: string | undefined;
    message?: string | undefined;
    sha?: string | undefined;
    /** Skip what the viewer may of the base's rule. Otherwise it's refused if anything isn't met. */
    bypass: boolean;
  }): Promise<{ sha: string }>;
  /** The base branch's name, to say where a merge went. */
  baseRef(): Promise<string>;
  /** Into the base's merge queue now; null when it isn't ready yet (repo's 422). */
  enqueue(
    head: string | undefined,
  ): Promise<{ base: string; position: number } | null>;
  /** Auto-merge on: it joins the queue once it's ready. */
  mergeWhenReady(): Promise<{ base: string }>;
  setDraft(draft: boolean): Promise<void>;
  /** The base's latest commits into the head branch; refused when `head` is no longer its tip. */
  updateBranch(u: {
    method: "merge" | "rebase";
    head?: string | undefined;
  }): Promise<void>;
  /** Out of the queue (`queued`), or auto-merge off. */
  dequeue(queued: boolean): Promise<void>;
}

/**
 * Close or reopen, after the comment sent with it was posted: a refusal then says the comment is
 * there, so nobody sends it again. With no comment, the refusal is the form's, thrown as ever.
 */
async function stateAfter(
  comment: string,
  change: () => Promise<unknown>,
): Promise<Outcome | null> {
  try {
    await change();
    return null;
  } catch (e) {
    if (comment === "") throw e;
    return {
      done: "Commented.",
      failed: `Your comment was posted, but the rest wasn't done: ${failure(e)}`,
    };
  }
}

/**
 * A merge request the viewer holds, answered by their review, so it closes with it. A request for the
 * review itself is closed by the review, in its own transaction, and isn't sent. The review is in by
 * now: what a refusal here says is that, and why the rest wasn't done.
 */
async function mergeAnswered(
  w: Pick<PullWrites, "answerDecision">,
  form: FormData,
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
  body: string,
): Promise<string | undefined> {
  const held = Number(form.get("merge_request"));
  if (!(held > 0) || event === "COMMENT") return undefined;
  try {
    await w.answerDecision(
      held,
      event === "APPROVE" ? "approve" : "feedback",
      body !== "" ? body : undefined,
    );
    return undefined;
  } catch (e) {
    return `Your review was sent, but the merge request wasn't answered: ${failure(e)}`;
  }
}

/** Run one shared action on issue (or pull request) `n`. Returns null if `action` isn't one of them. */
export async function issueAction(
  w: IssueWrites,
  form: FormData,
  noun: "issue" | "pull request",
): Promise<Outcome | null> {
  const action = formText(form, "action");
  const body = formText(form, "body").trim();
  switch (action) {
    case "comment": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const c = await w.comment(body);
      // Posted by the merge box's "Ask … to rebase": back to where it was pressed.
      return {
        done: COMMENT_POSTED,
        anchor:
          formText(form, "at") === "merge" ? "merge" : `issuecomment-${c.id}`,
      };
    }
    case "close":
    case "close-not-planned": {
      const reason =
        action === "close-not-planned" ||
        formText(form, "reason") === "not_planned"
          ? "not_planned"
          : "completed";
      if (body !== "") await w.comment(body);
      const failed = await stateAfter(body, () =>
        w.update({
          state: "closed",
          ...(noun === "issue" ? { state_reason: reason } : {}),
        }),
      );
      if (failed !== null) return failed;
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
      if (body !== "") await w.comment(body);
      const failed = await stateAfter(body, () => w.update({ state: "open" }));
      if (failed !== null) return failed;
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
      if (action === "delete-comment") await w.changeComment(entry, null);
      else if (!untouched(form, "markdown"))
        await w.changeComment(entry, text, wasOf(form, "markdown"));
      return action === "edit-comment"
        ? { done: "Comment updated.", anchor: `issuecomment-${entry}` }
        : { done: "Comment deleted." };
    }
    case "edit": {
      const title = formText(form, "title").trim();
      if (title === "") throw new ApiError(422, "The title can't be empty.");
      const patch = titleAndBody(form);
      if (Object.keys(patch).length > 0) await w.update(patch);
      return { done: "Saved." };
    }
    case "react": {
      // One the viewer gave is drawn pressed, and its button says to take it back (Reactions.astro).
      const said = formText(form, "content");
      const on = !said.startsWith("off:");
      const content = (on ? said : said.slice(4)) as ReactionContent;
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
        on,
      );
      const anchor = formText(form, "anchor");
      return {
        done: on ? "Reaction added." : "Reaction removed.",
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
    // Subscribe and Unsubscribe in the sidebar (components/collab/SideSubscribe.astro).
    case "subscribe":
    case "unsubscribe": {
      await w.subscribe(action === "subscribe");
      // The sidebar says what it means now; the flash only confirms it.
      return {
        done: action === "subscribe" ? "Subscribed." : "Unsubscribed.",
        anchor: "side-notify",
      };
    }
    case "milestone": {
      const m = formText(form, "milestone");
      await w.update({
        milestone: m !== "" ? Number(m) : null,
      });
      return { done: m !== "" ? "Milestone set." : "Milestone removed." };
    }
    case "parent": {
      // Like a dependency: a choice among titles (`pick`), a number, or words from a title. Empty removes it.
      const pick = formText(form, "pick");
      const typed = (pick !== "" ? pick : formText(form, "parent")).trim();
      const raw =
        typed === ""
          ? ""
          : /^#?\d+$/.test(typed)
            ? typed.replace(/^#/, "")
            : await titled(w, typed);
      const was = formText(form, "from");
      if (raw !== "" && !/^[1-9]\d{0,15}$/.test(raw))
        throw new ApiError(422, NAME_AN_ISSUE);
      const from = /^[1-9]\d{0,15}$/.test(was) ? Number(was) : null;
      if (raw === "" && from === null) return { done: "It has no parent." };
      await w.setParent(raw === "" ? null : Number(raw), from);
      return {
        done:
          raw === ""
            ? "Removed from its parent."
            : `Now a sub-issue of #${raw}.`,
      };
    }
    case "dependency": {
      // A choice among titles (`pick`) or what was typed: a number, or words from a title.
      const pick = formText(form, "pick");
      const typed = (pick !== "" ? pick : formText(form, "issue")).trim();
      const side =
        formText(form, "side") === "blocking" ? "blocking" : "blocked_by";
      const on = formText(form, "off") === "";
      const raw = /^#?\d+$/.test(typed)
        ? typed.replace(/^#/, "")
        : on && typed !== ""
          ? await titled(w, typed)
          : "";
      if (!/^[1-9]\d{0,15}$/.test(raw)) throw new ApiError(422, NAME_AN_ISSUE);
      await w.changeDependency(side, Number(raw), on);
      return {
        done: `${on ? "Marked as" : "No longer"} ${side === "blocking" ? "blocking" : "blocked by"} #${raw}.`,
      };
    }
    case "type": {
      const t = formText(form, "type");
      await w.update({ type: t !== "" ? t : null });
      return { done: t !== "" ? `Type set: ${t}.` : "Type removed." };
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
  w: PullWrites,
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
      // Ask someone: their review is requested, and the viewer's own request, if they had one, is
      // withdrawn. A request holds no words, so what they typed is their comment, once it's made.
      if (event === "ASK") {
        const to = formText(form, "reviewer").trim().replace(/^@/, "");
        if (to === "")
          throw new ApiError(
            422,
            "Name whose review to request: a user or an agent.",
          );
        const mine = formText(form, "handing_on");
        if (to.toLowerCase() === mine.toLowerCase())
          throw new ApiError(422, "Your review is already requested.");
        await w.requestReviewers([to], mine !== "" ? [mine] : []);
        const done =
          mine !== ""
            ? `Requested a review from ${to}. Your own request is withdrawn.`
            : `Requested a review from ${to}.`;
        if (body === "") return { done, anchor: "side-reviewers" };
        const c = await w.comment(body);
        return { done, anchor: `issuecomment-${c.id}` };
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
        const r = await w.submitPending(draft, {
          event,
          ...(body !== "" ? { body } : {}),
        });
        const failed = await mergeAnswered(w, form, event, body);
        const sent =
          event === "APPROVE"
            ? "Approved, with your review comments."
            : event === "REQUEST_CHANGES"
              ? "Review sent: the author sees your comments together."
              : "Review sent.";
        return {
          done: r.leftOut === undefined ? sent : `${sent} ${r.leftOut}`,
          failed,
          anchor: `pullrequestreview-${r.id}`,
        };
      }
      if (event === "COMMENT" && body === "")
        throw new ApiError(422, "A review comment needs some text.");
      const r = await w.submitReview({
        event,
        ...(body !== "" ? { body } : {}),
        head: formText(form, "head"),
      });
      const failed = await mergeAnswered(w, form, event, body);
      return {
        failed,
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
      const r = await w.merge({
        method,
        ...(title !== "" ? { title } : {}),
        ...(message !== "" ? { message } : {}),
        sha: formText(form, "head"),
        bypass: formText(form, "bypass") === "1",
      });
      // The Overview's quick merge doesn't say the base; ask (one call) to say where it went.
      const base = formText(form, "base");
      const into = base !== "" ? base : await w.baseRef().catch(() => "");
      const how =
        method === "squash"
          ? ", squashed into one commit"
          : method === "rebase"
            ? ", rebased"
            : "";
      return {
        done: `Merged${into !== "" ? ` into ${into}` : ""} as ${r.sha.slice(0, 8)}${how}.`,
        anchor: "merge",
      };
    }
    case "enqueue": {
      // "Merge when ready" (a merge queue base): auto-merge on; the pull request joins the queue
      // as soon as it's ready, which may be at once.
      // Ready now: straight into line (enqueuePullRequest). Not yet (422, what's missing): auto-merge,
      // which puts it in line once it is.
      const entry = await w.enqueue(formText(form, "head"));
      if (entry !== null)
        return {
          done: `Added to the ${entry.base} merge queue, ${ordinal(entry.position)} in line.`,
          anchor: "merge",
        };
      const p = await w.mergeWhenReady();
      return {
        done: `It joins the ${p.base} merge queue once it's ready.`,
        anchor: "merge",
      };
    }
    // The sidebar's Reviewers: Apply (who's ticked is asked; who was asked and isn't, withdrawn),
    // or one person's Withdraw or Re-request.
    case "reviewers": {
      const ticked = new Set(
        form.getAll("reviewer").map(String).filter(Boolean),
      );
      const was = new Set(form.getAll("requested").map(String).filter(Boolean));
      const add = [...ticked].filter((l) => !was.has(l));
      const remove = [...was].filter((l) => !ticked.has(l));
      if (add.length === 0 && remove.length === 0)
        return { done: "Reviewers unchanged.", anchor: "side-reviewers" };
      await w.requestReviewers(add, remove);
      return {
        done: [
          add.length > 0 ? `Requested a review from ${names(add)}.` : "",
          remove.length > 0
            ? `Withdrew the request from ${names(remove)}.`
            : "",
        ]
          .filter(Boolean)
          .join(" "),
        anchor: "side-reviewers",
      };
    }
    case "request_review": {
      const who = formText(form, "reviewer").trim().replace(/^@/, "");
      if (who === "") throw new ApiError(422, "Name whose review to request.");
      const withdraw = formText(form, "mode") === "withdraw";
      await w.requestReviewers(withdraw ? [] : [who], withdraw ? [who] : []);
      return {
        done: withdraw
          ? `Withdrew the request from ${who}.`
          : `Requested a review from ${who}.`,
        anchor: "side-reviewers",
      };
    }
    case "ready":
    case "draft": {
      const draft = action === "draft";
      await w.setDraft(draft);
      return {
        done: draft ? "Converted to draft." : "Marked ready for review.",
        anchor: "merge",
      };
    }
    case "update-branch": {
      const method = formText(form, "method") === "rebase" ? "rebase" : "merge";
      await w.updateBranch({ method, head: formText(form, "head") });
      return {
        done:
          method === "rebase"
            ? "Branch updated: its commits are rebased onto the base branch."
            : "Branch updated: the base branch is merged into it.",
        anchor: "merge",
      };
    }
    case "dequeue": {
      const queued = formText(form, "queued") === "1";
      await w.dequeue(queued);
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
      if (path === "" || !(line > 0))
        throw new ApiError(422, "Choose a line to comment on.");
      const one: LineComment = {
        body,
        path,
        line,
        side,
        head: formText(form, "head"),
      };
      // "Start a review" / "Add review comment": into your pending review, seen by you alone
      // until you submit it.
      if (formText(form, "mode") === "review") {
        const draft = Number(form.get("pending"));
        await w.addPending(draft > 0 ? draft : 0, one);
        return {
          done: `Added to your review: ${path}:${line}. Only you see it until you finish your review.`,
          anchor: "review",
        };
      }
      const c = await w.lineComment(one);
      return {
        done: `Commented on ${path}:${line}.`,
        anchor: `discussion_r${c.id}`,
      };
    }
    case "pending-edit": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const id = formText(form, "comment");
      if (!untouched(form, "body"))
        await w.editPending(id, body, wasOf(form, "body"));
      return { done: "Pending comment updated.", anchor: `discussion_r${id}` };
    }
    case "line-edit": {
      // A posted line comment, edited in place (its author, or anyone who may triage).
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const id = formText(form, "comment");
      if (!untouched(form, "body"))
        await w.editLine(id, body, wasOf(form, "body"));
      return { done: "Comment updated.", anchor: `discussion_r${id}` };
    }
    case "edit-review": {
      // A submitted review's body, by its author: GitHub keeps no way to delete one.
      const text = formText(form, "markdown").trim();
      if (text === "")
        throw new ApiError(422, "A review's comment needs some text.");
      const id = formText(form, "entry");
      if (!untouched(form, "markdown"))
        await w.editReview(id, text, wasOf(form, "markdown"));
      return { done: "Review updated.", anchor: `pullrequestreview-${id}` };
    }
    case "line-delete": {
      await w.deleteLine(formText(form, "comment"));
      return { done: "Comment deleted." };
    }
    case "pending-delete": {
      await w.deletePending(formText(form, "comment"));
      return { done: "Pending comment deleted.", anchor: "review" };
    }
    case "discard-review": {
      await w.discardPending(formText(form, "pending"));
      return {
        done: "Review discarded: its comments are gone, and nobody saw them.",
      };
    }
    case "reply": {
      if (body === "") throw new ApiError(422, "A reply needs some text.");
      const id = formText(form, "comment");
      const c = await w.reply(id, body);
      return { done: "Reply posted.", anchor: `discussion_r${c.id}` };
    }
    case "apply": {
      const id = formText(form, "comment");
      const r = await w.applySuggestion(id);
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
  const conflicts =
    e instanceof ApiError && Array.isArray(e.body.conflicts)
      ? e.body.conflicts.map(String)
      : e instanceof HttpError && "conflicts" in e && Array.isArray(e.conflicts)
        ? e.conflicts.map(String)
        : [];
  if (conflicts.length > 0)
    return `The merge has conflicts in ${conflicts.join(", ")}; the branch needs a rebase onto the base branch.`;
  const refused = e instanceof ApiError || e instanceof HttpError ? e : null;
  if (
    refused !== null &&
    refused.status === 409 &&
    /head/i.test(refused.message)
  )
    return "A new revision was pushed while you were looking. Review the new head, then merge.";
  if (refused !== null && refused.status === 409)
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

/** An issue found by its title, to choose as a relationship. */
export interface TitledIssue {
  number: number;
  title: string;
  state: "open" | "closed";
}

/** The most issues offered when a relationship's words match several. */
export const TITLED_LISTED = 6;

/** Several issues, or none, hold the words typed for a relationship: the person chooses. */
export class TitleChoice extends ApiError {
  readonly words: string;
  readonly found: readonly TitledIssue[];
  constructor(words: string, found: readonly TitledIssue[]) {
    super(
      422,
      found.length === 0
        ? `No other issue here has “${words}” in its title.`
        : `Several issues here have “${words}” in their titles. Choose one:`,
    );
    this.words = words;
    this.found = found;
  }
}

/** The one issue whose title holds `words`, as its number; else a TitleChoice to choose from. */
async function titled(w: IssueWrites, words: string): Promise<string> {
  const found = await w.issuesTitled(words, TITLED_LISTED);
  const [only] = found;
  if (found.length === 1 && only !== undefined) return String(only.number);
  throw new TitleChoice(words, found);
}

/** What a relationship's field says when what was typed in it names no issue. */
const NAME_AN_ISSUE =
  "Name an issue by its number, like #12, or by words from its title.";

/** A relationship the issue page refused, to say beside the field it was typed in, with what was typed. */
export interface RefusedRelationship {
  /** Which field: the parent's, or a dependency's side. */
  side: "parent" | "blocked_by" | "blocking";
  typed: string;
  reason: string;
  /** When words matched several issues: those to choose from. */
  choices: readonly TitledIssue[];
}

/**
 * Whether a failed post was setting a relationship (Sidebar.astro's "Set parent", "Mark as blocked by"
 * or "Mark as blocking"), and if so what to say beside its field: a number that isn't an issue the viewer
 * can see is named. Null for anything else (taking one off, say), which the page reports as usual. A
 * server's own fault isn't the typing's.
 */
export function refusedRelationship(
  form: FormData,
  e: unknown,
): RefusedRelationship | null {
  const action = formText(form, "action");
  const parent = action === "parent";
  if ((!parent && action !== "dependency") || formText(form, "off") !== "")
    return null;
  const typed = formText(form, parent ? "parent" : "issue");
  if (parent && typed.trim() === "") return null;
  // failure() rethrows what isn't a refusal (a 5xx, a bug): that's not the typing's fault.
  const reason = e instanceof TitleChoice ? e.message : failure(e);
  const n = typed.trim().replace(/^#/, "");
  return {
    side: parent
      ? "parent"
      : formText(form, "side") === "blocking"
        ? "blocking"
        : "blocked_by",
    typed,
    choices: e instanceof TitleChoice ? e.found : [],
    reason:
      (e instanceof ApiError || e instanceof HttpError) &&
      e.status === 404 &&
      /^\d+$/.test(n)
        ? `There's no issue #${n} here that you can see.`
        : reason,
  };
}

/** The actions whose forms are in the merge box. */
/** A comment's outcome. Where it was the merge box's "Ask … to rebase", the box's "You asked …" says it instead. */
export const COMMENT_POSTED = "Comment posted.";

export const MERGE_BOX: ReadonlySet<string> = new Set([
  "merge",
  "enqueue",
  "dequeue",
  "ready",
  "update-branch",
]);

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
  // Both when part of it was done: the banner says what failed, and the words aren't kept to send
  // again (lib/kept-words.ts), since they were saved.
  if (failed !== "") q.set("failed", failed);
  if (r.done !== undefined && r.done !== "") q.set("done", r.done);
  // What the merge box did, or wouldn't, is said in the merge box.
  if (r.anchor === "merge") q.set("at", "merge");
  const to =
    r.anchor !== undefined && (failed === "" || r.anchor === "merge")
      ? r.anchor
      : "";
  const sep = here.includes("?") ? "&" : "?";
  return `${here}${sep}${q}${to !== "" ? `#${to}` : ""}`;
}

/** 1st, 2nd, 3rd, 4th… */
export const ordinal = (k: number) =>
  `${k}${k % 100 >= 11 && k % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][k % 10] ?? "th")}`;
