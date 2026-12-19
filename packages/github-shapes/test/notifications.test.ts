import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deliveryShape,
  doneWords,
  muteShape,
  notificationSummary,
  changeWords,
  repoSubscriptionShape,
  thingOf,
  thingShape,
  threadShape,
  threadSubscriptionShape,
  watchShape,
  type ThreadFacts,
  subjectLinks,
  deliveryShape,
} from "../src/notifications.ts";
import { repoMinimalShape, repoNamedShape } from "../src/repos.ts";
import type { Account } from "../src/users.ts";

const ORIGIN = "https://githost.test";
const people = new Map<number, Account>([
  [7, { id: 7, login: "octo", type: "User" }],
  [8, { id: 8, login: "ana", type: "User" }],
  [9, { id: 9, login: "bo", type: "User" }],
]);
const lookup = (id: number): Account | undefined => people.get(id);
const owner: Account = { id: 7, login: "octo", type: "User" };
const repository = repoMinimalShape(
  { repoId: 42, name: "cat", visibility: "private" },
  { origin: ORIGIN, owner, cloneUrl: ORIGIN + "/octo/cat.git" },
);

const thread: ThreadFacts = {
  threadId: 3,
  subject: {
    type: "Issue",
    title: "Purrs too loud",
    url: "/repos/42/issues/1",
  },
  reason: "mention",
  unread: true,
  updatedAt: Date.UTC(2026, 0, 2, 3, 4, 5, 678),
  lastReadAt: null,
  actor: { accountId: 8, kind: "User", ownerId: null },
  retiredMentionId: null,
  watch: null,
  change: {
    by: [8, 9],
    items: [{ kind: "mentioned" }, { kind: "comments", count: 3 }],
  },
  text: null,
};

void describe("a watch's answer", () => {
  void it("says what happened, who did it, and what they had asked", () => {
    const c = {
      kind: "done",
      what: "finished: failure",
      how: "started",
      askedAt: Date.UTC(2026, 11, 15, 22, 10, 9),
      why: "If green, merge #3.",
    } as const;
    const asked =
      'You asked at 2026-12-15 22:10 UTC, and your reason was: "If green, merge #3."';
    assert.equal(
      doneWords(c, ["bo"]),
      "finished: failure, started by bo. " + asked,
    );
    assert.equal(doneWords(c, []), "finished: failure. " + asked);
    assert.equal(
      doneWords({ ...c, what: "merged", how: "" }, ["bo"]),
      "merged by bo. " + asked,
    );
  });

  void it("reads the one thing named, and names it back the same way", () => {
    const sha = "A".repeat(40);
    assert.equal(thingOf({ paths: ["a"] }), undefined);
    for (const [given, thing] of [
      [{ run: 41 }, "run/41"],
      [{ commit: sha.toLowerCase() }, "commit/" + sha.toLowerCase()],
      [{ issue: 12 }, "issue/12"],
      [{ pull_request: 7 }, "pull/7"],
    ] as const) {
      assert.deepEqual(thingOf(given), { thing });
      assert.deepEqual(thingShape(thing), given);
    }
    assert.deepEqual(thingOf({ commit: sha }), {
      thing: "commit/" + sha.toLowerCase(),
    });
    for (const bad of [
      { run: 41, issue: 2 },
      { run: "41" },
      { issue: 0 },
      { commit: "abc1234" },
      { issue: 1, ref: "dev" },
    ])
      assert.equal("wrong" in (thingOf(bad) ?? {}), true, JSON.stringify(bad));
  });
});

