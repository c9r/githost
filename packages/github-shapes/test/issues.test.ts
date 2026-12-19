import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appNodeId,
  appSlug,
  parseAppSlug,
  issueTypeNodeId,
  parseIssueTypeNodeId,
  parseNodeId,
} from "../src/ids.ts";
import {
  commentShape,
  issueShape,
  labelShape,
  milestoneShape,
  type CommentFacts,
  type IssueFacts,
  type LabelFacts,
  type MilestoneFacts,
  type ReactionCountsFacts,
} from "../src/issues.ts";
import { commitPerson, emailLogin, type Shaping } from "../src/people.ts";
import { accountNodeId, type Account } from "../src/users.ts";

// apps/repo/test/fixtures/repo-values.ts, as literals (the package can't import apps/).
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const OWNER = { accountId: 11, ownerId: null };
const AGENT = { accountId: 44, ownerId: 11 };
const CONTRIBUTOR = { accountId: 22, ownerId: null };
const none: ReactionCountsFacts = {
  total: 0,
  counts: {
    "+1": 0,
    "-1": 0,
    laugh: 0,
    confused: 0,
    heart: 0,
    hooray: 0,
    rocket: 0,
    eyes: 0,
  },
};
const bug: LabelFacts = {
  labelId: 1,
  name: "bug",
  color: "d73a4a",
  description: "Something isn't working",
  isDefault: true,
};
const milestone: MilestoneFacts = {
  number: 1,
  title: "v1",
  description: null,
  dueOn: null,
  state: "open",
  creator: OWNER,
  openIssues: 1,
  closedIssues: 0,
  createdAt: T0,
  updatedAt: T0,
  closedAt: null,
};
const issue: IssueFacts = {
  number: 1,
  title: "The header overlaps on narrow screens",
  body: "Steps: open on a phone.",
  author: CONTRIBUTOR,
  isPull: false,
  state: "open",
  stateReason: null,
  locked: false,
  labels: [bug],
  assignees: [11],
  milestone,
  comments: 1,
  reactions: { total: 1, counts: { ...none.counts, "+1": 1 } },
  createdAt: T0,
  updatedAt: T0 + 500,
  closedAt: null,
  closedBy: null,
  parent: 7,
  subIssues: { total: 3, completed: 1 },
  dependencies: {
    blockedBy: 0,
    blocking: 0,
    totalBlockedBy: 0,
    totalBlocking: 0,
  },
  type: {
    typeId: 2,
    name: "Bug",
    description: "Something isn't working",
    color: "red",
    isEnabled: true,
    createdAt: T0,
    updatedAt: T0,
  },
};
const comment: CommentFacts = {
  commentId: 1,
  issue: 1,
  author: AGENT,
  body: "Reproduced on 390 px.",
  reactions: none,
  createdAt: T0 + 100,
  updatedAt: null,
};

const ORIGIN = "https://githost.test";
const ACCOUNTS = new Map<number, Account>([
  [11, { id: 11, login: "acme", type: "User" }],
  [22, { id: 22, login: "pat", type: "User" }],
  [44, { id: 44, login: "acme/fixer", type: "Bot" }],
]);
const s: Shaping = {
  origin: ORIGIN,
  repo: { id: 1001, owner: "acme", name: "web" },
  people: (id) => {
    const a = ACCOUNTS.get(id);
    if (a === undefined) throw new Error(`no account ${id}`);
    return a;
  },
};
const API = "https://githost.test/api/v3/repos/acme/web";
const PAGE = "https://githost.test/acme/web";

