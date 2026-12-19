// What landed, by what it was for (tenant/landed; MECHANISMS.md "Home", item 6): what a repository says
// of each landing, how its Tenant counts it, what a reader gets, what a landing and a read cost, and the
// nine days taken from the feed when the table was made.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  SqlStorage,
  SqlStorageCursor,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import landedSql from "../migrations/landed/0001-landed.sql";
import type * as Events from "../src/events/events.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import { parseEvent } from "../src/tenant/ingest/ingest-ops.ts";
import * as LandedFillOps from "../src/tenant/landed/landed-fill-ops.ts";
import * as LandedOps from "../src/tenant/landed/landed-ops.ts";
import * as LandedSql from "../src/tenant/landed/landed-sql.ts";
import * as Landed from "../src/tenant/landed/landed.ts";
import * as RetentionOps from "../src/tenant/retention/retention-ops.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { applyDirectory } from "./directory.ts";
import { byOf } from "./fixtures/acts.ts";
import { OWNER, T0, acting, withCollab } from "./fixtures/collab-world.ts";
import { ACCOUNTS } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const A = ACCOUNTS;
const T = "t" + String(A.person);
const OPEN = 601;
const CLOSED = 602;
const HOUR = 3600_000;

function seal(
  id: number,
  scopes: Readonly<Record<string, "read" | "write">> | null = null,
): Promise<string> {
  const sub: Principal = {
    kind: "user",
    id,
    login: "u" + String(id),
    owner: null,
    chain: [],
    token:
      scopes === null
        ? null
        : {
            id: "t-narrow",
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
}

async function call(
  method: string,
  path: string,
  bearer: string,
  body: unknown = null,
): Promise<Response> {
  return env.TenantDomain.getByName(T).fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

async function service(iss: "auth" | "repo", purpose: string): Promise<string> {
  return testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true as const },
  });
}

async function did(res: Promise<Response>): Promise<void> {
  const r = await res;
  if (r.status >= 300)
    throw new Error(String(r.status) + " " + (await r.text()));
}

async function deliver(
  stream: Ingest.StreamRef,
  events: readonly Ingest.StreamEvent[],
): Promise<void> {
  const res = await call(
    "POST",
    "/replication/deliver",
    await service(stream.kind === "repo" ? "repo" : "auth", "replication"),
    { stream, events },
  );
  expect([res.status, await res.json()]).toMatchObject([200, { refused: [] }]);
}

async function read(bearer: Promise<string>): Promise<Landed.Answer> {
  const res = await call("GET", "/landed", await bearer);
  expect(res.status).toBe(200);
  return res.json();
}

const inTenant = <R>(
  run: (sql: SqlStorage, tenant: TenantDomain) => R,
): Promise<R> =>
  runInDurableObject(
    env.TenantDomain.getByName(T),
    (tenant: TenantDomain, state: DurableObjectState) =>
      run(state.storage.sql, tenant),
  );

const counted = (quarters: Landed.Quarters): number =>
  quarters.reduce((n, [, c]) => n + c, 0);

let seq = 1;
const landing = (
  repoId: number,
  outcome: Landed.Outcome,
  at: number,
): Ingest.StreamEvent => ({
  type: "repo/landed",
  seq: ++seq,
  at,
  repoId,
  outcome,
});
const entry = (
  repoId: number,
  number: number,
  kind: "issue" | "pull",
  state: "open" | "closed" | "merged",
  title: string,
): Ingest.StreamEvent => ({
  type: "review/upsert",
  seq: ++seq,
  at: 1,
  added: { mentioned: [], commenter: null },
  entry: {
    repoId,
    number,
    kind,
    state,
    title,
    authorId: A.person,
    involved: [],
    assignees: [],
    requested: [],
    labelIds: [],
    parent: null,
    typeId: null,
    createdAt: 0,
    closedAt: null,
    mergedAt: null,
    queue: null,
    updatedAt: 1,
    comments: 0,
    pull: null,
  },
});

/** person's Tenant: one public repository and one private. */
async function world(): Promise<void> {
  seq = 1;
  await applyDirectory(env.directory);
  await did(call("DELETE", "/", await service("auth", "delete")));
  await did(
    call("POST", "/", await service("auth", "construct"), {
      tenantId: A.person,
      kind: "User",
      firstOwner: null,
    }),
  );
  await deliver({ kind: "account", id: A.person }, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: A.person,
      login: "mona",
      kind: "User",
      ownerId: null,
      name: "Mona",
    },
  ]);
  for (const [repoId, visibility] of [
    [OPEN, "public"],
    [CLOSED, "private"],
  ] as const)
    await deliver({ kind: "repo", id: repoId }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId,
        name: "r" + String(repoId),
        ownerId: A.person,
        visibility,
      },
    ]);
}

