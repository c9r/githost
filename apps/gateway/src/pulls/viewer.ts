// What the caller may do with an issue or pull request, and why not: the `viewer` block on
// GET /issues/:n and /pulls/:n. The UI shows a control only when its ability is true, and the
// reason when it isn't; the gateway still enforces every one of these on the write itself.
// Pure: decisions come from can() (auth/), the rest from rows already loaded.
import type { Action } from "../auth/actions";
import type { Decision } from "../auth/can";

export type Ability =
  | "can_merge"
  | "can_review"
  | "can_close"
  | "can_edit"
  | "can_comment"
  | "can_label"
  | "can_apply_suggestion"
  | "can_enqueue"
  | "can_dequeue";
export type Why = { reason: string; hint?: string };
export type Viewer = Partial<Record<Ability, boolean>> & {
  reasons: Partial<Record<Ability, Why>>;
};

export interface ViewerInput {
  login: string;
  decide(action: Action, ref?: string): Decision;
  issue: {
    author: string;
    state: "open" | "closed";
    locked: boolean;
    pull: boolean;
    merged: boolean;
  };
  /** For pull requests. */
  pull?:
    | {
        reviewState: string;
        target: string;
        /** The tracked branch; undefined for a refs/for pull request. */
        headRef: string | undefined;
        /** What blocks this caller's merge, from the base's protection rule (pulls/gate.ts), in order. */
        blockers: { rule?: string | undefined; reason: string; hint: string }[];
        /**
         * The base's merge queue, when it has one (pulls/queue.ts): whether this pull request is
         * in it or waiting to join (auto-merge on), and who put it there. can_enqueue/can_dequeue
         * appear only on a queue base.
         */
        queue?:
          | {
              draft: boolean;
              conflict: boolean;
              entry: { enqueuer: string } | undefined;
              /** Who turned auto-merge on, while it's on. */
              autoMergeBy: string | undefined;
            }
          | undefined;
      }
    | undefined;
}

const denied = (d: Decision): Why =>
  d.ok
    ? { reason: "" }
    : { reason: d.reason, ...(d.hint === undefined ? {} : { hint: d.hint }) };

export function viewer(v: ViewerInput): Viewer {
  const out: Viewer = { reasons: {} };
  /** The first failing condition decides the reason. */
  const check = (a: Ability, ...steps: (Why | null)[]) => {
    const fail = steps.find((s): s is Why => s !== null);
    out[a] = fail === undefined;
    if (fail !== undefined) out.reasons[a] = fail;
  };
  const area = v.issue.pull ? "pulls" : "issues";
  const own = v.issue.author.toLowerCase() === v.login.toLowerCase();
  const write = v.decide(`${area}:write` as Action);
  const triage = v.decide(`${area}:triage` as Action);
  const p = v.pull;
  const merged = v.issue.merged || p?.reviewState === "merged";

  check(
    "can_comment",
    write.ok ? null : denied(write),
    v.issue.locked && !triage.ok
      ? {
          reason: "locked",
          hint: "the conversation is locked to collaborators",
        }
      : null,
  );
  check(
    "can_edit",
    own || triage.ok
      ? null
      : {
          reason: "not the author",
          hint: "only the author and people with write access can edit this",
        },
  );
  check(
    "can_close",
    merged ? { reason: "merged" } : null,
    own || triage.ok
      ? null
      : {
          reason: "not the author",
          hint: "only the author and people with write access can close or reopen this",
        },
  );
  check(
    "can_label",
    triage.ok
      ? null
      : {
          reason: triage.reason === "" ? "forbidden" : triage.reason,
          hint: "only people with write access can set labels, assignees and the milestone",
        },
  );
  if (p === undefined) return out;

  const review = v.decide("pulls:review", p.target);
  const closed =
    v.issue.state === "closed"
      ? { reason: merged ? "merged" : "closed" }
      : null;
  check(
    "can_review",
    closed,
    own
      ? {
          reason: "author",
          hint: "you can't approve or request changes on your own pull request",
        }
      : null,
    review.ok ? null : denied(review),
  );

  // Suggestions become a commit on the head: the tracked branch (contents:write on it), or,
  // for a refs/for pull request, a new revision its author or a reviewer of the target may add
  // (the same rule as POST /pulls/:n/suggestions).
  const pushHead =
    p.headRef === undefined ? undefined : v.decide("contents:write", p.headRef);
  check(
    "can_apply_suggestion",
    closed,
    pushHead !== undefined
      ? pushHead.ok
        ? null
        : denied(pushHead)
      : own || review.ok
        ? null
        : {
            reason: "not the author",
            hint: "only the author or a reviewer of the target can apply suggestions",
          },
  );

  const merge = v.decide("pulls:merge", p.target);
  const blocker = p.blockers[0];
  check(
    "can_merge",
    closed,
    merge.ok ? null : denied(merge),
    blocker === undefined
      ? null
      : { reason: blocker.reason, hint: blocker.hint },
  );
  const q = p.queue;
  if (q === undefined) return out;
  // "Merge when ready": turns on auto-merge, which joins the queue once the pull request is ready
  // (its checks pass, reviews are in); what only the queue will check later doesn't stop it here.
  check(
    "can_enqueue",
    closed,
    q.entry !== undefined
      ? { reason: "queued", hint: "it's in the merge queue" }
      : q.autoMergeBy !== undefined
        ? {
            reason: "waiting",
            hint: "it joins the merge queue once it's ready",
          }
        : null,
    merge.ok ? null : denied(merge),
    q.draft
      ? { reason: "draft", hint: "mark it ready for review first" }
      : null,
    q.conflict
      ? {
          reason: "conflict",
          hint: `it conflicts with ${p.target.replace(/^refs\/heads\//, "")}; rebase it first`,
        }
      : null,
  );
  // Out again: who put it there (or turned on auto-merge), the author, or anyone who may merge.
  const by = q.entry?.enqueuer ?? q.autoMergeBy;
  const mine = (x: string | undefined) =>
    x !== undefined && x.toLowerCase() === v.login.toLowerCase();
  check(
    "can_dequeue",
    by === undefined
      ? { reason: "not queued", hint: "it isn't in the merge queue" }
      : null,
    mine(by) || own || merge.ok
      ? null
      : {
          reason: "not permitted",
          hint: "only who queued it, the author, or someone who may merge takes it out",
        },
  );
  return out;
}
