// lib/search/issue-query.ts: a search's qualifiers as repo's reviews read and merged search take them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { issueQuery, repoQuery } from "../src/lib/search/issue-query.ts";

const involved = { filter: "involved", kind: null, state: "all" } as const;

void test("words go to the titles; nothing typed searches nothing", () => {
  assert.deepEqual(issueQuery("quoted  fields", involved), {
    words: "quoted fields",
    state: "all",
    kind: null,
    filter: "involved",
    author: null,
    assignee: null,
    noAssignee: false,
    requested: null,
    mentions: null,
    commenter: null,
    involves: null,
    labels: [],
    noLabel: false,
    parent: null,
    issueType: null,
    hasParent: undefined,
    typed: undefined,
    subIssues: undefined,
    repo: null,
    owner: null,
    merged: undefined,
    draft: undefined,
    archived: undefined,
    comments: undefined,
    updated: undefined,
    created: undefined,
    closed: undefined,
    mergedAt: undefined,
    ignored: [],
  });
  assert.equal(issueQuery("", involved).words, null);
});

void test("is: and author:@me narrow the read", () => {
  const q = issueQuery("is:open is:pr author:@me parse", involved);
  assert.equal(q.state, "open");
  assert.equal(q.kind, "pull");
  assert.equal(q.filter, "authored");
  assert.equal(q.words, "parse");
  assert.equal(issueQuery("IS:Issue", involved).kind, "issue");
});

void test("is:merged and is:unmerged ask closed pull requests, merged or not", () => {
  const q = issueQuery("is:merged", {
    filter: "all",
    kind: null,
    state: "all",
  });
  assert.equal(q.state, "closed");
  assert.equal(q.kind, "pull");
  assert.equal(q.merged, true);
  assert.equal(issueQuery("is:unmerged", involved).merged, false);
  assert.equal(issueQuery("is:closed", involved).merged, undefined);
});

void test("author:, assignee: and repo: name whom and where; draft: and is:draft narrow pull requests", () => {
  const q = issueQuery(
    "author:Grace assignee:@me repo:acme/kiosk is:draft",
    involved,
  );
  assert.deepEqual(
    [q.author, q.assignee, q.repo, q.draft, q.filter],
    ["Grace", "@me", "acme/kiosk", true, "involved"],
  );
  assert.equal(issueQuery("author:acme/scout", involved).author, "acme/scout");
  assert.equal(issueQuery("draft:false", involved).draft, false);
});

void test("comments: and updated: read GitHub's ranges; a bare date is its whole UTC day", () => {
  const c = (v: string) => issueQuery("comments:" + v, involved).comments;
  assert.deepEqual(c("5"), { min: 5, max: 5 });
  assert.deepEqual(c(">5"), { min: 6, max: null });
  assert.deepEqual(c(">=5"), { min: 5, max: null });
  assert.deepEqual(c("<5"), { min: null, max: 4 });
  assert.deepEqual(c("<=5"), { min: null, max: 5 });
  assert.deepEqual(c("2..7"), { min: 2, max: 7 });
  assert.deepEqual(c("*..7"), { min: null, max: 7 });
  const day = Date.parse("2026-12-01T00:00:00Z");
  const u = (v: string) => issueQuery("updated:" + v, involved).updated;
  assert.deepEqual(u("2026-12-01"), { min: day, max: day + 86_400_000 - 1 });
  assert.deepEqual(u(">2026-12-01"), { min: day + 86_400_000, max: null });
  assert.deepEqual(u("<2026-12-01"), { min: null, max: day - 1 });
  assert.deepEqual(u("2026-12-01..2026-12-02"), {
    min: day,
    max: day + 2 * 86_400_000 - 1,
  });
  assert.deepEqual(u("2026-12-01T12:00:00Z"), {
    min: day + 43_200_000,
    max: day + 43_200_000,
  });
});

