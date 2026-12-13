// Involvement search (S3, src/search/involve.ts): the Repo DO's snapshot of an item and its open
// items' backfill; the notify consumer sending snapshots to the people involved and their agents'
// owners; each Inbox DO's rows and queries; GET /search/issues without repo: for @me and own agents.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import { type Env, repoStub, tenantStub } from "../src/env";
import { actorOf, emit, type QueueBody } from "../src/events/emit";
import { inboxStub, notifyConsumer } from "../src/events/notify";
import type { Repo } from "../src/repo";
import {
  ALL,
  BACKFILL_PAGE,
  INVOLVE_STEP_MS,
  type Involved,
  involveBackfill,
  involvedOf,
  itemOf,
  peopleOf,
} from "../src/search/involve";

const e = env as unknown as Env;
const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};

function issue(
  sql: SqlStorage,
  n: number,
  title: string,
  o: { author?: string; state?: string; pull?: boolean; body?: string } = {},
) {
  sql.exec(
    "INSERT INTO issues (number, pull, title, body, author, author_kind, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'human', ?, ?, ?)",
    n,
    o.pull ? 1 : 0,
    title,
    o.body ?? "",
    o.author ?? "ann",
    o.state ?? "open",
    n,
    n,
  );
}

const item = (
  n: number,
  title: string,
  o: Partial<Involved> = {},
): Involved => ({
  number: n,
  pull: 0,
  title,
  author: "ann",
  author_kind: "human",
  author_id: null,
  author_owner: null,
  state: "open",
  state_reason: null,
  merged: 0,
  draft: 0,
  labels: [],
  assignees: [],
  comments: 0,
  created_at: n,
  updated_at: n,
  closed_at: null,
  merged_at: null,
  reviewers: [],
  commenters: [],
  mentions: [],
  ...o,
});

