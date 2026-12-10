// What the caller may do with an issue or pull request, and why not: the `viewer` block on
// GET /issues/:n and /pulls/:n. The UI shows a control only when its ability is true, and the
// reason when it isn't; the gateway still enforces every one of these on the write itself.
// Pure: decisions come from can() (auth/), the rest from rows already loaded.
import type { Action } from "../auth/actions";
import type { Decision } from "../auth/can";

export type Ability = "can_merge" | "can_review" | "can_close" | "can_edit" | "can_comment" | "can_label" | "can_apply_suggestion";
export type Why = { reason: string; hint?: string };
export type Viewer = Partial<Record<Ability, boolean>> & { reasons: Partial<Record<Ability, Why>> };

export interface ViewerInput {
  login: string;
  decide(action: Action, ref?: string): Decision;
  issue: { author: string; state: "open" | "closed"; locked: boolean; pull: boolean; merged: boolean };
  /** For pull requests. */
  pull?: {
    reviewState: string;
    target: string;
    headRef: string | null;
    draft: boolean;
    /** null: not known (not computed for this head and tip). */
    mergeable: boolean | null;
    protectedTarget: boolean;
    /** Did the caller approve the current head? */
    approvedByMe: boolean;
  };
}

const denied = (d: Decision): Why => (d.ok ? { reason: "" } : { reason: d.reason, ...(d.hint ? { hint: d.hint } : {}) });

export function viewer(v: ViewerInput): Viewer {
  const out: Viewer = { reasons: {} };
  const set = (a: Ability, ok: boolean, why?: Why) => {
    out[a] = ok;
    if (!ok && why) out.reasons[a] = why;
  };
  /** The first failing condition decides the reason. */
  const check = (a: Ability, ...steps: (Why | null)[]) => {
    const fail = steps.find((s) => s !== null) ?? null;
    set(a, fail === null, fail ?? undefined);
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
    v.issue.locked && !triage.ok ? { reason: "locked", hint: "the conversation is locked to collaborators" } : null,
  );
  check("can_edit", own || triage.ok ? null : { reason: "not the author", hint: "only the author and people with write access can edit this" });
  check(
    "can_close",
    merged ? { reason: "merged" } : null,
    own || triage.ok ? null : { reason: "not the author", hint: "only the author and people with write access can close or reopen this" },
  );
  check("can_label", triage.ok ? null : { reason: denied(triage).reason || "forbidden", hint: "only people with write access can set labels, assignees and the milestone" });
  if (!p) return out;

  const review = v.decide("pulls:review", p.target);
  const closed = v.issue.state === "closed" ? { reason: merged ? "merged" : "closed" } : null;
  check("can_review", closed, own ? { reason: "author", hint: "you can't approve or request changes on your own pull request" } : null, review.ok ? null : denied(review));

  // Suggestions become a commit on the head: the tracked branch (contents:write on it), or,
  // for a refs/for pull request, a new revision its author or a reviewer of the target may add
  // (the same rule as POST /pulls/:n/suggestions).
  const pushHead = p.headRef ? v.decide("contents:write", p.headRef) : null;
  check(
    "can_apply_suggestion",
    closed,
    p.headRef ? (pushHead!.ok ? null : denied(pushHead!)) : own || review.ok ? null : { reason: "not the author", hint: "only the author or a reviewer of the target can apply suggestions" },
  );

  const merge = v.decide("pulls:merge", p.target);
  check(
    "can_merge",
    closed,
    merge.ok ? null : denied(merge),
    p.draft ? { reason: "draft", hint: "mark it ready for review first" } : null,
    p.mergeable === false ? { reason: "conflict", hint: "the author rebases onto the base and pushes a new revision" } : null,
    p.protectedTarget && own ? { reason: "author", hint: "on a protected branch an approver merges, never the author" } : null,
    p.protectedTarget && p.reviewState !== "approved" ? { reason: "approval required", hint: "the base is protected: it needs an approving review of the current head" } : null,
    p.protectedTarget && !p.approvedByMe ? { reason: "approval required", hint: "approve the current head yourself, then merge" } : null,
  );
  return out;
}
