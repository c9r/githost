// Retiring an agent (V2-3; src/accounts/retire.ts): the Repo DO's hand-back of one item (pulls/
// store.ts handBack: assignments and review requests move, an authored pull request gains its
// creator as assignee, auto-merge it enabled goes off, a queued entry is left alone, the creator
// hears even when it's the one retiring), and the directory's heirs (a retired agent's nearest
// active ancestor, for mentions). The whole path, with git clients and the queues, is
// tests/api/retire.ts.
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, repoStub } from "../src/env";
import { type Repo, SYSTEM } from "../src/repo";
import { ownersAndAdmins } from "../src/registry-client";
import {
  cascadeOf,
  retireNotice,
  type RetireState,
} from "../src/accounts/retire";

const e = env;
const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
type J = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return {
    status: r.status,
    json: (text !== "" ? JSON.parse(text) : null) as J,
  };
}
const ok = async (
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => {
  const r = await call(method, path, body, headers);
  expect(
    r.status,
    `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`,
  ).toBeLessThan(300);
  return r.json;
};
async function until<T>(
  f: () => Promise<T>,
  done: (v: T) => boolean,
  what: string,
): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (done(v)) return v;
    if (Date.now() - t0 > 15_000)
      throw new Error(`timed out: ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const sha = (c: string) => c.repeat(40);
let k = 0;
const plead = (repo: string) => ({
  repo,
  name: "plead",
  kind: "agent" as const,
  id: 21,
});
const from = { login: "worker", kind: "agent" as const };
/** plead as the Repo DO resolves it: reaching everything (a site administrator), or nothing here. */
const reaches = {
  id: 21,
  login: "plead",
  type: "Bot" as const,
  siteAdmin: true,
  owner: null,
  orgs: {},
  chain: [],
  token: null,
};
const outside = { ...reaches, siteAdmin: false };

/** A repository with: #1 the worker's pull request (auto-merge on), #2 bob's asking the worker to review, #3 an issue assigned to the worker, #4 closed and assigned, #5 the worker's, queued. */
async function seed() {
  const name = `rt${++k}-${Date.now()}`;
  const repo = `acme/${name}`;
  const stub = repoStub(env, repo);
  await stub.initRepo(
    {
      id: 7700 + k,
      owner: "acme",
      ownerType: "Organization",
      name,
      visibility: "private",
      protected: [],
      createdAt: Date.now(),
    },
    repo,
    [],
    SYSTEM,
  );
  await runInDurableObject(stub, (_: Repo, s) => {
    const sql = s.storage.sql;
    const now = Date.now();
    sql.exec(
      "INSERT OR REPLACE INTO refs VALUES ('refs/heads/main', ?, NULL)",
      sha("b"),
    );
    const pull = (n: number, author: string, kind: string) => {
      sql.exec(
        "INSERT INTO issues (number, pull, title, author, author_kind, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?)",
        n,
        `change ${n}`,
        author,
        kind,
        now,
        now,
      );
      sql.exec(
        "INSERT INTO reviews (id, title, target, author, author_kind, state, head, revision, created_at, updated_at, head_ref) VALUES (?, ?, 'refs/heads/main', ?, ?, 'open', ?, 1, ?, ?, ?)",
        n,
        `change ${n}`,
        author,
        kind,
        sha(String(n)),
        now,
        now,
        `refs/heads/f${n}`,
      );
    };
    pull(1, "worker", "agent");
    sql.exec(
      "UPDATE reviews SET auto_merge = ? WHERE id = 1",
      JSON.stringify({
        by: "worker",
        byKind: "agent",
        id: 22,
        admin: false,
        method: "merge",
        title: null,
        message: null,
      }),
    );
    pull(2, "bob", "user");
    sql.exec(
      "INSERT INTO pull_reviewers (pull, login, kind) VALUES (2, 'worker', 'agent'), (2, 'acme/docs', 'team')",
    );
    sql.exec(
      "INSERT INTO issues (number, pull, title, author, author_kind, created_at, updated_at) VALUES (3, 0, 'Tabs', 'bob', 'user', ?, ?)",
      now,
      now,
    );
    sql.exec(
      "INSERT INTO issue_assignees (issue, login, kind) VALUES (3, 'worker', 'agent')",
    );
    sql.exec(
      "INSERT INTO issues (number, pull, title, author, author_kind, state, created_at, updated_at) VALUES (4, 0, 'Old', 'bob', 'user', 'closed', ?, ?)",
      now,
      now,
    );
    sql.exec(
      "INSERT INTO issue_assignees (issue, login, kind) VALUES (4, 'worker', 'agent')",
    );
  });
  return { stub, repo };
}

const q = <T>(stub: ReturnType<typeof repoStub>, f: (sql: SqlStorage) => T) =>
  runInDurableObject(stub, (_: Repo, s) => f(s.storage.sql));
/** A stored issue or pull request event: its columns, its payload's fields, and the notification it carries. */
interface HandedEvent {
  type: string;
  action: string;
  notify: {
    participants: { login: string; reason: string; self: boolean }[];
  } | null;
}
const lastEvents = (stub: ReturnType<typeof repoStub>, n: number) =>
  q(stub, (sql) =>
    sql
      .exec<{
        type: string;
        action: string;
        payload: string;
        notify: string | null;
      }>(
        "SELECT type, action, payload, notify FROM repo_events WHERE type IN ('issues', 'pull_request') ORDER BY seq DESC LIMIT ?",
        n,
      )
      .toArray()
      .reverse()
      .map((r): HandedEvent => ({
        type: r.type,
        action: r.action,
        ...(JSON.parse(r.payload) as object),
        notify:
          r.notify !== null
            ? (JSON.parse(r.notify) as NonNullable<HandedEvent["notify"]>)
            : null,
      })),
  );

describe("handBack (the Repo DO's side of retiring)", () => {
  it("an authored pull request keeps its author, gains the creator, and its auto-merge goes off; the creator hears though it acts", async () => {
    const { stub, repo } = await seed();
    const r = (await stub.handBack(plead(repo), 1, from, reaches)) as { ok: J };
    expect(r.ok).toEqual({
      assigned: false,
      reviewer: false,
      authored: true,
      autoMerge: true,
      unreached: false,
      full: false,
    });
    expect(
      await q(stub, (sql) =>
        sql.exec("SELECT login FROM issue_assignees WHERE issue = 1").toArray(),
      ),
    ).toEqual([{ login: "plead" }]);
    expect(
      await q(stub, (sql) =>
        sql.exec("SELECT author, auto_merge FROM reviews WHERE id = 1").one(),
      ),
    ).toEqual({ author: "worker", auto_merge: null });
    const evs = await lastEvents(stub, 2);
    expect(evs.map((x) => x.action)).toEqual([
      "assigned",
      "auto_merge_disabled",
    ]);
    expect(evs[0]).toMatchObject({ assignee: "plead", handed_from: "worker" });
    expect(evs[0]?.notify?.participants).toContainEqual({
      login: "plead",
      reason: "assign",
      self: true,
      state: { now: { assigned: "1" }, was: { assigned: "0" } },
    });
    expect(evs[1]).toMatchObject({
      reason: "enabler retired",
      handed_from: "worker",
    });
    // Again: nothing more (a retried page).
    const n0 = (await lastEvents(stub, 100)).length;
    expect(
      ((await stub.handBack(plead(repo), 1, from, reaches)) as { ok: J }).ok,
    ).toMatchObject({ autoMerge: false });
    expect((await lastEvents(stub, 100)).length).toBe(n0);
  });

  it("a review request and an assignment move; a team's request stays; a closed issue is left as it was", async () => {
    const { stub, repo } = await seed();
    expect(
      ((await stub.handBack(plead(repo), 2, from, reaches)) as { ok: J }).ok,
    ).toEqual({
      assigned: false,
      reviewer: true,
      authored: false,
      autoMerge: false,
      unreached: false,
      full: false,
    });
    expect(
      await q(stub, (sql) =>
        sql
          .exec(
            "SELECT login FROM pull_reviewers WHERE pull = 2 ORDER BY login",
          )
          .toArray()
          .map((r) => r.login),
      ),
    ).toEqual(["acme/docs", "plead"]);
    const req = (await lastEvents(stub, 1))[0];
    expect(req).toMatchObject({
      action: "review_requested",
      requested_reviewer: "plead",
      handed_from: "worker",
    });
    expect(req?.notify?.participants).toContainEqual({
      login: "plead",
      reason: "review_requested",
      self: true,
      state: { now: { review: "1" }, was: { review: "0" } },
    });
    expect(
      ((await stub.handBack(plead(repo), 3, from, reaches)) as { ok: J }).ok,
    ).toMatchObject({ assigned: true });
    expect(
      await q(stub, (sql) =>
        sql
          .exec("SELECT login FROM issue_assignees WHERE issue = 3")
          .toArray()
          .map((r) => r.login),
      ),
    ).toEqual(["plead"]);
    expect(
      ((await stub.handBack(plead(repo), 4, from, reaches)) as { ok: J }).ok,
    ).toEqual({
      assigned: false,
      reviewer: false,
      authored: false,
      autoMerge: false,
      unreached: false,
      full: false,
    });
    expect(
      await q(stub, (sql) =>
        sql
          .exec("SELECT login FROM issue_assignees WHERE issue = 4")
          .toArray()
          .map((r) => r.login),
      ),
    ).toEqual(["worker"]);
  });

  it("where the creator can't reach the repository, the retired agent still goes and nobody is added", async () => {
    const { stub, repo } = await seed();
    for (const n of [1, 2, 3])
      expect(
        ((await stub.handBack(plead(repo), n, from, outside)) as { ok: J }).ok,
      ).toMatchObject({ unreached: true, full: false });
    expect(
      await q(stub, (sql) =>
        sql
          .exec(
            "SELECT issue, login FROM issue_assignees WHERE issue IN (1, 3)",
          )
          .toArray(),
      ),
    ).toEqual([]);
    expect(
      await q(stub, (sql) =>
        sql
          .exec("SELECT login FROM pull_reviewers WHERE pull = 2")
          .toArray()
          .map((r) => r.login),
      ),
    ).toEqual(["acme/docs"]);
    // Its auto-merge goes all the same.
    expect(
      await q(
        stub,
        (sql) =>
          sql.exec("SELECT auto_merge FROM reviews WHERE id = 1").one()
            .auto_merge,
      ),
    ).toBeNull();
  });

  it("the cascade and the notice read as they should", () => {
    const s: RetireState = {
      by: { id: 1, login: "p", type: "Bot" },
      to: { id: 1, login: "p", type: "Bot" },
      started_at: 0,
      phase: "work",
      after: 3,
      children: 1,
      handed: 2,
      seen: 2,
      unreached: 0,
      full: 0,
      listed: false,
    };
    expect(cascadeOf(s)).toEqual({
      kind: "retire",
      started_at: "1970-01-01T00:00:00.000Z",
      remaining: { phase: "work", children_moved: 1, items_handed: 2 },
    });
    expect(cascadeOf({ ...s, phase: "done" })).toBeNull();
    expect(retireNotice("w", s)).toBe(
      "w was retired: 2 open items were handed to you; 1 agent it made reports to you now",
    );
    expect(retireNotice("w", { ...s, handed: 1, children: 0 })).toBe(
      "w was retired: 1 open item was handed to you",
    );
    expect(retireNotice("w", { ...s, children: 0, unreached: 2 })).toBe(
      "w was retired: 2 open items were handed to you; 2 items in repositories you can't reach were left unassigned",
    );
    expect(retireNotice("w", { ...s, children: 0, full: 1 })).toBe(
      "w was retired: 2 open items were handed to you; 1 item already had 10 assignees, so you weren't added to it",
    );
  });
});

describe("retiring, through the API", () => {
  it("by those above it only; revoked at once; mentions resolve to the nearest active ancestor in the directory", async () => {
    const ines = as(
      String((await ok("POST", "/api/users", { login: "rt-ines" })).token),
    );
    const a1Login = String(
      (await ok("POST", "/api/v3/user/agents", { login: "rt-a1" }, ines)).login,
    );
    expect(a1Login).toBe("rt-ines/rt-a1");
    const a1 = as(
      String(
        (
          await ok(
            "POST",
            `/api/principals/${encodeURIComponent(a1Login)}/token`,
          )
        ).token,
      ),
    );
    const a2Login = String(
      (
        await ok(
          "POST",
          "/api/v3/user/agents",
          {
            login: "rt-a2",
            grant: {
              permissions: { contents: "read", metadata: "read" },
              repositories: "all",
            },
          },
          a1,
        )
      ).login,
    );
    expect(a2Login).toBe("rt-ines/rt-a2");
    const a2 = as(
      String(
        (
          await ok(
            "POST",
            `/api/principals/${encodeURIComponent(a2Login)}/token`,
          )
        ).token,
      ),
    );
    const other = as(
      String((await ok("POST", "/api/users", { login: "rt-other" })).token),
    );

    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${encodeURIComponent(a2Login)}/retire`,
          undefined,
          other,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${encodeURIComponent(a1Login)}/retire`,
          undefined,
          a2,
        )
      ).status,
    ).toBe(403);
    const r = await call(
      "POST",
      `/api/v3/users/${encodeURIComponent(a2Login)}/retire`,
      undefined,
      a1,
    );
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    expect(r.json).toMatchObject({
      login: a2Login,
      revoked: true,
      cascade: { kind: "retire" },
    });
    expect((await call("GET", "/api/v3/user", undefined, a2)).status).toBe(401);
    // The alarm moves what it held (nothing here), then the cascade clears.
    await runDurableObjectAlarm(accountStubByLogin(env, a2Login));
    await until(
      async () =>
        (
          await ok(
            "GET",
            `/api/v3/users/${encodeURIComponent(a2Login)}`,
            undefined,
            ines,
          )
        ).cascade,
      (c) => c === null,
      "the cascade clears",
    );

    const heirs = () =>
      ownersAndAdmins(
        e.accounts,
        [],
        [],
        [],
        [a2Login.toUpperCase(), a1Login, "rt-ines"],
      ).then((d) => Object.fromEntries(d.heirs));
    expect(
      await until(heirs, (h) => h[a2Login] === a1Login, "rt-a2's heir"),
    ).toEqual({ [a2Login]: a1Login });
    // Its creator retired too: the next one up, a person.
    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${encodeURIComponent(a1Login)}/retire`,
          undefined,
          ines,
        )
      ).status,
    ).toBe(202);
    expect(
      await until(
        heirs,
        (h) => h[a2Login] === "rt-ines",
        "past a retired creator",
      ),
    ).toEqual({ [a2Login]: "rt-ines", [a1Login]: "rt-ines" });
    // For good: no restore.
    expect(
      (
        await call(
          "POST",
          `/api/v3/user/agents/${encodeURIComponent(a1Login)}/restore`,
          undefined,
          ines,
        )
      ).status,
    ).toBe(404);
  });
});