describe("the Repo DO's snapshots", () => {
  it("names the author, assignees, requested reviewers (not teams), commenters and everyone mentioned", async () => {
    await runInDurableObject(
      repoStub(e, "acceptance/si-snap"),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        issue(sql, 1, "Tabs crash the parser");
        issue(sql, 2, "Fix tabs", { author: "bob", pull: true });
        issue(sql, 3, "Old", { state: "closed" });
        issue(sql, 4, "By an agent", { state: "closed" });
        sql.exec(
          "UPDATE issues SET author = 'b7', author_kind = 'agent', author_id = 7, author_owner = 'ines' WHERE number = 4",
        );
        expect(involvedOf(sql, [4])[0]).toMatchObject({
          author: "b7",
          author_kind: "agent",
          author_id: 7,
          author_owner: "ines",
        });
        sql.exec(
          "INSERT INTO issue_assignees (issue, login, kind) VALUES (1, 'cat', 'human')",
        );
        sql.exec(
          "INSERT INTO comments (review, author, author_kind, body, revision, at) VALUES (1, 'dan', 'human', 'me too', 0, 0)",
        );
        sql.exec("INSERT INTO issue_mentions (issue, login) VALUES (1, 'eve')");
        sql.exec(
          "INSERT INTO pull_reviewers (pull, login, kind) VALUES (2, 'ann', 'human'), (2, 'acme/docs', 'team')",
        );
        const [one, two] = involvedOf(sql, [1, 2]);
        assert(one, "issue 1 not involved");
        expect(one).toMatchObject({
          number: 1,
          author: "ann",
          assignees: ["cat"],
          commenters: ["dan"],
          mentions: ["eve"],
          state: "open",
          comments: 1,
        });
        expect(one).not.toHaveProperty("body");
        expect(peopleOf(one)).toEqual(["ann", "cat", "dan", "eve"]);
        expect(two).toMatchObject({ pull: 1, reviewers: ["ann"] });
        expect(
          itemOf({
            type: "issues",
            notify: { subject: { type: "Issue", number: 7 } },
          }),
        ).toBe(7);
        expect(
          itemOf({
            type: "workflow_run",
            notify: { subject: { type: "CheckSuite" } },
          }),
        ).toBeNull();
        // The backfill sends open items only, a page at a time, and ends at ALL.
        sql.exec(
          "UPDATE meta SET v = '0' WHERE k = 'involve_backfill_through'",
        );
        const page = involveBackfill(sql)!;
        expect(page.items.map((i) => i.number)).toEqual([1, 2]);
        expect(page.through).toBe(2 < BACKFILL_PAGE ? ALL : 2);
      },
    );
  });

  it("records an issue's mentions as they're written", async () => {
    const a = (await (
      await SELF.fetch("http://h/acceptance/agents", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ name: "si-w" }),
      })
    ).json()) as { token: string };
    expect(
      (
        await SELF.fetch("http://h/acceptance/repos", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ name: "si-ment", writers: ["si-w"] }),
        })
      ).status,
    ).toBe(201);
    const as = {
      authorization: `Bearer ${a.token}`,
      "content-type": "application/json",
    };
    const made = await SELF.fetch(
      "http://h/api/v3/repos/acceptance/si-ment/issues",
      {
        method: "POST",
        headers: as,
        body: JSON.stringify({ title: "Hello", body: "cc @si-zed" }),
      },
    );
    expect(made.status).toBe(201);
    await runInDurableObject(
      repoStub(e, "acceptance/si-ment"),
      (_: Repo, state) => {
        expect(involvedOf(state.storage.sql, [1])[0]).toMatchObject({
          author: "si-w",
          mentions: ["si-zed"],
        });
      },
    );
  });

  it("go out only when the index would see a change: a comment alone sends none; updated_at alone, once an hour", async () => {
    const a = (await (
      await SELF.fetch("http://h/acceptance/agents", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ name: "si-qw" }),
      })
    ).json()) as { token: string };
    expect(
      (
        await SELF.fetch("http://h/acceptance/repos", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ name: "si-quiet", writers: ["si-qw"] }),
        })
      ).status,
    ).toBe(201);
    const as = {
      authorization: `Bearer ${a.token}`,
      "content-type": "application/json",
    };
    expect(
      (
        await SELF.fetch("http://h/api/v3/repos/acceptance/si-quiet/issues", {
          method: "POST",
          headers: as,
          body: JSON.stringify({ title: "Quiet" }),
        })
      ).status,
    ).toBe(201);
    await runInDurableObject(
      repoStub(e, "acceptance/si-quiet"),
      async (instance: Repo, state) => {
        const sql = state.storage.sql;
        // The DO's own outbox (repo.ts wiring), sending to a queue the test reads.
        const sent: QueueBody[] = [];
        const h = (instance as unknown as { outbox: { h: { queue: unknown } } })
          .outbox.h;
        const real = h.queue;
        h.queue = {
          sendBatch: async (xs: { body: QueueBody }[]) =>
            void sent.push(...xs.map((x) => x.body)),
        };
        const ev = (type: string) =>
          emit(sql, {
            type,
            action: "created",
            actor: actorOf("si-qw", "agent"),
            payload: {},
            notify: {
              subject: { type: "Issue", number: 1, title: "Quiet", url: "/x" },
              participants: [],
            },
          } as never);
        const round = async (...types: string[]) => {
          sent.length = 0;
          for (const t of types) ev(t);
          await (
            instance as unknown as { outbox: { flush(): Promise<void> } }
          ).outbox.flush();
          return sent
            .filter((b) => b.type !== "githost.state")
            .map((b) =>
              (b as { involved?: Involved }).involved
                ? (b as { involved: Involved }).involved.number
                : null,
            );
        };
        const at = Number(
          sql
            .exec<{ u: number }>(
              "SELECT updated_at AS u FROM issues WHERE number = 1",
            )
            .one().u,
        );
        const comment = (who: string, dt: number) => {
          sql.exec(
            "INSERT INTO comments (review, author, author_kind, body, revision, at) VALUES (1, ?, 'agent', 'x', 0, ?)",
            who,
            at + dt,
          );
          sql.exec(
            "UPDATE issues SET updated_at = ? WHERE number = 1",
            at + dt,
          );
        };
        try {
          // The opening event sent it. The author's first comment makes a commenter (a change); the
          // next changes only updated_at and the count, and sends nothing.
          comment("si-qw", 500);
          expect(await round("issue_comment")).toEqual([1]);
          comment("si-qw", 1000);
          expect(await round("issue_comment")).toEqual([null]);
          // A new commenter is a change; so is a new title. Two events in a batch: the first carries it.
          comment("si-other", 2000);
          expect(await round("issue_comment", "issue_comment")).toEqual([
            1,
            null,
          ]);
          sql.exec("UPDATE issues SET title = 'Loud' WHERE number = 1");
          expect(await round("issues")).toEqual([1]);
          // updated_at alone: under an hour since the last snapshot sends nothing, an hour sends it.
          comment("si-qw", 2000 + INVOLVE_STEP_MS - 1);
          expect(await round("issue_comment")).toEqual([null]);
          comment("si-qw", 2000 + INVOLVE_STEP_MS);
          expect(await round("issue_comment")).toEqual([1]);
          // A send that fails records nothing: the next event carries it.
          sql.exec("UPDATE issues SET title = 'Again' WHERE number = 1");
          h.queue = {
            sendBatch: async () => {
              throw new Error("down");
            },
          };
          ev("issues");
          await (
            instance as unknown as { outbox: { flush(): Promise<void> } }
          ).outbox.flush();
          h.queue = {
            sendBatch: async (xs: { body: QueueBody }[]) =>
              void sent.push(...xs.map((x) => x.body)),
          };
          expect(await round("issues")).toEqual([1, null]);
        } finally {
          h.queue = real;
        }
      },
    );
  });
});