void describe("threads", () => {
  void it("answers the gateway's thread fields, with the subject's API url and its page", () => {
    const t = threadShape(thread, {
      origin: ORIGIN,
      repository,
      fullName: "octo/cat",
      people: lookup,
    });
    assert.equal(t.id, "3");
    assert.equal(t.repository?.full_name, "octo/cat");
    assert.deepEqual(t.subject, {
      title: "Purrs too loud",
      url: ORIGIN + "/api/v3/repos/octo/cat/issues/1",
      html_url: ORIGIN + "/octo/cat/issues/1",
      latest_comment_url: null,
      type: "Issue",
    });
    assert.equal(t.updated_at, "2026-01-02T03:04:05Z");
    assert.equal(t.last_read_at, null);
    assert.equal(t.url, ORIGIN + "/api/v3/notifications/threads/3");
    assert.equal(t.subscription_url, t.url + "/subscription");
    assert.deepEqual(t.actor, { login: "ana", type: "User" });
    assert.equal(t.summary, "You were mentioned · 3 new comments from ana, bo");
    assert.equal("message" in t, false);
    assert.equal("watch" in t, false);
    assert.equal("retired_mention" in t, false);
  });
  void it("says a program a person sent a message through, beside them: in the thread's actor and the line's from (githost#112)", () => {
    const message: ThreadFacts = {
      ...thread,
      subject: { type: "Message", title: "Keep the sandbox.", url: "/ana" },
      reason: "message",
      actor: {
        accountId: 8,
        kind: "User",
        ownerId: null,
        via: "agent-programs",
      },
      change: null,
      text: "Keep the sandbox.",
    };
    const t = threadShape(message, {
      origin: ORIGIN,
      repository: null,
      fullName: null,
      people: lookup,
    });
    assert.deepEqual(t.actor, {
      login: "ana",
      type: "User",
      via: "agent-programs",
    });
    const line = (via: string | undefined) =>
      deliveryShape(
        {
          deliveryId: "d1",
          more: 0,
          threads: [
            {
              ...message,
              actor: {
                accountId: 8,
                kind: "User",
                ownerId: null,
                ...(via === undefined ? {} : { via }),
              },
              repo: null,
              change: null,
              reach: null,
              relation: "person",
            },
          ],
        },
        { origin: ORIGIN, repository: () => undefined, people: lookup },
      )?.lines[0];
    assert.deepEqual(line("agent-programs")?.from, {
      login: "ana",
      kind: "user",
      via: "agent-programs",
      your_person: true,
    });
    assert.deepEqual(line(undefined)?.from, {
      login: "ana",
      kind: "user",
      your_person: true,
    });
  });
  void it("answers a build's thread with no API url, as GitHub answers a CheckSuite's", () => {
    const t = threadShape(
      {
        ...thread,
        subject: {
          type: "CheckSuite",
          title: "CI workflow run failed for main branch",
          url: "/repos/42/actions/runs/5",
        },
        reason: "ci_activity",
      },
      { origin: ORIGIN, repository, fullName: "octo/cat", people: lookup },
    );
    assert.deepEqual(t.subject, {
      title: "CI workflow run failed for main branch",
      url: null,
      html_url: ORIGIN + "/octo/cat/actions/runs/5",
      latest_comment_url: null,
      type: "CheckSuite",
    });
  });
  void it("links each subject's API resource by the repository's name now, or none where GitHub has none", () => {
    const links = (
      type: string,
      stored: string,
      full: string | null = "octo/cat",
    ) => subjectLinks(ORIGIN, full, type, stored);
    assert.deepEqual(links("PullRequest", "/repos/42/pulls/7"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/pulls/7",
      html_url: ORIGIN + "/octo/cat/pull/7",
    });
    assert.deepEqual(links("PullRequest", "/repos/42/pull/7"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/pulls/7",
      html_url: ORIGIN + "/octo/cat/pull/7",
    });
    assert.deepEqual(links("Commit", "/repos/42/commits/abc123"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/commits/abc123",
      html_url: ORIGIN + "/octo/cat/commit/abc123",
    });
    assert.deepEqual(links("Commit", "/repos/42/compare/a1...b2"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/compare/a1...b2",
      html_url: ORIGIN + "/octo/cat/compare/a1...b2",
    });
    // An overlap and an issue file have a page and no API resource.
    assert.deepEqual(links("Commit", "/repos/42/overlaps?ref=feature"), {
      url: null,
      html_url: ORIGIN + "/octo/cat/overlaps?ref=feature",
    });
    // An issue file is the issue: by its number when it has one, else at its path under Issues.
    assert.deepEqual(
      links("File", "/repos/42/record/file?path=issues%2Fa.md"),
      {
        url: null,
        html_url: ORIGIN + "/octo/cat/issues/a.md",
      },
    );
    assert.deepEqual(
      subjectLinks(
        ORIGIN,
        "octo/cat",
        "File",
        "/repos/42/record/file?path=issues%2Fa.md",
        396,
      ),
      { url: null, html_url: ORIGIN + "/octo/cat/issues/396" },
    );
    // A repository with no name here has no page: the link is the reader's notifications, never a
    // by-id path nobody can open.
    assert.deepEqual(
      links("File", "/repos/42/record/file?path=issues%2Fa.md", null),
      { url: null, html_url: ORIGIN + "/notifications" },
    );
    assert.deepEqual(links("PullRequest", "/repos/42/pulls/7", null), {
      url: null,
      html_url: ORIGIN + "/notifications",
    });
    // An account notice: its page, on this host or elsewhere.
    assert.deepEqual(links("Message", "/agents/octo/helper", null), {
      url: null,
      html_url: ORIGIN + "/agents/octo/helper",
    });
    assert.deepEqual(links("Session", "https://elsewhere.example/x", null), {
      url: null,
      html_url: "https://elsewhere.example/x",
    });
  });
  void it("leaves out names it wasn't given, and carries a message, a watch and a retired mention", () => {
    const t = threadShape(
      {
        ...thread,
        reason: "watch",
        actor: { accountId: 2 ** 40 + 1, kind: "Bot", ownerId: 7 },
        retiredMentionId: 9,
        watch: {
          watchId: "w-1",
          ref: "refs/heads/main",
          before: "a",
          after: "b",
          paths: ["src/x.ts"],
          total: 1,
        },
        change: null,
        text: "hello",
      },
      { origin: ORIGIN, repository: null, fullName: null, people: lookup },
    );
    assert.equal(t.repository, null);
    assert.equal(t.actor, null);
    assert.equal(t.summary, null);
    assert.deepEqual(t.message, { text: "hello" });
    assert.deepEqual(t.watch, {
      id: "w-1",
      ref: "refs/heads/main",
      before: "a",
      after: "b",
      paths: ["src/x.ts"],
      total: 1,
    });
    assert.deepEqual(t.retired_mention, { login: "bo" });
  });
  void it("says a thread's repository couldn't be checked, and links only to the reader's notifications", () => {
    const t = threadShape(
      {
        ...thread,
        hidden: "unchecked",
        subject: {
          type: thread.subject.type,
          title: "",
          url: "/notifications",
        },
        actor: null,
        change: null,
      },
      { origin: ORIGIN, repository: null, fullName: null, people: lookup },
    );
    assert.equal(t.repository, null);
    assert.equal(t.repository_hidden, "unchecked");
    assert.equal(t.subject.title, "");
    assert.equal(t.subject.url, null);
    assert.equal(t.subject.html_url, ORIGIN + "/notifications");
    const named = threadShape(thread, {
      origin: ORIGIN,
      repository: null,
      fullName: null,
      people: lookup,
    });
    assert.ok(!("repository_hidden" in named));
  });
  void it("names an agent actor with its owner", () => {
    const agents = new Map(people);
    agents.set(2 ** 40 + 1, {
      id: 2 ** 40 + 1,
      login: "octo/helper",
      type: "Bot",
    });
    const t = threadShape(
      {
        ...thread,
        reason: "delegated",
        actor: { accountId: 2 ** 40 + 1, kind: "Bot", ownerId: 7 },
        change: { by: [], items: [{ kind: "state", to: "closed" }] },
      },
      {
        origin: ORIGIN,
        repository,
        fullName: "octo/cat",
        people: (id) => agents.get(id),
      },
    );
    assert.deepEqual(t.actor, {
      login: "octo/helper",
      type: "Bot",
      owner: "octo",
    });
    assert.equal(t.summary, "octo/helper, an agent octo made · closed");
  });
  void it("takes an agent's owner from its name when the Inbox wasn't told one", () => {
    const t = threadShape(
      {
        ...thread,
        reason: "comment",
        actor: { accountId: 2 ** 40 + 1, kind: "Bot", ownerId: null },
      },
      {
        origin: ORIGIN,
        repository,
        fullName: "octo/cat",
        people: (id) =>
          id === 2 ** 40 + 1
            ? {
                id,
                login: "octo/helper",
                type: "Bot",
                owner: { login: "octo", type: "User" },
              }
            : people.get(id),
      },
    );
    assert.deepEqual(t.actor, {
      login: "octo/helper",
      type: "Bot",
      owner: "octo",
    });
  });
});

