// The owner's listing row (MECHANISMS.md §1, "Reading agents as a team"), in workerd: a page in tree
// order, a subtree, newest change first and only those ready for their owner, each one index range
// whose rows read follow the page and stay flat as the team grows; and a push that writes no index
// when only spend moved.
import { env, runInDurableObject } from "cloudflare:test";
import type { SqlStorage, SqlStorageCursor } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Session from "../../src/session/session.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, principalSeal } from "./replay.ts";

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function within<R>(
  id: number,
  run: (context: Account.Context) => R,
): Promise<R> {
  return runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

/** `sql`, counting the rows each statement read and wrote once it's been consumed. */
function metered(sql: SqlStorage): {
  readonly sql: SqlStorage;
  readonly rows: () => { readonly read: number; readonly written: number };
} {
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const proxy = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== "exec") return Reflect.get(target, key, receiver) as unknown;
      return (query: string, ...bindings: unknown[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  return {
    sql: proxy,
    rows: () => ({
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    }),
  };
}
type SqlStorageValue = ArrayBuffer | string | number | null;

/** The first id the seeded team takes, above anything the world made. */
const FIRST = 9_000_000;

/**
 * A team of `size` agents at the owner, as made: roots of the owner's, each making four, and so on
 * three levels down, ids in order. Every seventh is stopped (ready for its owner).
 */
function seed(sql: SqlStorage, size: number): void {
  const paths = new Map<number, string>();
  for (let i = 0; i < size; i++) {
    const id = FIRST + i;
    // A root every 21 (1 + 4 + 16): its four, and their sixteen.
    const offset = i % 21;
    const root = id - offset;
    const creator =
      offset === 0
        ? ACCOUNTS.person
        : offset <= 4
          ? root
          : root + 1 + Math.floor((offset - 5) / 4);
    const path = (paths.get(creator) ?? "") + AgentsSql.pathSegment(id);
    paths.set(id, path);
    sql.exec(
      "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made, " +
        "path, created, changedAt, ready, stoppedAt, stoppedBy, stoppedRank, stoppedWhy) " +
        "VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      "a" + String(id),
      "a" + String(id),
      "",
      creator,
      i,
      path,
      offset === 0 ? 4 : offset <= 4 ? 4 : 0,
      1_000 + i,
      i % 7 === 0 ? 1 : 0,
      i % 7 === 0 ? 1_000 + i : null,
      i % 7 === 0 ? "person" : null,
      i % 7 === 0 ? "person" : null,
      i % 7 === 0 ? "" : null,
    );
  }
}

/** Rows read by one page of each kind, at a team of `size`. */
async function pagesAt(size: number): Promise<Record<string, number>> {
  await makeWorld(AGENTS_FIXTURES.create);
  return await within(ACCOUNTS.person, (context) => {
    seed(context.sql, size);
    const read = (q: AgentsSql.ListingQuery): number => {
      const m = metered(context.sql);
      const page = AgentsSql.pageListing(m.sql, q);
      expect(page.length).toBe(Math.min(q.limit + 1, page.length));
      return m.rows().read;
    };
    const base = { below: null, ready: false, after: null, limit: 100 };
    const subtree = AgentsSql.pathSegment(FIRST + 21);
    return {
      tree: read({ ...base, order: "tree" }),
      treeLater: read({
        ...base,
        order: "tree",
        after: AgentsSql.pathSegment(FIRST + 105),
      }),
      below: read({ ...base, order: "tree", below: subtree }),
      changed: read({ ...base, order: "changed" }),
      ready: read({ ...base, order: "changed", ready: true }),
    };
  });
}

describe("the owner's listing row", () => {
  it("reads a page in tree order, a subtree, newest change first and the ready ones, flat as the team grows", async () => {
    const small = await pagesAt(1_000);
    const large = await pagesAt(3_000);
    // A page of 100 reads its index entries and rows: within the design's ≤ 110 per page of 100
    // (§1), past the one row of overhead per wake. A subtree of 20 reads its 20.
    for (const [kind, rows] of Object.entries(large))
      expect([kind, rows]).toEqual([kind, small[kind]]);
    expect(large["tree"]).toBeLessThanOrEqual(110);
    expect(large["treeLater"]).toBeLessThanOrEqual(110);
    expect(large["changed"]).toBeLessThanOrEqual(110);
    expect(large["ready"]).toBeLessThanOrEqual(110);
    expect(large["below"]).toBeLessThanOrEqual(25);
    console.info("listing rows read per page of 100 at 3,000 agents", large);
  });

  it("pages the tree in path order, a subtree without its root, and the ready ones newest first", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await within(ACCOUNTS.person, (context) => {
      seed(context.sql, 63);
      const base = { below: null, ready: false, after: null, limit: 30 };
      const first = AgentsSql.pageListing(context.sql, {
        ...base,
        order: "tree",
      });
      const ids = first.map((l) => l.accountId);
      // The world's own agent, then the first root and the tree below it, depth first.
      const seeded = ids.filter((id) => id >= FIRST);
      expect(seeded.slice(0, 6)).toEqual([
        FIRST,
        FIRST + 1,
        FIRST + 5,
        FIRST + 6,
        FIRST + 7,
        FIRST + 8,
      ]);
      expect(first.find((l) => l.accountId === FIRST + 5)?.depth).toBe(2);
      const next = AgentsSql.pageListing(context.sql, {
        ...base,
        order: "tree",
        after: first.slice(0, 30).at(-1)?.path ?? null,
      });
      expect(next.map((l) => l.accountId)).not.toContain(ids[0]);
      const below = AgentsSql.pageListing(context.sql, {
        ...base,
        order: "tree",
        below: AgentsSql.pathSegment(FIRST + 21),
      });
      // The 20 below the second root, in path order, without the root.
      expect(below.map((l) => l.accountId).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => FIRST + 22 + i),
      );
      const paths = below.map((l) => l.path);
      expect(paths).toEqual(
        [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      const ready = AgentsSql.pageListing(context.sql, {
        ...base,
        order: "changed",
        ready: true,
      });
      expect(ready.map((l) => l.accountId)).toEqual(
        [0, 7, 14, 21, 28, 35, 42, 49, 56].reverse().map((i) => FIRST + i),
      );
      expect(ready.every((l) => l.listed.readyForYou)).toBe(true);
      const page2 = AgentsSql.pageListing(context.sql, {
        ...base,
        order: "changed",
        ready: true,
        limit: 4,
        after: AgentsSql.changedCursor(ready[3] ?? ready[0]!),
      });
      expect(page2[0]?.accountId).toBe(FIRST + 28);
    });
  });

  it("is told on change; spend alone writes the row and no index, and keeps its place", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await within(ACCOUNTS.person, (context) => {
      seed(context.sql, 3);
      const told = (
        generation: number,
        spent: number,
        stop: Session.ListedStop | null,
      ): Session.ListedBody => ({
        agentId: FIRST + 1,
        generation,
        compact: { state: "running", since: 5, session: "s1" },
        runner: null,
        usage: null,
        budget: {
          budget: 1_000,
          spent,
          allotted: 0,
          unpriced: [],
          exhaustedAt: null,
        },
        goal: null,
        stop,
      });
      const put = (body: Session.ListedBody, now: number) => {
        const m = metered(context.sql);
        const kept = AgentsSql.putListing(m.sql, body, now);
        return { kept, ...m.rows() };
      };
      const running = put(told(1, 10, null), 50_000);
      expect(running.kept).toBe(true);
      expect(
        AgentsSql.selectListing(context.sql, FIRST + 1)?.listed,
      ).toMatchObject({
        session: { state: "running", since: 5, session: "s1" },
        changedAt: 50_000,
        readyForYou: false,
      });
      const spend = put(told(2, 20, null), 60_000);
      // The row, and no index: its changedAt and ready stay.
      expect(spend.written).toBe(1);
      expect(
        AgentsSql.selectListing(context.sql, FIRST + 1)?.listed.changedAt,
      ).toBe(50_000);
      const stopped = put(
        told(3, 20, { at: 70_000, by: "person", rank: "person", why: "wait" }),
        70_000,
      );
      expect(stopped.written).toBeLessThanOrEqual(5);
      expect(
        AgentsSql.selectListing(context.sql, FIRST + 1)?.listed,
      ).toMatchObject({
        stop: { at: 70_000, by: "person", rank: "person", why: "wait" },
        changedAt: 70_000,
        readyForYou: true,
      });
      // An older generation, late, changes nothing.
      expect(put(told(2, 99, null), 80_000).kept).toBe(false);
      console.info("listing push rows written", {
        running: running.written,
        spend: spend.written,
        stopped: stopped.written,
      });
    });
  });

  it("is served at GET /agents?sort= to the owner, and refuses what no index serves", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await within(ACCOUNTS.person, (context) => seed(context.sql, 30));
    const ask = async (q: string) => {
      const response = await stub(ACCOUNTS.person).fetch(
        "https://auth/agents?" + q,
        {
          headers: {
            Authorization:
              "Bearer " + (await principalSeal("person", "session")),
          },
        },
      );
      return {
        status: response.status,
        body: await response.json<{
          agents?: { key: { accountId: number }; readyForYou: boolean }[];
          next?: string | null;
          total?: number | null;
        }>(),
      };
    };
    const ready = await ask("sort=changed&ready=1&limit=2");
    expect(ready.status).toBe(200);
    expect(ready.body.agents?.map((a) => a.key.accountId)).toEqual([
      FIRST + 28,
      FIRST + 21,
    ]);
    expect(ready.body.total).toBeNull();
    expect(typeof ready.body.next).toBe("string");
    const tree = await ask("sort=tree&limit=100");
    expect(tree.body.agents?.length).toBe(31);
    expect(tree.body.total).toBe(1);
    expect((await ask("sort=changed&below=" + String(FIRST))).status).toBe(422);
    expect((await ask("sort=tree&ready=1")).status).toBe(422);
    expect((await ask("sort=name")).status).toBe(422);
  });
});