describe("what landed", () => {
  beforeEach(world);

  it("counts two pull requests for one issue together, by quarter hour, newest outcome first, and adds up only what the reader reads", async () => {
    const now = Date.now();
    await deliver({ kind: "repo", id: OPEN }, [
      entry(OPEN, 1, "issue", "open", "Prices differ by country"),
      entry(OPEN, 4, "pull", "merged", "Tidy the footer"),
      landing(OPEN, { kind: "issue", number: 1, pull: 2 }, now - 30 * HOUR),
      landing(OPEN, { kind: "pull", number: 4, pull: 4 }, now - 20 * HOUR),
      landing(OPEN, { kind: "issue", number: 1, pull: 3 }, now - 2 * HOUR),
    ]);
    await deliver({ kind: "repo", id: CLOSED }, [
      landing(CLOSED, { kind: "push", number: 0, pull: null }, now - HOUR),
      landing(CLOSED, { kind: "push", number: 0, pull: null }, now - HOUR),
    ]);
    const mine = await read(seal(A.person));
    expect(
      mine.outcomes.map((o) => [
        o.repoId,
        o.kind,
        o.number,
        o.pull,
        o.title,
        o.open,
        counted(o.quarters),
      ]),
    ).toEqual([
      [CLOSED, "push", 0, null, null, false, 2],
      [OPEN, "issue", 1, 3, "Prices differ by country", true, 2],
      [OPEN, "pull", 4, 4, "Tidy the footer", false, 1],
    ]);
    const quarter = (at: number): number =>
      Math.floor(at / Landed.QUARTER_MS) * Landed.QUARTER_MS;
    expect(mine.outcomes[1]?.quarters).toEqual([
      [quarter(now - 30 * HOUR), 1],
      [quarter(now - 2 * HOUR), 1],
    ]);
    expect(counted(mine.total)).toBe(5);
    expect([mine.more, mine.partial]).toEqual([false, false]);
    // Someone else reads the public one: neither the private pushes nor their count.
    const theirs = await read(seal(A.stranger));
    expect(theirs.outcomes.map((o) => [o.repoId, o.number])).toEqual([
      [OPEN, 1],
      [OPEN, 4],
    ]);
    expect(counted(theirs.total)).toBe(3);
  });

  it("names no deleted issue, forgets a removed repository, and refuses a token that reads only part", async () => {
    const now = Date.now();
    await deliver({ kind: "repo", id: OPEN }, [
      landing(OPEN, { kind: "issue", number: 9, pull: 2 }, now - HOUR),
    ]);
    const deleted = await read(seal(A.person));
    expect([deleted.outcomes, counted(deleted.total)]).toEqual([[], 1]);
    const narrow = await call(
      "GET",
      "/landed",
      await seal(A.person, { contents: "read", issues: "read" }),
    );
    expect([narrow.status, await narrow.text()]).toEqual([
      403,
      expect.stringContaining("pull_requests"),
    ]);
    await deliver({ kind: "repo", id: OPEN }, [
      {
        type: "repo/removed",
        seq: ++seq,
        at: now,
        repoId: OPEN,
        why: "repository-purged",
        cause: null,
      },
    ]);
    expect(await inTenant((sql) => LandedSql.any(sql))).toBe(false);
  });

  it("answers seven days, keeps nine, and drops a quarter hour once it's older", async () => {
    const now = Date.now();
    const out = await inTenant((sql, tenant) => {
      const context = tenant.initContext();
      if (context === undefined) throw new Error("no Tenant");
      const push = { kind: "push", number: 0, pull: null } as const;
      const old = now - 8 * 24 * HOUR;
      LandedOps.landed(context, CLOSED, push, old, old);
      LandedOps.landed(context, OPEN, push, old, old);
      LandedOps.landed(context, OPEN, push, now, now);
      const later = now + 3 * 24 * HOUR;
      LandedOps.landed(context, OPEN, push, later, later);
      RetentionOps.prune(context, later);
      return sql
        .exec<{ repo: number; q: string }>(
          "SELECT repo_id AS repo, quarters AS q FROM landed_repos",
        )
        .toArray()
        .map((r) => [
          r.repo,
          Object.keys(JSON.parse(r.q) as Record<string, number>).length,
        ]);
    });
    // CLOSED's only landing is eleven days old by then; OPEN keeps its last two.
    expect(out).toEqual([[OPEN, 2]]);
  });

  it("costs a landing and a read what the design allows, however much landed", async () => {
    const now = Date.now();
    const rows = await inTenant((sql, tenant) => {
      const context = tenant.initContext();
      if (context === undefined) throw new Error("no Tenant");
      const cursors: SqlStorageCursor<
        Record<string, ArrayBuffer | string | number | null>
      >[] = [];
      const exec = sql.exec.bind(sql);
      const costOf = (run: () => void): { read: number; written: number } => {
        cursors.length = 0;
        Object.defineProperty(context.sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
        run();
        Reflect.deleteProperty(context.sql, "exec");
        return {
          read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
        };
      };
      for (let i = 1; i <= 200; i++)
        for (const repoId of [OPEN, CLOSED]) {
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) VALUES (?, ?, 'pull', 'merged', 't', 1, '[]', 1)",
            repoId,
            i,
          );
          LandedOps.landed(
            context,
            repoId,
            { kind: "pull", number: i, pull: i },
            now - i * 60_000,
            now,
          );
        }
      const reader = {
        kind: "account",
        accounts: [A.person],
        grant: null,
        tokenRepos: null,
        tokenScopes: null,
      } as const;
      let answer: Landed.Answer | undefined;
      const landingCost = costOf(() => {
        LandedOps.landed(
          context,
          OPEN,
          { kind: "pull", number: 7, pull: 7 },
          now,
          now,
        );
      });
      const readCost = costOf(() => {
        answer = LandedOps.read(context, reader, now);
      });
      return {
        landingCost,
        readCost,
        shown: answer?.outcomes.length,
        more: answer?.more,
        total: counted(answer?.total ?? []),
      };
    });
    console.log("landed, rows: " + JSON.stringify(rows));
    expect(rows).toMatchObject({
      shown: Landed.MAX_OUTCOMES,
      more: true,
      total: 401,
    });
    // Flat, whatever the row already counts (the design guessed 5).
    expect(rows.landingCost.read).toBeLessThanOrEqual(6);
    expect(rows.landingCost.written).toBeLessThanOrEqual(3);
    expect(rows.readCost.read).toBeLessThanOrEqual(180);
    expect(rows.readCost.written).toBe(0);
  });

  it("starts with the nine days the feed holds: merges and pushes to the default branch, and no other, a page at a time", async () => {
    const now = Date.now();
    const Z = "0".repeat(40);
    const O = "a".repeat(40);
    const out = await inTenant((sql, tenant) => {
      const context = tenant.initContext();
      if (context === undefined) throw new Error("no Tenant");
      for (const table of ["landed", "landed_repos", "landed_fill"])
        sql.exec("DROP TABLE " + table);
      sql.exec(
        "UPDATE repos SET default_branch = 'main' WHERE repo_id = ?",
        OPEN,
      );
      const add = (at: number, kind: string, id: string, payload: object) =>
        sql.exec(
          "INSERT INTO feed_events (at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id) VALUES (?, ?, 1, ?, ?, '[]', 'x', ?)",
          at,
          OPEN,
          kind,
          JSON.stringify(payload),
          id,
        );
      const push = (at: number, over: object) =>
        add(at, "refs.pushed", "refs/heads/main", {
          ref: "refs/heads/main",
          old: O,
          new: O,
          reason: "push",
          ...over,
        });
      add(now - HOUR, "pulls.merged", "5", { baseRef: "refs/heads/main" });
      add(now - HOUR, "pulls.merged", "6", { baseRef: "refs/heads/next" });
      add(now - 10 * 24 * HOUR, "pulls.merged", "4", {
        baseRef: "refs/heads/main",
      });
      push(now - HOUR, {});
      // A page between them that lands nothing.
      for (let i = 0; i < LandedFillOps.FILL_PAGE; i++)
        push(now - HOUR, { ref: "refs/heads/next" });
      push(now - HOUR, {});
      push(now - 30 * HOUR, {});
      push(now - HOUR, { reason: "merge" });
      push(now - HOUR, { old: Z });
      push(now - HOUR, { ref: "refs/heads/next" });
      sql.exec(landedSql);
      // Told after the tables were made, and counted then: the fill doesn't count it again.
      push(now, {});
      LandedOps.landed(
        context,
        OPEN,
        { kind: "push", number: 0, pull: null },
        now,
        now,
      );
      const reader = {
        kind: "account",
        accounts: [A.person],
        grant: null,
        tokenRepos: null,
        tokenScopes: null,
      } as const;
      const partial = [LandedOps.read(context, reader, now).partial];
      let pages = 0;
      for (; LandedSql.fillBefore(sql) !== null; pages++)
        LandedFillOps.step(context, now);
      partial.push(LandedOps.read(context, reader, now).partial);
      const total = (q: string): number =>
        Object.values(JSON.parse(q) as Record<string, number>).reduce(
          (a, b) => a + b,
          0,
        );
      return {
        pages,
        partial,
        outcomes: sql
          .exec<{ kind: string; number: number; q: string }>(
            "SELECT kind, number, quarters AS q FROM landed ORDER BY kind",
          )
          .toArray()
          .map((r) => [r.kind, r.number, total(r.q)]),
        repos: sql
          .exec<{ q: string }>("SELECT quarters AS q FROM landed_repos")
          .toArray()
          .map((r) => total(r.q)),
      };
    });
    expect(out).toEqual({
      pages: 2,
      partial: [true, false],
      outcomes: [
        ["pull", 5, 1],
        ["push", 0, 4],
      ],
      repos: [5],
    });
  });

  it("answers while a page of the feed can't be counted, and counts it once it can", async () => {
    const now = Date.now();
    await inTenant((sql) => {
      sql.exec(
        "UPDATE repos SET default_branch = 'main' WHERE repo_id = ?",
        OPEN,
      );
      // A payload SQLite can't read fails the page that holds it.
      sql.exec(
        "INSERT INTO feed_events (at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id) VALUES (?, ?, 1, 'pulls.merged', 'unreadable', '[]', 'pull', '5')",
        now - HOUR,
        OPEN,
      );
      sql.exec(
        "UPDATE landed_fill SET before = (SELECT MAX(seq) + 1 FROM feed_events)",
      );
    });
    const tenant = env.TenantDomain.getByName(T);
    // Another instance wakes with the fill undone, and queues it.
    await inTenant((_sql, domain) => {
      const context = domain.initContext();
      if (context === undefined) throw new Error("no Tenant");
      LandedFillOps.resume(context);
    });
    await runDurableObjectAlarm(tenant);
    const failed = await read(seal(A.person));
    expect([counted(failed.total), failed.partial]).toEqual([0, true]);
    await inTenant((sql, domain) => {
      sql.exec(
        "UPDATE feed_events SET payload = ? WHERE payload = 'unreadable'",
        JSON.stringify({ baseRef: "refs/heads/main" }),
      );
      const context = domain.initContext();
      if (context === undefined) throw new Error("no Tenant");
      LandedFillOps.step(context, now);
    });
    const filled = await read(seal(A.person));
    expect([counted(filled.total), filled.partial]).toEqual([1, false]);
  });
});