void describe("the summary", () => {
  void it("names where a reference was written by its number and title, and the other repository by name", () => {
    const ref = (from: "here" | "public", repoId?: number) =>
      changeWords({
        reason: "subscribed",
        repoName: (id) => (id === 9 ? "octo/other" : undefined),
        change: {
          by: [],
          items: [
            {
              kind: "referenced",
              from,
              number: 114,
              title: "Spend",
              words: "*hooks-lead, 2026-12-17.* See `#393`.",
              ...(repoId === undefined ? {} : { repoId }),
            },
          ],
        },
      });
    assert.equal(ref("here"), "mentioned in #114 “Spend”");
    assert.equal(ref("public", 9), "mentioned in octo/other#114 “Spend”");
    assert.equal(
      ref("public", 10),
      "mentioned in another repository's #114 “Spend”",
    );
  });
  void it("says the gateway's words", () => {
    const s = (
      reason: string,
      items: Parameters<typeof notificationSummary>[0]["change"]["items"],
      by: readonly string[] = [],
      shown?: string,
    ) => notificationSummary({ reason, change: { by, items } }, shown);
    assert.equal(
      s("assign", [{ kind: "assigned", on: true }]),
      "Assigned to you",
    );
    assert.equal(
      s("comment", [{ kind: "comments", count: 1 }], ["ana", "bo"]),
      "You commented · 1 new comment from ana",
    );
    assert.equal(
      s("comment", [{ kind: "comments", count: 1 }], ["ana"], "ana"),
      "You commented · 1 new comment",
    );
    assert.equal(
      s("state_change", [{ kind: "state", to: "closed" }]),
      "You closed or reopened it · closed",
    );
    assert.equal(
      s("watch", [
        {
          kind: "range",
          from: "a",
          to: "b",
          paths: ["launch/a.md", "launch/b.md"],
          total: 2,
          globs: ["launch/**"],
        },
      ]),
      "Watching launch/ · 2 files changed",
    );
    assert.equal(
      s("subscribed", [
        {
          kind: "range",
          from: "a",
          to: "b",
          paths: ["src/a.ts", "src/b.ts"],
          total: 2,
        },
      ]),
      "Subscribed · 2 files changed under src/",
    );
    assert.equal(
      s(
        "review_requested",
        [{ kind: "edited", field: "body" }],
        ["a", "b", "c"],
      ),
      "Review requested · description edited from a, b and others",
    );
    assert.equal(s("ci_activity", []), "Ci activity");
    assert.equal(
      s("x", [{ kind: "said", hook: "h", on: null, text: "t".repeat(200) }])
        .length,
      140,
    );
    assert.equal(
      s("hook", [
        {
          kind: "said",
          hook: "triage",
          on: "when ines labeled #12",
          text: "t",
        },
      ]),
      "register.ts's hook triage, when ines labeled #12",
    );
  });
});

