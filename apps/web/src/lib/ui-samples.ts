// Sample data for /-/ui: the shapes the API returns, filled in so each component shows every
// state it has. Nothing here is fetched.
import type {
  Blocker,
  Abilities,
  Can,
  IssueEvent,
  Pull,
  PullOverlap,
  PullReview,
  Reactions,
  User,
} from "./collab";
import { groupPeople, type Person } from "./people";

const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const sha = (c: string) => c.repeat(40).slice(0, 40);

export const agent = (login: string, owner: string | null = null): User => ({
  login,
  type: "Bot",
  agent_owner:
    owner !== null && owner !== "" ? { login: owner, type: "User" } : null,
});
export const person = (login: string): User => ({ login, type: "User" });
export const builder = agent("builder-7", "ines");
export const planner = agent("planner", "ines");
export const rhea = person("rhea");
export const sam = person("reviewer-sam");

const yes: Can = { ok: true, why: "" };
const no = (why: string): Can => ({ ok: false, why });
/** Everything allowed: a writer on an open pull request. */
export const writer: Abilities = {
  can_comment: yes,
  can_edit: yes,
  can_close: yes,
  can_label: yes,
  can_review: yes,
  can_merge: yes,
  can_apply_suggestion: yes,
};
export const reader: Abilities = {
  ...writer,
  can_close: no("Only writers close it."),
  can_label: no("Only writers label it."),
  can_review: no("Only writers review here."),
  can_merge: no("Only writers merge."),
  can_apply_suggestion: no("Only writers apply suggestions."),
  can_edit: no("Only its author and writers edit it."),
};

export const reactions = (counts: Partial<Reactions>): Reactions => {
  const r = {
    "+1": 0,
    "-1": 0,
    laugh: 0,
    confused: 0,
    heart: 0,
    hooray: 0,
    rocket: 0,
    eyes: 0,
    ...counts,
  } as Reactions;
  r.total_count = (
    [
      "+1",
      "-1",
      "laugh",
      "confused",
      "heart",
      "hooray",
      "rocket",
      "eyes",
    ] as const
  ).reduce((n, k) => n + r[k], 0);
  return r;
};

/** An open pull request, as GET pull returns it; `over` sets what a state needs. */
export const pull = (over: Partial<Pull> = {}): Pull => ({
  number: 15,
  state: "open",
  title: "Say in the API doc that lookups ignore diacritics",
  body: "Lookups fold diacritics before they match.",
  user: builder,
  labels: [],
  milestone: null,
  assignees: [],
  requested_reviewers: [],
  head: { ref: "docs/diacritics", sha: sha("7a8b") },
  base: { ref: "main", sha: sha("3c4d") },
  draft: false,
  merged: false,
  mergeable: true,
  mergeable_state: "clean",
  checks: null,
  merge_blockers: [],
  merged_at: null,
  merged_by: null,
  merge_commit_sha: null,
  comments: 2,
  review_comments: 0,
  commits: 1,
  additions: 12,
  deletions: 3,
  changed_files: 1,
  created_at: iso(5 * H),
  updated_at: iso(H),
  closed_at: null,
  locked: false,
  review_state: "open",
  revision: 1,
  source: "push",
  topic: null,
  merge_method: "merge",
  conflicts: null,
  waiting_on: { kind: "reviewers", logins: [] },
  ...over,
});

export const review = (user: User, state: PullReview["state"]): PullReview => ({
  id: user.login.length,
  user,
  body: null,
  state,
  commit_id: sha("7a8b"),
  submitted_at: iso(2 * H),
  revision: 1,
});

/** MergeBox in each of its verdicts, with what it says and why. */
/** Other work on a pull request's files (V3 overlap), as …/pulls/:n/page gives it. */
const overlap = (
  agent: string,
  owner: string | null,
  branch: string | null,
  pr: number | null,
  agoMs: number,
  paths: string[],
): PullOverlap => ({
  ref:
    branch !== null && branch !== ""
      ? `refs/heads/${branch}`
      : `refs/pull/${pr}/head`,
  branch,
  pull_request:
    pr === null
      ? null
      : { number: pr, html_url: `/acceptance/atlas/pull/${pr}` },
  agent: {
    login: agent,
    type: owner !== null && owner !== "" ? "Bot" : "User",
  },
  on_behalf_of: owner !== null && owner !== "" ? { login: owner } : null,
  pushed_at: iso(agoMs),
  paths,
});