void describe("issues", () => {
  void it("shapes the fixture issue with its URLs, node id and times", () => {
    const j = issueShape(s, issue);
    assert.equal(j.id, 1001 * 2 ** 22 + 1, "its repository and its number");
    assert.equal(j.number, 1);
    assert.equal(j.url, `${API}/issues/1`);
    assert.equal(j.repository_url, API);
    assert.equal(j.labels_url, `${API}/issues/1/labels{/name}`);
    assert.equal(j.comments_url, `${API}/issues/1/comments`);
    assert.equal(j.html_url, `${PAGE}/issues/1`);
    assert.deepEqual(parseNodeId(j.node_id), {
      type: "Issue",
      repoId: 1001,
      owner: "acme",
      name: "web",
      key: "1",
    });
    assert.equal(j.state, "open");
    assert.equal(j.state_reason, null);
    assert.equal(j.body, "Steps: open on a phone.");
    assert.equal(j.locked, false);
    assert.equal(j.created_at, "2026-12-14T12:00:00Z");
    assert.equal(j.updated_at, "2026-12-14T12:00:00Z");
    assert.equal(j.closed_at, null);
    assert.equal(j.closed_by, null);
    assert.equal("pull_request" in j, false);
    assert.deepEqual(j.sub_issues_summary, {
      total: 3,
      completed: 1,
      percent_completed: 33,
    });
    assert.equal(j.parent_issue_url, `${API}/issues/7`);
    assert.deepEqual(j.type, {
      id: 2,
      node_id: issueTypeNodeId("acme", 2),
      name: "Bug",
      description: "Something isn't working",
      color: "red",
      created_at: new Date(T0).toISOString().replace(".000Z", "Z"),
      updated_at: new Date(T0).toISOString().replace(".000Z", "Z"),
      is_enabled: true,
    });
    assert.deepEqual(parseIssueTypeNodeId(issueTypeNodeId("acme", 2)), {
      owner: "acme",
      typeId: 2,
    });
  });

  void it("says why a locked issue was locked, and nothing once it isn't", () => {
    const locked = { ...issue, locked: true, lockReason: "too heated" };
    assert.equal(issueShape(s, locked).active_lock_reason, "too heated");
    assert.equal(
      issueShape(s, { ...locked, locked: false }).active_lock_reason,
      null,
    );
  });

  void it("resolves the author and assignees through people", () => {
    const j = issueShape(s, issue);
    assert.equal(j.user.login, "pat");
    assert.equal(j.user.node_id, accountNodeId("User", 22));
    assert.deepEqual(
      j.assignees.map((a) => a.login),
      ["acme"],
    );
    assert.equal(j.assignee?.login, "acme");
    assert.equal(issueShape(s, { ...issue, assignees: [] }).assignee, null);
  });

  void it("shapes labels, the milestone and the reactions", () => {
    const j = issueShape(s, issue);
    assert.deepEqual(j.labels, [labelShape(s, bug)]);
    const l = j.labels[0];
    assert.equal(l?.id, 1);
    assert.equal(l.url, `${API}/labels/bug`);
    assert.equal(l.default, true);
    assert.equal(l.color, "d73a4a");
    assert.equal(parseNodeId(l.node_id)?.key, "bug");
    const m = j.milestone;
    assert.deepEqual(m, milestoneShape(s, milestone));
    assert.equal(m.url, `${API}/milestones/1`);
    assert.equal(m.html_url, `${PAGE}/milestone/1`);
    assert.equal(m.creator.login, "acme");
    assert.equal(m.due_on, null);
    assert.equal(m.open_issues, 1);
    assert.equal(parseNodeId(m.node_id)?.type, "Milestone");
    assert.deepEqual(j.reactions, {
      url: `${API}/issues/1/reactions`,
      total_count: 1,
      "+1": 1,
      "-1": 0,
      laugh: 0,
      confused: 0,
      heart: 0,
      hooray: 0,
      rocket: 0,
      eyes: 0,
    });
  });

  void it("says an empty body is null, and a closed issue who closed it", () => {
    const j = issueShape(s, {
      ...issue,
      body: "",
      state: "closed",
      stateReason: "completed",
      closedAt: T0 + 3000,
      closedBy: AGENT,
      milestone: null,
    });
    assert.equal(j.body, null);
    assert.equal(j.state, "closed");
    assert.equal(j.state_reason, "completed");
    assert.equal(j.closed_at, "2026-12-14T12:00:03Z");
    assert.equal(j.closed_by?.login, "acme/fixer");
    assert.deepEqual(j.closed_by.agent_owner, { login: "acme", type: "User" });
    assert.equal(j.milestone, null);
  });

  void it("gives a pull's issue part its pull_request block", () => {
    const pullIssue = { ...issue, number: 3, isPull: true };
    const j = issueShape(s, pullIssue, T0 + 3000);
    assert.equal(j.html_url, `${PAGE}/pull/3`);
    assert.equal(parseNodeId(j.node_id)?.type, "PullRequest");
    assert.deepEqual(j.pull_request, {
      url: `${API}/pulls/3`,
      html_url: `${PAGE}/pull/3`,
      diff_url: `${PAGE}/pull/3.diff`,
      patch_url: `${PAGE}/pull/3.patch`,
      merged_at: "2026-12-14T12:00:03Z",
    });
    assert.equal(issueShape(s, pullIssue).pull_request?.merged_at, null);
  });
});

void describe("issue files", () => {
  const file = { path: "issues/wrap it.md", branch: null, truncated: false };

  void it("names an issue's file, and its page is the file's", () => {
    const j = issueShape(s, { ...issue, file });
    assert.equal(j.url, `${API}/issues/1`);
    assert.equal(j.html_url, `${PAGE}/issues/wrap%20it.md`);
    assert.deepEqual(j.githost, { path: "issues/wrap it.md", branch: null });
    assert.equal("githost" in issueShape(s, issue), false);
  });

  void it("says when a comment file's body is cut", () => {
    const j = commentShape(s, {
      ...comment,
      file: { ...file, truncated: true },
    });
    assert.deepEqual(j.githost, {
      path: "issues/wrap it.md",
      branch: null,
      truncated: true,
    });
  });
});