void describe("subscriptions and mutes", () => {
  void it("answers a thread's subscription, muted or not", () => {
    assert.deepEqual(threadSubscriptionShape(ORIGIN, 3, undefined), {
      subscribed: true,
      ignored: false,
      reason: null,
      created_at: null,
      url: ORIGIN + "/api/v3/notifications/threads/3/subscription",
      thread_url: ORIGIN + "/api/v3/notifications/threads/3",
    });
    const muted = threadSubscriptionShape(ORIGIN, 3, {
      createdAt: Date.UTC(2026, 0, 1),
    });
    assert.equal(muted.subscribed, false);
    assert.equal(muted.ignored, true);
    assert.equal(muted.created_at, "2026-01-01T00:00:00Z");
  });
  void it("answers a repository's subscription: watched since when, or ignored", () => {
    const watched = repoSubscriptionShape(ORIGIN, "octo/cat", undefined, 0);
    assert.equal(watched.subscribed, true);
    assert.equal(watched.ignored, false);
    assert.equal(watched.created_at, "1970-01-01T00:00:00Z");
    assert.deepEqual(
      repoSubscriptionShape(ORIGIN, "octo/cat", { createdAt: 0 }, null),
      {
        subscribed: false,
        ignored: true,
        reason: null,
        created_at: "1970-01-01T00:00:00Z",
        url: ORIGIN + "/api/v3/repos/octo/cat/subscription",
        repository_url: ORIGIN + "/api/v3/repos/octo/cat",
      },
    );
  });
  void it("answers a mute with its key as the target", () => {
    assert.deepEqual(
      muteShape(
        { kind: "repo", key: "42", label: "octo/cat", createdAt: 0 },
        "octo/cat",
      ),
      {
        kind: "repo",
        target: "42",
        repository: "octo/cat",
        label: "octo/cat",
        created_at: "1970-01-01T00:00:00Z",
      },
    );
  });
});