describe("what a repository says landed", () => {
  it("a merge into the default branch for the issue it closes here, else for itself; a push straight to it; and nothing else", async () => {
    const O = "a".repeat(40);
    const N = "b".repeat(40);
    const out = await withCollab((access) => {
      const owner = acting(OWNER, "admin");
      access.context.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        O,
      );
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "It breaks", body: "Badly" }, mentions: [] },
        T0,
      ).number;
      const pull = (ref: string, body: string): number =>
        PullsOps.openPull(
          access,
          owner,
          {
            create: {
              title: "Fix " + ref,
              body,
              head: { ref, oid: N, repoId: 1001 },
              base: { ref: "main", oid: O, repoId: 1001 },
            },
            mentions: [],
          },
          T0,
        ).number;
      const forIssue = pull("a", "Fixes #" + String(issue));
      const forItself = pull("b", "Fixes #999 and acme/other#1");
      const record = (
        type: Events.Type,
        subject: Events.Def["subject"],
        payload: Events.Def["payload"],
      ): void => {
        RecordEvent.event(
          access.context,
          {
            type,
            actor: { accountId: OWNER, ownerId: null },
            subject,
            payload,
          },
          T0 + 1,
          byOf(access.context.sql),
        );
      };
      const merged = (n: number, baseRef: string): void => {
        record("pulls.merged", { kind: "pull", id: String(n) }, { baseRef });
      };
      const pushed = (ref: string, reason: string): void => {
        record(
          "refs.pushed",
          { kind: "ref", id: ref },
          { ref, old: O, new: N, forced: false, reason, session: null },
        );
      };
      merged(forIssue, "refs/heads/main");
      merged(forItself, "refs/heads/main");
      merged(forItself, "refs/heads/next");
      pushed("refs/heads/main", "push");
      pushed("refs/heads/main", "merge");
      pushed("refs/heads/next", "push");
      return {
        issue,
        forIssue,
        forItself,
        said: ReplicationOps.pending(access.context).flatMap((p) => {
          const e = p.dest.startsWith("tenant:")
            ? parseEvent(JSON.parse(p.event))
            : null;
          return e?.type === "repo/landed" ? [e.outcome] : [];
        }),
      };
    });
    expect(out.said).toEqual([
      { kind: "issue", number: out.issue, pull: out.forIssue },
      { kind: "pull", number: out.forItself, pull: out.forItself },
      { kind: "push", number: 0, pull: null },
    ]);
  });
});