const UNMET: Blocker[] = [
  {
    rule: "required_status_checks",
    reason: "checks pending",
    hint: "waiting for required checks at 7a8b7a8: gate",
    scope: "pull",
  },
  {
    rule: "strict",
    reason: "behind",
    hint: "the head is behind main",
    scope: "pull",
  },
];

/** Built per request: a Worker module's top level has no clock (Date.now() is 0 there). */
export const merges = (): {
  title: string;
  note: string;
  pull: Pull;
  reviews: PullReview[];
  can: Can;
  overlaps?: PullOverlap[];
}[] => [
  {
    title: "Review required",
    note: "attention: no approval at this head yet",
    pull: pull({
      merge_blockers: [
        {
          rule: "required_pull_request_reviews",
          reason: "approval required",
          hint: "main needs 1 approving review of this head",
          scope: "pull",
        },
      ],
    }),
    reviews: [],
    can: no("main needs 1 approving review of this head."),
  },
  {
    title: "Ready to merge",
    note: "success: everything the base asks for is in place",
    pull: pull({ waiting_on: { kind: "merger", logins: ["rhea"] } }),
    reviews: [review(rhea, "APPROVED")],
    can: yes,
  },
  {
    title: "Merging bypasses the rule",
    note: "attention: what isn't met reads as it does to anyone; merging past it is a separate act",
    pull: pull({
      merge_blockers: UNMET,
      merge_bypass: UNMET,
      waiting_on: { kind: "merger", logins: ["rhea"] },
    }),
    reviews: [review(rhea, "APPROVED")],
    can: yes,
  },
  {
    title: "Required check failing",
    note: "danger: a required check fails at the head",
    pull: pull({
      merge_blockers: [
        {
          rule: "required_status_checks",
          reason: "checks failing",
          hint: "required checks fail at 7a8b7a8: gate; fix and push",
          scope: "pull",
        },
      ],
      waiting_on: { kind: "author", logins: ["builder-7"] },
    }),
    reviews: [review(rhea, "APPROVED")],
    can: no("required checks fail at 7a8b7a8: gate; fix and push."),
  },
  {
    title: "Changes requested",
    note: "danger: a reviewer asked for changes",
    pull: pull({ waiting_on: { kind: "author", logins: ["builder-7"] } }),
    reviews: [review(sam, "CHANGES_REQUESTED")],
    can: no("reviewer-sam requested changes."),
  },
  {
    title: "Conflicts",
    note: "danger: it doesn't merge cleanly",
    pull: pull({
      mergeable: false,
      mergeable_state: "dirty",
      conflicts: ["docs/api.md"],
    }),
    reviews: [review(rhea, "APPROVED")],
    can: no("Has conflicts with main."),
  },
  {
    title: "Other branches changing these files",
    note: "neutral: another branch changes some of the same files (V3 overlap); informational, never a blocker",
    pull: pull({ waiting_on: { kind: "merger", logins: ["rhea"] } }),
    reviews: [review(rhea, "APPROVED")],
    can: yes,
    // Getters: the times are taken when the page renders, on its clock (as the page's own samples).
    get overlaps() {
      return [
        overlap(
          "intern-bot",
          "ines",
          "agents/intern-bot/tiles",
          null,
          47 * 60_000,
          ["src/geocode.ts"],
        ),
      ];
    },
  },
  {
    title: "Other branches changing these files, many",
    note: "at most 3 groups, then “and N more”; at most 3 paths, then +N",
    pull: pull({ waiting_on: { kind: "merger", logins: ["rhea"] } }),
    reviews: [review(rhea, "APPROVED")],
    can: yes,
    get overlaps() {
      return [
        overlap("planner", "ines", "docs/geocoding", 14, 20 * 60_000, [
          "docs/api.md",
          "src/geocode.ts",
          "src/index.ts",
          "src/places.ts",
          "test/geocode.test.ts",
        ]),
        overlap(
          "intern-bot",
          "ines",
          "agents/intern-bot/tiles",
          null,
          47 * 60_000,
          ["src/geocode.ts"],
        ),
        overlap("rhea", null, null, 12, 3 * H, ["src/index.ts", "README.md"]),
        overlap("builder-9", "sam", "fix/unicode-names", null, 26 * H, [
          "src/geocode.ts",
        ]),
        overlap("scout", "ines", "spike/fts", null, 30 * H, ["src/index.ts"]),
      ];
    },
  },
  {
    title: "Merged",
    note: "done",
    pull: pull({
      state: "closed",
      merged: true,
      merged_at: iso(H),
      merged_by: rhea,
      merge_commit_sha: sha("5e6f"),
      review_state: "merged",
    }),
    reviews: [],
    can: no("Merged."),
  },
  {
    title: "Closed",
    note: "closed without merging",
    pull: pull({ state: "closed", closed_at: iso(H), review_state: "closed" }),
    reviews: [],
    can: no("Closed."),
  },
];