void describe("watches", () => {
  void it("answers a watch in its repository, with its branch and when it last rang", () => {
    const shaped = repoNamedShape(
      { repoId: 42, name: "cat" },
      { origin: ORIGIN, owner, cloneUrl: ORIGIN + "/octo/cat.git" },
    );
    const w = watchShape(
      ORIGIN,
      {
        watchId: "w 1",
        ref: "refs/heads/main",
        paths: ["src/**"],
        createdAt: 0,
        updatedAt: 0,
        lastRangAt: null,
      },
      { owner: "octo", name: "cat", shaped },
    );
    assert.equal(w.id, "w 1");
    assert.equal(w.url, ORIGIN + "/api/v3/repos/octo/cat/watches/w%201");
    assert.equal(w.repository.full_name, "octo/cat");
    assert.equal("private" in w.repository, false);
    assert.equal(w.branch, "main");
    assert.equal(w.last_rang_at, null);
    assert.equal(
      watchShape(
        ORIGIN,
        {
          ...{
            watchId: "x",
            paths: [],
            createdAt: 0,
            updatedAt: 0,
            lastRangAt: 1,
          },
          ref: null,
        },
        { owner: "o", name: "n", shaped },
      ).branch,
      null,
    );
  });
});

void describe("deliveryShape", () => {
  void it("links a commit's line to its page by the repository's name, not its id", () => {
    const d = deliveryShape(
      {
        deliveryId: "0123456789abcdef",
        more: 0,
        threads: [
          {
            threadId: 1,
            subject: {
              type: "Commit",
              title: "AGENTS.md changed on main (752cf1e)",
              url: "/repos/42/commits/752cf1e0",
            },
            reason: "subscribed",
            unread: true,
            updatedAt: 0,
            lastReadAt: null,
            actor: null,
            retiredMentionId: null,
            watch: null,
            change: null,
            repo: { repoId: 42 },
            reach: null,
            relation: null,
            text: null,
          },
        ],
      },
      {
        origin: ORIGIN,
        repository: (id) => (id === 42 ? "octo/cat" : undefined),
        people: () => undefined,
      },
    );
    assert.equal(
      d?.lines[0]?.subject.url,
      ORIGIN + "/octo/cat/commit/752cf1e0",
    );
  });
});
