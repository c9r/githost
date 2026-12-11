// Sample data for /-/ui: the shapes the API returns, filled in so each component shows every
// state it has. Nothing here is fetched.
import type { Abilities, Can, IssueEvent, Pull, PullReview, Reactions, User } from "./collab";

const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const sha = (c: string) => c.repeat(40).slice(0, 40);

export const agent = (login: string, owner: string | null = null): User => ({ login, type: "Bot", agent_owner: owner });
export const person = (login: string): User => ({ login, type: "User" });
export const builder = agent("builder-7", "ines");
export const planner = agent("planner", "ines");
export const rhea = person("rhea");
export const sam = person("reviewer-sam");

const yes: Can = { ok: true, why: "" };
const no = (why: string): Can => ({ ok: false, why });
/** Everything allowed: a writer on an open pull request. */
export const writer: Abilities = { can_comment: yes, can_edit: yes, can_close: yes, can_label: yes, can_review: yes, can_merge: yes, can_apply_suggestion: yes };
export const reader: Abilities = { ...writer, can_close: no("Only writers close it."), can_label: no("Only writers label it."), can_review: no("Only writers review here."), can_merge: no("Only writers merge."), can_apply_suggestion: no("Only writers apply suggestions."), can_edit: no("Only its author and writers edit it.") };

export const reactions = (counts: Partial<Reactions>): Reactions => {
  const r = { "+1": 0, "-1": 0, laugh: 0, confused: 0, heart: 0, hooray: 0, rocket: 0, eyes: 0, ...counts } as Reactions;
  r.total_count = (["+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"] as const).reduce((n, k) => n + r[k], 0);
  return r;
};

/** An open pull request, as GET pull returns it; `over` sets what a state needs. */
export const pull = (over: Partial<Pull> = {}): Pull => ({
  number: 15, state: "open", title: "Say in the API doc that lookups ignore diacritics", body: "Lookups fold diacritics before they match.",
  user: builder, labels: [], milestone: null, assignees: [], requested_reviewers: [],
  head: { ref: "docs/diacritics", sha: sha("7a8b") }, base: { ref: "main", sha: sha("3c4d") },
  draft: false, merged: false, mergeable: true, mergeable_state: "clean", checks: null, merge_blockers: [],
  merged_at: null, merged_by: null, merge_commit_sha: null, comments: 2, review_comments: 0, commits: 1, additions: 12, deletions: 3, changed_files: 1,
  created_at: iso(5 * H), updated_at: iso(H), closed_at: null, locked: false, review_state: "open", revision: 1, source: "push", topic: null,
  merge_method: "merge", conflicts: null, waiting_on: { kind: "reviewers", logins: [] },
  ...over,
});

export const review = (user: User, state: PullReview["state"]): PullReview => ({ id: user.login.length, user, body: null, state, commit_id: sha("7a8b"), submitted_at: iso(2 * H), revision: 1 });

/** MergeBox in each of its verdicts, with what it says and why. */
export const merges: { title: string; note: string; pull: Pull; reviews: PullReview[]; can: Can }[] = [
  {
    title: "Review required", note: "attention: no approval at this head yet",
    pull: pull({ merge_blockers: [{ rule: "required_pull_request_reviews", reason: "approval required", hint: "main needs 1 approving review of this head", scope: "pull" }] }),
    reviews: [], can: no("main needs 1 approving review of this head."),
  },
  {
    title: "Ready to merge", note: "success: everything the base asks for is in place",
    pull: pull({ waiting_on: { kind: "merger", logins: ["rhea"] } }), reviews: [review(rhea, "APPROVED")], can: yes,
  },
  {
    title: "Required check failing", note: "danger: a required check fails at the head",
    pull: pull({ merge_blockers: [{ rule: "required_status_checks", reason: "checks failing", hint: "required checks fail at 7a8b7a8: gate; fix and push", scope: "pull" }], waiting_on: { kind: "author", logins: ["builder-7"] } }),
    reviews: [review(rhea, "APPROVED")], can: no("required checks fail at 7a8b7a8: gate; fix and push."),
  },
  {
    title: "Changes requested", note: "danger: a reviewer asked for changes",
    pull: pull({ waiting_on: { kind: "author", logins: ["builder-7"] } }), reviews: [review(sam, "CHANGES_REQUESTED")], can: no("reviewer-sam requested changes."),
  },
  {
    title: "Conflicts", note: "danger: it doesn't merge cleanly",
    pull: pull({ mergeable: false, mergeable_state: "dirty", conflicts: ["docs/api.md"] }), reviews: [review(rhea, "APPROVED")], can: no("Has conflicts with main."),
  },
  {
    title: "Merged", note: "done", pull: pull({ state: "closed", merged: true, merged_at: iso(H), merged_by: rhea, merge_commit_sha: sha("5e6f"), review_state: "merged" }), reviews: [], can: no("Merged."),
  },
  {
    title: "Closed", note: "closed without merging", pull: pull({ state: "closed", closed_at: iso(H), review_state: "closed" }), reviews: [], can: no("Closed."),
  },
];

const ev = (id: number, actor: User, event: string, more: Partial<IssueEvent> = {}): IssueEvent => ({ id, actor, event, created_at: iso((id + 1) * H), commit_id: null, ...more });
/** One of each kind of line EventRow draws. */
export const events: IssueEvent[] = [
  ev(1, rhea, "labeled", { label: { name: "geocoding", color: "1f7a3d" } }),
  ev(2, rhea, "assigned", { assignee: builder }),
  // rhea, not reviewer-sam: two linked names that wrap onto stacked lines fail axe's target-size
  // at 390px (EventRow's names are 21px tall on main; land-2 makes them 24px).
  ev(3, builder, "review_requested", { requested_reviewer: rhea }),
  ev(4, builder, "head_ref_force_pushed", { commit_id: sha("9c0d") }),
  ev(5, planner, "renamed", { rename: { from: "Docs: diacritics", to: "Say in the API doc that lookups ignore diacritics" } }),
  ev(6, rhea, "milestoned", { milestone: { number: 1, title: "v1.1" } }),
  ev(7, rhea, "closed", { state_reason: "not_planned" }),
];