describe("the notify consumer", () => {
  it("sends the snapshot to everyone involved (the actor too) and to their agents' owners, with notifications merged", async () => {
    await e.DB_ACCOUNTS.prepare(
      "INSERT OR REPLACE INTO accounts (id, login_lc, login, type, owner, created_at) VALUES (990001, 'si-bot', 'si-bot', 'Bot', 'si-owner', 0)",
    ).run();
    const out: { login: string; reason?: string; involved?: Involved }[] = [];
    const fake = {
      ...e,
      TENANT: {
        idFromName: () => "t",
        get: () => ({
          readersOf: async (xs: { repo: string; logins: string[] }[]) =>
            Object.fromEntries(xs.map((x) => [x.repo, x.logins])),
        }),
      },
      NOTIFY_DELIVER: {
        sendBatch: async (xs: { body: (typeof out)[number] }[]) =>
          void out.push(...xs.map((x) => x.body)),
      },
    } as unknown as Env;
    const it1 = item(1, "Tabs", { commenters: ["bob", "si-bot"] });
    const ev = {
      seq: 1,
      id: "si:1",
      repo: { id: 1, full_name: "acceptance/si", visibility: "private" },
      type: "issue_comment",
      action: "created",
      actor: { id: 0, login: "bob", type: "User" },
      at: new Date().toISOString(),
      payload: {},
      notify: {
        subject: { type: "Issue", number: 1, title: "Tabs", url: "/x" },
        participants: [{ login: "ann", reason: "author" }],
      },
      involved: it1,
    } as unknown as QueueBody;
    const m = {
      id: "m",
      timestamp: new Date(),
      body: ev,
      attempts: 1,
      ack() {},
      retry() {},
    };
    await notifyConsumer(
      {
        queue: "githost-notify",
        messages: [m],
        ackAll() {},
        retryAll() {},
      } as unknown as MessageBatch<QueueBody>,
      fake,
    );
    expect(
      out.map((d) => [d.login, d.reason ?? null, d.involved?.number ?? null]),
    ).toEqual([
      ["ann", "author", 1],
      ["bob", null, 1],
      ["si-bot", null, 1],
      ["si-owner", null, 1],
    ]);
  });
});