void test("a value that doesn't read is ignored, as typed, never guessed", () => {
  const q = issueQuery(
    "comments:lots comments:7..2 comments:<0 updated:yesterday updated:*..* draft:maybe repo:kiosk author:-x",
    involved,
  );
  assert.deepEqual(q.ignored, [
    "comments:lots",
    "comments:7..2",
    "comments:<0",
    "updated:yesterday",
    "updated:*..*",
    "draft:maybe",
    "repo:kiosk",
    "author:-x",
  ]);
  assert.deepEqual(
    [q.comments, q.updated, q.draft, q.repo, q.author],
    [undefined, undefined, undefined, null, null],
  );
});

void test("review-requested:, mentions:, commenter:, involves: and no:assignee name who an item involves", () => {
  const q = issueQuery(
    "review-requested:@me mentions:grace commenter:mona/scout involves:Linus no:assignee",
    { filter: "all", kind: null, state: "all" },
  );
  assert.deepEqual(
    [q.requested, q.mentions, q.commenter, q.involves, q.noAssignee],
    ["@me", "grace", "mona/scout", "Linus", true],
  );
  // involves:@me is the qualifier, not the page's own filter.
  assert.equal(
    issueQuery("involves:@me", { filter: "all", kind: null, state: "all" })
      .filter,
    "all",
  );
  assert.deepEqual(issueQuery("mentions:-x no:milestone", involved).ignored, [
    "mentions:-x",
    "no:milestone",
  ]);
});

void test("label: is a name, quoted with spaces, or any of several; each one more the item must carry", () => {
  const q = issueQuery(
    'label:bug label:"good first issue",Docs fix no:label',
    involved,
  );
  assert.deepEqual(q.labels, [["bug"], ["good first issue", "Docs"]]);
  assert.equal(q.noLabel, true);
  assert.equal(q.words, "fix");
  // A blank name doesn't read, and past ten the rest are searched without.
  assert.deepEqual(issueQuery("label:a,,b", involved).ignored, ["label:a,,b"]);
  const many = issueQuery(
    Array.from({ length: 11 }, (_, i) => "label:l" + String(i)).join(" "),
    involved,
  );
  assert.equal(many.labels.length, 10);
  assert.deepEqual(many.ignored, ["label:l10"]);
});

void test("type: with any other name is an issue type, and parent-issue: names its parent and repo:", () => {
  const q = issueQuery("type:Bug parent-issue:octo/app#12 crash", involved);
  assert.deepEqual(
    [q.issueType, q.kind, q.parent, q.repo, q.words, q.ignored],
    ["Bug", "issue", { repo: "octo/app", number: 12 }, "octo/app", "crash", []],
  );
  // An issue type and is:pr can't both hold; a parent needs its repository.
  assert.deepEqual(issueQuery("is:pr type:Bug", involved).ignored, [
    "type:Bug",
  ]);
  assert.deepEqual(issueQuery("parent-issue:12", involved).ignored, [
    "parent-issue:12",
  ]);
});

void test("has: and no: parent-issue, type and sub-issues narrow to issues", () => {
  const q = issueQuery("no:parent-issue has:sub-issues no:type", involved);
  assert.deepEqual(
    [q.hasParent, q.subIssues, q.typed, q.kind, q.ignored],
    [false, true, false, "issue", []],
  );
  const r = issueQuery("has:parent-issue no:sub-issues has:type", involved);
  assert.deepEqual([r.hasParent, r.subIssues, r.typed], [true, false, true]);
  assert.deepEqual(
    [
      issueQuery("", involved).hasParent,
      issueQuery("has:milestone", involved).ignored,
    ],
    [undefined, ["has:milestone"]],
  );
});

void test("other qualifiers are searched without, as typed", () => {
  const q = issueQuery("milestone:v1 quoted", involved);
  assert.deepEqual(q.ignored, ["milestone:v1"]);
  assert.equal(q.words, "quoted");
  assert.equal(q.filter, "involved");
});