void describe("app slugs (githost#112)", () => {
  void it("finds the ids again, and only from the slug appSlug makes", () => {
    const slug = appSlug("Agent Programs!", 1099511629847, 9007199254740991);
    assert.equal(slug, "agent-programs-e13wu39z-2gosa7pa2gv");
    assert.deepEqual(parseAppSlug(slug), {
      ownerId: 1099511629847,
      appId: 9007199254740991,
    });
    assert.deepEqual(parseAppSlug(appSlug("///", 5, 6)), {
      ownerId: 5,
      appId: 6,
    });
    for (const bad of [
      "Agent-Programs-e13wu39z-2gosa7pa2gv",
      "agent-programs-0e13wu39z-2gosa7pa2gv",
      "agent-programs-e13wu39z-0",
      "agent-programs-e13wu39z-zzzzzzzzzzz",
      "-5-6",
    ])
      assert.equal(parseAppSlug(bad), undefined, bad);
  });
});

void describe("issue comments", () => {
  void it("names the program a person wrote through as GitHub's performed_via_github_app (githost#112)", () => {
    const via = commentShape(s, {
      ...comment,
      author: { ...OWNER, via: "Agent Programs", viaApp: 4242 },
    });
    assert.equal(via.user.login, "acme");
    assert.deepEqual(via.performed_via_github_app, {
      id: 4242,
      node_id: appNodeId(4242),
      slug: "agent-programs-b-39u",
      name: "Agent Programs",
      owner: via.user,
      permissions: {},
      events: [],
    });
    assert.equal(commentShape(s, comment).performed_via_github_app, null);
    assert.equal(
      commentShape(s, {
        ...comment,
        author: { ...OWNER, via: "Agent Programs" },
      }).performed_via_github_app,
      null,
    );
    assert.equal(
      issueShape(s, { ...issue, author: { ...OWNER, via: "ci", viaApp: 7 } })
        .performed_via_github_app?.name,
      "ci",
    );
  });

  void it("shapes the fixture comment, an agent's, with its owner", () => {
    const j = commentShape(s, comment);
    assert.equal(j.id, 1);
    assert.equal(j.url, `${API}/issues/comments/1`);
    assert.equal(j.html_url, `${PAGE}/issues/1#issuecomment-1`);
    assert.equal(j.issue_url, `${API}/issues/1`);
    assert.deepEqual(parseNodeId(j.node_id), {
      type: "IssueComment",
      repoId: 1001,
      owner: "acme",
      name: "web",
      key: "1",
    });
    assert.equal(j.user.login, "acme/fixer");
    assert.equal(j.user.type, "Bot");
    assert.deepEqual(j.user.agent_owner, { login: "acme", type: "User" });
    assert.equal(j.created_at, "2026-12-14T12:00:00Z");
    assert.equal(j.updated_at, j.created_at);
    assert.equal(j.reactions.url, `${API}/issues/comments/1/reactions`);
    assert.equal(j.reactions.total_count, 0);
    assert.equal(
      commentShape(s, { ...comment, updatedAt: T0 + 60_000 }).updated_at,
      "2026-12-14T12:01:00Z",
    );
  });
});

void describe("commit people", () => {
  const byLogin = (login: string) =>
    [...ACCOUNTS.values()].find((a) => a.login === login);
  void it("names an account by a noreply address of this host", () => {
    assert.deepEqual(emailLogin("22+Pat@noreply.githost.test", ORIGIN), {
      login: "pat",
      id: 22,
    });
    assert.deepEqual(emailLogin("pat@users.noreply.githost.test", ORIGIN), {
      login: "pat",
      id: undefined,
    });
    assert.deepEqual(emailLogin("pat@githost", ORIGIN), {
      login: "pat",
      id: undefined,
    });
    assert.equal(emailLogin("pat@noreply.elsewhere.test", ORIGIN), undefined);
    assert.equal(emailLogin("pat@example.com", ORIGIN), undefined);
    assert.equal(
      commitPerson(ORIGIN, "22+pat@noreply.githost.test", byLogin)?.login,
      "pat",
    );
  });
  void it("is null for an unknown login, a wrong id or an organization", () => {
    assert.equal(commitPerson(ORIGIN, "nobody@githost", byLogin), null);
    assert.equal(
      commitPerson(ORIGIN, "23+pat@noreply.githost.test", byLogin),
      null,
    );
    assert.equal(
      commitPerson(ORIGIN, "acme@githost", () => ({
        id: 11,
        login: "acme",
        type: "Organization",
      })),
      null,
    );
  });
});