describe("the notify consumer, decision events", () => {
  it("a delegated decision about a pull request reaches the delegate with reason 'delegated', snapshot alongside", async () => {
    const out: { login: string; reason?: string; involved?: Involved }[] = [];
    const retried: unknown[] = [];
    const fake = {
      ...e,
      // The Tenant's readersOf: readers per repository, adding up over a batch's events (the real one does, below).
      TENANT: {
        idFromName: () => "t",
        get: () => ({
          readersOf: async (xs: { repo: string; logins: string[] }[]) => {
            const r: Record<string, string[]> = {};
            for (const x of xs)
              r[x.repo] = [...new Set([...(r[x.repo] ?? []), ...x.logins])];
            return r;
          },
        }),
      },
      NOTIFY_DELIVER: {
        sendBatch: async (xs: { body: (typeof out)[number] }[]) =>
          void out.push(...xs.map((x) => x.body)),
      },
    } as unknown as Env;
    const base = {
      repo: { id: 2, full_name: "acceptance/dl", visibility: "private" },
      type: "decision",
      actor: { id: 0, login: "lee", type: "User" },
      at: new Date().toISOString(),
    };
    const evs = [
      {
        ...base,
        seq: 1,
        id: "dl:1",
        action: "delegated",
        payload: { action: "delegated" },
        notify: {
          subject: { type: "PullRequest", number: 4, title: "PR f1" },
          participants: [{ login: "kim", reason: "delegated" }],
        },
        involved: item(4, "PR f1", { pull: 1, author: "bot1" }),
      },
      // A run approval's subject is a check suite: no snapshot.
      {
        ...base,
        seq: 2,
        id: "dl:2",
        action: "delegated",
        payload: {},
        notify: {
          subject: { type: "CheckSuite", title: "run 9", url: "/x" },
          participants: [{ login: "kim", reason: "delegated" }],
        },
      },
    ];
    const msgs = evs.map((body, i) => ({
      id: `m${i}`,
      timestamp: new Date(),
      body,
      attempts: 1,
      ack() {},
      retry(o: unknown) {
        retried.push(o);
      },
    }));
    await notifyConsumer(
      {
        queue: "githost-notify",
        messages: msgs,
        ackAll() {},
        retryAll() {},
      } as unknown as MessageBatch<QueueBody>,
      fake,
    );
    expect(retried).toEqual([]);
    expect(
      out.map((d) => [d.login, d.reason ?? null, d.involved?.number ?? null]),
    ).toEqual([
      ["kim", "delegated", 4],
      ["bot1", null, 4],
      ["kim", "delegated", null],
    ]);
  });
});

describe("the Tenant's readersOf", () => {
  it("adds up a repository's readers over a batch's events, never keeps the last event's alone", async () => {
    const ix = tenantStub(e, 990_301);
    await runInDurableObject(
      ix,
      (_i, st) =>
        void st.storage.sql.exec(
          "INSERT OR REPLACE INTO repos (id, repo, owner, visibility, seen_seq, created_at) VALUES (990301, 'si-rd', 'acceptance', 'public', 99, 1)",
        ),
    );
    const r = (await ix.readersOf([
      { repo: "si-rd", logins: ["kim"] },
      { repo: "si-rd", logins: ["bot1"] },
    ])) as Record<string, string[]>;
    expect(r["si-rd"]?.sort()).toEqual(["bot1", "kim"]);
  });
});