void test("gh's state: and type: are is:'s, and a second value for what takes one is ignored", () => {
  const q = issueQuery("type:pr state:open is:open", involved);
  assert.deepEqual([q.kind, q.state, q.ignored], ["pull", "open", []]);
  const two = issueQuery(
    "author:grace author:linus is:issue is:merged type:issue",
    involved,
  );
  assert.deepEqual(
    [two.author, two.kind, two.merged, two.ignored],
    ["grace", "issue", undefined, ["author:linus", "is:merged"]],
  );
  assert.deepEqual(repoQuery("csv org:a user:b").ignored, ["user:b"]);
});

void test("created:, closed: and merged: are date ranges, as updated: is", () => {
  const q = issueQuery(
    "created:>=2026-12-01 closed:2026-12-10 merged:<2026-12-02 is:merged",
    involved,
  );
  const day = (d: string): number => Date.parse(d + "T00:00:00Z");
  assert.deepEqual(q.created, { min: day("2026-12-01"), max: null });
  assert.deepEqual(q.closed, {
    min: day("2026-12-10"),
    max: day("2026-12-11") - 1,
  });
  assert.deepEqual(q.mergedAt, { min: null, max: day("2026-12-02") - 1 });
  // is:merged stays whether it merged; merged: when.
  assert.equal(q.merged, true);
  assert.deepEqual(issueQuery("created:soon", involved).ignored, [
    "created:soon",
  ]);
});

void test("a repository search takes in:, org:, user:, pushed: and sort:updated, and says what it ignored", () => {
  assert.deepEqual(repoQuery("csv  toolkit"), {
    words: "csv toolkit",
    in: undefined,
    owner: null,
    pushed: undefined,
    sort: undefined,
    ignored: [],
  });
  const q = repoQuery(
    "csv in:NAME org:Acceptance pushed:>=2026-01-02 stars:>5",
  );
  assert.equal(q.words, "csv");
  assert.equal(q.in, "name");
  assert.equal(q.owner, "Acceptance");
  assert.deepEqual(q.pushed, {
    min: Date.parse("2026-01-02T00:00:00Z"),
    max: null,
  });
  assert.deepEqual(q.ignored, ["stars:>5"]);
  assert.equal(repoQuery("in:description").in, "description");
  assert.equal(repoQuery("in:name,description").in, undefined);
  assert.equal(repoQuery("user:mona").owner, "mona");
  assert.equal(repoQuery("csv sort:updated").sort, "updated");
  assert.equal(repoQuery("csv sort:updated-desc").words, "csv");
  assert.deepEqual(
    repoQuery("in:readme org:-bad pushed:soon sort:stars").ignored,
    ["in:readme", "org:-bad", "pushed:soon", "sort:stars"],
  );
});

void test("user: and org: name the account owning the repository, one of them", () => {
  const q = issueQuery("crash user:Geo", involved);
  assert.deepEqual([q.owner, q.words, q.ignored], ["Geo", "crash", []]);
  assert.equal(issueQuery("org:acme", involved).owner, "acme");
  // One owner: a second, different one can't also apply.
  assert.deepEqual(issueQuery("user:geo org:acme", involved).ignored, [
    "org:acme",
  ]);
  assert.deepEqual(issueQuery("user:a/b", involved).ignored, ["user:a/b"]);
});

void test("gh's parentheses around what was typed aren't words; one typed in a word or in quotes is", () => {
  const q = issueQuery(
    "( author:geo/bot ) repo:geo/x state:open type:issue",
    involved,
  );
  assert.equal(q.words, null);
  assert.equal(q.author, "geo/bot");
  assert.equal(issueQuery("( one two ) is:pr", involved).words, "one two");
  assert.equal(issueQuery('f() "("', involved).words, 'f() "("');
  assert.equal(repoQuery("( tool ) org:geo").words, "tool");
});
