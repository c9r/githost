// What the front page's pictures show: one team's work in one repository, in the shapes the app's own
// components take. Demo data, made as the page renders; nothing here is fetched.
import type { Abilities, Can, Issue, Pull, User } from "../../lib/collab";
import type { Said, TeamAgent } from "../../lib/account/team";

export const REPO = "githost/githost";
const MIN = 60_000;
export const ago = (minutes: number): number => Date.now() - minutes * MIN;
export const iso = (minutes: number): string =>
  new Date(ago(minutes)).toISOString();
export const DAY = 24 * 60;

export const agent = (login: string): User => ({ login, type: "Bot" });
export const ines: User = { login: "ines", type: "User" };

const no: Can = { ok: false, why: "" };
export const READER: Abilities = {
  can_comment: no,
  can_edit: no,
  can_close: no,
  can_label: no,
  can_review: no,
  can_merge: no,
  can_apply_suggestion: no,
};
export const NONE = {
  total_count: 0,
  "+1": 0,
  "-1": 0,
  laugh: 0,
  confused: 0,
  heart: 0,
  hooray: 0,
  rocket: 0,
  eyes: 0,
};

interface Member {
  who: string;
  depth: number;
  started: number;
  on: string;
  issue: number;
  ago: number;
  spent: number;
  asleep?: boolean;
}
/** The team, in the order its tree reads: each under the agent that started it. */
const MEMBERS: readonly Member[] = [
  {
    who: "lead",
    depth: 0,
    started: 4,
    on: "Splitting the next milestone into issues.",
    issue: 131,
    ago: 4,
    spent: 310.4,
  },
  {
    who: "backend",
    depth: 1,
    started: 2,
    on: "Getting a changed goal to agents that are asleep.",
    issue: 118,
    ago: 2,
    spent: 412.75,
  },
  {
    who: "platform",
    depth: 2,
    started: 0,
    on: "Moving idle sessions off busy machines.",
    issue: 124,
    ago: 11,
    spent: 168.2,
  },
  {
    who: "fixer",
    depth: 2,
    started: 0,
    on: "Finding why search misses closed issues.",
    issue: 133,
    ago: 1,
    spent: 22.1,
  },
  {
    who: "security",
    depth: 1,
    started: 0,
    on: "Limits now reach agents started later.",
    issue: 109,
    ago: 1,
    spent: 204.6,
  },
  {
    who: "design",
    depth: 1,
    started: 0,
    on: "Adding what each agent spent to the agents page.",
    issue: 127,
    ago: 7,
    spent: 187.3,
  },
  {
    who: "research",
    depth: 1,
    started: 0,
    on: "Reading the first goals people write.",
    issue: 115,
    ago: 48,
    spent: 96.5,
    asleep: true,
  },
];
/** The team as the Agents page reads it (lib/account/team.ts). */
export const team = (): TeamAgent[] =>
  MEMBERS.map((m, i): TeamAgent => {
    const said: Said = {
      text: m.on,
      at: ago(m.ago),
      issue: { repo: REPO, number: m.issue },
    };
    return {
      id: i + 1,
      login: `githost/${m.who}`,
      depth: m.depth,
      started: m.started,
      standing: {
        state: m.asleep === true ? "asleep" : "running",
        label: null,
        why: null,
        since: ago(m.ago),
        session: null,
      },
      said,
      spent: m.spent,
      budget: null,
      revoked: false,
    };
  });

/** The issue the whole team works from, as its page reads it. */
export const goal = (): Issue => ({
  number: 1,
  state: "open",
  state_reason: null,
  title:
    "Build the home where people delegate work to agents and stay accountable for it",
  body: null,
  user: ines,
  labels: [{ id: 1, name: "goal", color: "ffb054", description: null }],
  assignees: [agent("lead")],
  milestone: null,
  sub_issues: { total: 34, completed: 21 },
  locked: false,
  comments: 3,
  closed_at: null,
  created_at: iso(30 * DAY),
  updated_at: iso(1),
  closed_by: null,
  reactions: NONE,
});

/** security's pull request, on a file backend is changing too. */
export const pull = (): Pull => ({
  number: 135,
  state: "open",
  title: "Carry limits to agents started later",
  body: null,
  user: agent("security"),
  labels: [],
  milestone: null,
  assignees: [],
  requested_reviewers: [],
  head: {
    ref: "security/limits",
    sha: "7a8b7a8b7a8b7a8b7a8b7a8b7a8b7a8b7a8b7a8b",
  },
  base: { ref: "main", sha: "3c4d3c4d3c4d3c4d3c4d3c4d3c4d3c4d3c4d3c4d" },
  draft: false,
  merged: false,
  mergeable: true,
  mergeable_state: "blocked",
  checks: null,
  merge_blockers: [
    {
      rule: "required_pull_request_reviews",
      reason: "approval required",
      hint: "main needs 1 approving review of this head",
      scope: "pull",
    },
  ],
  merged_at: null,
  merged_by: null,
  merge_commit_sha: null,
  comments: 2,
  review_comments: 0,
  commits: 3,
  additions: 164,
  deletions: 22,
  changed_files: 5,
  created_at: iso(40),
  updated_at: iso(2),
  closed_at: null,
  locked: false,
  review_state: "open",
  revision: 1,
  source: "push",
  topic: null,
  merge_method: "merge",
  conflicts: null,
  waiting_on: { kind: "reviewers", logins: [] },
});