describe("the Inbox DO and GET /search/issues without repo:", () => {
  it("answers @me and the caller's own agents from its rows, in readable repositories only", async () => {
    const mk = async (name: string) =>
      (
        (await (
          await SELF.fetch("http://h/acceptance/agents", {
            method: "POST",
            headers: ADMIN,
            body: JSON.stringify({ name }),
          })
        ).json()) as { token: string }
      ).token;
    const tok = await mk("si-u");
    await mk("si-other");
    for (const [name, writers] of [
      ["si-api", ["si-u"]],
      ["si-secret", ["si-other"]],
    ] as const)
      expect(
        (
          await SELF.fetch("http://h/acceptance/repos", {
            method: "POST",
            headers: ADMIN,
            body: JSON.stringify({ name, writers }),
          })
        ).status,
      ).toBe(201);
    await e.DB_ACCOUNTS.prepare(
      "INSERT OR REPLACE INTO accounts (id, login_lc, login, type, owner, created_at) VALUES (990002, 'si-ubot', 'si-ubot', 'Bot', 'si-u', 0)",
    ).run();
    const repo = (name: string, id: number) => ({
      id,
      full_name: `acceptance/${name}`,
      visibility: "private" as const,
    });
    const inbox = inboxStub(e, "si-u");
    const send = (event: string, r: ReturnType<typeof repo>, it: Involved) =>
      inbox.deliver({
        login: "si-u",
        event,
        repo: r,
        subject: {
          type: "Issue",
          number: it.number,
          title: it.title,
          url: "/x",
        },
        involved: it,
        at: Date.now(),
      });
    expect(
      await send(
        "e1",
        repo("si-api", 101),
        item(1, "Quokka sighting", {
          author: "si-u",
          labels: [{ name: "bug", color: "f00" }],
        }),
      ),
    ).toBe(true);
    await send(
      "e2",
      repo("si-api", 101),
      item(2, "Bot work", {
        author: "si-ubot",
        author_kind: "agent",
        author_id: 990002,
        author_owner: "si-u",
        author_owner_type: "User",
        state: "closed",
      }),
    );
    await send(
      "e3",
      repo("si-secret", 102),
      item(1, "Quokka secret", { author: "si-u" }),
    );
    // An older snapshot never replaces a newer one.
    await send(
      "e4",
      repo("si-api", 101),
      item(1, "Stale title", { author: "si-u", updated_at: 0 }),
    );

    const get = (q: string, t: string | null = tok) =>
      SELF.fetch(`http://h/api/v3/search/issues?q=${encodeURIComponent(q)}`, {
        headers: t ? { authorization: `Bearer ${t}` } : {},
      });
    const titles = async (q: string) => {
      const r = await get(q);
      expect(r.status, `${q}: ${r.status}`).toBe(200);
      return (
        (await r.json()) as {
          items: { title: string; repository: { full_name: string } }[];
        }
      ).items.map((i) => i.title);
    };
    // The readable list is the caller's Tenant's, fed by the index queue: it may lag the repository's creation.
    for (
      let t = Date.now();
      Date.now() - t < 20_000;
      await new Promise((r) => setTimeout(r, 200))
    )
      if ((await titles("involves:@me")).length) break;
    expect(await titles("involves:@me")).toEqual(["Quokka sighting"]);
    expect(await titles("quokka author:@me is:open label:bug")).toEqual([
      "Quokka sighting",
    ]);
    expect(await titles("zebra involves:@me")).toEqual([]);
    expect(await titles("author:si-ubot")).toEqual(["Bot work"]);
    expect(await titles("author:si-ubot is:open")).toEqual([]);
    // The agent's item names its owner, as issues do; a person's has no agent_owner.
    const users = (
      (await (await get("author:si-ubot")).json()) as {
        items: { user: Record<string, unknown> }[];
      }
    ).items.map((i) => i.user);
    expect(users).toMatchObject([
      {
        login: "si-ubot",
        type: "Bot",
        agent_owner: { login: "si-u", type: "User" },
      },
    ]);
    const [mineItem] = (
      (await (await get("involves:@me author:@me")).json()) as {
        items: { user: Record<string, unknown> }[];
      }
    ).items;
    assert(mineItem, "involves:@me author:@me found nothing");
    const mine = mineItem.user;
    expect([mine.type, "agent_owner" in mine]).toEqual(["User", false]);
    // Someone else's login, no person at all, or no credential.
    for (const q of ["author:si-other", "quokka"]) {
      const r = await get(q);
      expect(r.status, q).toBe(422);
      expect(
        ((await r.json()) as { errors: { message: string }[] }).errors[0]
          ?.message,
      ).toContain("involves:@me");
    }
    expect((await get("involves:@me", null)).status).toBe(401);
  });
});