const ev = (
  id: number,
  actor: User,
  event: string,
  more: Partial<IssueEvent> = {},
): IssueEvent => ({
  id,
  actor,
  event,
  created_at: iso((id + 1) * H),
  commit_id: null,
  ...more,
});
/** One of each kind of line EventRow draws. */
export const events = (): IssueEvent[] => [
  ev(1, rhea, "labeled", { label: { name: "geocoding", color: "1f7a3d" } }),
  ev(2, rhea, "assigned", { assignee: builder }),
  ev(3, builder, "review_requested", { requested_reviewer: sam }),
  ev(4, builder, "head_ref_force_pushed", {
    commit_id: sha("9c0d"),
    before: sha("7b1e"),
  }),
  ev(5, planner, "renamed", {
    rename: {
      from: "Docs: diacritics",
      to: "Say in the API doc that lookups ignore diacritics",
    },
  }),
  ev(6, rhea, "milestoned", { milestone: { number: 1, title: "v1.1" } }),
  ev(7, rhea, "closed", { state_reason: "not_planned" }),
  {
    ...ev(8, rhea, "auto_merge_disabled", {
      stopped: { agent: builder, by: "rhea" },
    }),
    actor: null,
  },
  {
    ...ev(9, rhea, "removed_from_merge_queue", {
      reason: "MANUAL",
      stopped: { agent: builder, by: null },
    }),
    actor: null,
  },
  // An owner's merge past the rule: a required check failing and the merge queue skipped.
  ev(10, rhea, "merged", {
    commit_id: sha("4e1f"),
    bypass: {
      pattern: "main",
      skipped: [
        { rule: "required_status_checks", reason: "checks failing" },
        { rule: "merge_queue", reason: "merge queue required" },
      ],
      checks: [{ context: "test", state: "failure" }],
    },
  }),
];

/** A repository's people (PeopleSheet): every source, an agent limited to its refs, a role from two sources, a grant that holds an agent below the role it was added with. */
const member = (
  login: string,
  type: "User" | "Bot",
  owner: string | undefined,
  role: Person["role"],
  sources: Person["sources"],
  refs?: string[],
): Person => ({ login, type, owner, role, sources, refs });
export const peopleGroups = groupPeople([
  member("ines", "User", undefined, "admin", [{ kind: "org", role: "admin" }]),
  member("rhea", "User", undefined, "maintain", [
    { kind: "team", team: "core", role: "maintain" },
    { kind: "org", role: "read" },
  ]),
  member(
    "builder-7",
    "Bot",
    "ines",
    "write",
    [{ kind: "direct", role: "write" }],
    ["refs/heads/agents/builder-7/*"],
  ),
  member("planner", "Bot", "ines", "write", [
    { kind: "team", team: "geo", role: "write" },
    { kind: "direct", role: "triage" },
    { kind: "org", role: "read" },
  ]),
  member("reviewer-sam", "User", undefined, "triage", [
    { kind: "direct", role: "triage" },
  ]),
  member("auditor", "Bot", "rhea", "read", [{ kind: "org", role: "read" }]),
  // An org's agent whose grant allows only Read, added with Write.
  member("routing-triage", "Bot", undefined, "read", [
    { kind: "grant", role: "read" },
    { kind: "direct", role: "write" },
  ]),
]);
