// Commit search in the Workers runtime (search/commits-ops.ts, code-ops' searchCommits): a walk
// marked by HEAD's branch moving, read a page at a time from a fake engine's log, hiding what's
// indexed; and the action's words, qualifiers, sorts and refusals over the index.
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectStub,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type {
  CodeAction,
  CodeEngineCommit,
  Granted,
} from "@githost/engine/contract";
import { readAction } from "../src/code/code-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as CommitsOps from "../src/search/commits-ops.ts";
import * as CommitsSql from "../src/search/commits-sql.ts";
import * as SearchOps from "../src/search/search-ops.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const oid = (n: number): string => n.toString(16).padStart(40, "0");
const DAY = 86_400_000;
const JAN = Date.UTC(2026, 0, 1);

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

/** A commit `n` on day `day` of 2026, by `who`, with `parents`. */
function commit(
  n: number,
  day: number,
  parents: readonly number[],
  message: string,
  who = "Mona",
): CodeEngineCommit {
  const sig = {
    name: who,
    email: who.toLowerCase() + "@example.com",
    at: JAN + day * DAY,
  };
  return {
    oid: oid(n),
    tree: oid(1000 + n),
    parents: parents.map(oid),
    author: sig,
    committer: sig,
    message,
  };
}

/** The fake engine's history, and each log call's params. */
interface History {
  readonly commits: Map<string, CodeEngineCommit>;
  readonly logs: Engine.Params[];
  /** What the next log does: undefined answers, a status fails. */
  fail: number | undefined;
}

/** Every commit reachable from `from` in `h`. */
function ancestry(h: History, from: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const todo = [...from];
  for (let o = todo.pop(); o !== undefined; o = todo.pop()) {
    const c = h.commits.get(o);
    if (c === undefined || seen.has(o)) continue;
    seen.add(o);
    todo.push(...c.parents);
  }
  return seen;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** The engine's log over `h`: from `start`, hiding `hide`'s ancestry, newest first, `limit` of them. */
function logOf(h: History, params: Engine.Params): CodeEngineCommit[] {
  const hidden = ancestry(h, strings(params["hide"]));
  const limit = typeof params["limit"] === "number" ? params["limit"] : 50;
  return [...ancestry(h, strings(params["start"]))]
    .filter((o) => !hidden.has(o))
    .flatMap((o) => {
      const c = h.commits.get(o);
      return c === undefined ? [] : [c];
    })
    .sort((a, b) => b.committer.at - a.committer.at)
    .slice(0, limit);
}

/** A constructed repository whose engine answers `log` over `h`. */
async function repository(repoId: number, h: History): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        code<T>(
          _granted: Granted,
          action: CodeAction,
          params: Engine.Params,
        ): Promise<Engine.Answer<T>> {
          if (action !== "log")
            return Promise.reject(new Error("unexpected " + action));
          h.logs.push(params);
          const answer =
            h.fail === undefined
              ? { ok: true, value: logOf(h, params) }
              : { ok: false, status: h.fail };
          // As the real port reads it: the engine's JSON, as the caller's T.
          return new Response(JSON.stringify(answer)).json<Engine.Answer<T>>();
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "commits" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
}

/** Move main to `to` (from `from`), as a push would. */
function moveMain(c: Repo.Context, from: string, to: string): void {
  c.storage.transactionSync(() => {
    RefsSql.apply(
      c.sql,
      [{ name: "refs/heads/main", old: from, new: to }],
      {
        act: Acts.nobody,
        reason: "push",
        session: null,
      },
      Date.now(),
      false,
    );
    SearchOps.noteTip(c.sql, Date.now());
  });
}

/**
 * `c` with each statement's cursor kept, and the rows they read and wrote summed when asked, as the
 * row meter (packages/lib/src/row-meter.ts) sums them: a cursor's counts grow as it's read.
 */
function counted(c: Repo.Context): {
  context: Repo.Context;
  rows: () => { read: number; written: number };
} {
  const cursors: { readonly rowsRead: number; readonly rowsWritten: number }[] =
    [];
  const sql = new Proxy(c.sql, {
    get(target, key) {
      if (key === "exec")
        return (query: string, ...bindings: SqlStorageValue[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        };
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === "function"
        ? (v as (...args: never[]) => unknown).bind(target)
        : v;
    },
  });
  return {
    context: { ...c, sql },
    rows: () => ({
      read: cursors.reduce((n, k) => n + k.rowsRead, 0),
      written: cursors.reduce((n, k) => n + k.rowsWritten, 0),
    }),
  };
}

/** A message of `CommitsSql.MAX_MESSAGE` bytes whose words no other message has: full-text search's worst. */
function longest(n: number): string {
  let text = "";
  for (let w = 0; text.length < CommitsSql.MAX_MESSAGE; w++)
    text += `c${String(n)}w${String(w)} `;
  return text.slice(0, CommitsSql.MAX_MESSAGE);
}

/** Walk until nothing is due, each step made due now. → the steps taken. */
async function walkAll(c: Repo.Context): Promise<number> {
  let steps = 0;
  while (PacksSql.selectWork(c.sql, "commits") !== undefined && steps < 20) {
    PacksSql.setWork(c.sql, "commits", Date.now() - 1);
    await CommitsOps.walk(c);
    steps++;
  }
  return steps;
}

const call = (c: Repo.Context) => ({
  context: c,
  forId: null,
  repo: { owner: "acme", name: "commits" },
  pull: null,
});

/** The oids' numbers a search found, in order. */
async function found(
  c: Repo.Context,
  params: Readonly<Record<string, unknown>>,
): Promise<number[]> {
  const r = await readAction(call(c), "searchCommits", params);
  if (!("ok" in r) || !r.ok) throw new Error(JSON.stringify(r));
  const v: unknown = r.value;
  const items: unknown =
    typeof v === "object" && v !== null && "items" in v ? v.items : [];
  return (Array.isArray(items) ? items : []).map((it: unknown) =>
    typeof it === "object" && it !== null && "oid" in it
      ? Number.parseInt(String(it.oid), 16)
      : -1,
  );
}

/**
 * 1 ← 2 ← 3 ← 5 (a merge of 3 and 4) ← 6, and 4 off 2 by Hubot; then 7 on 6. Commit n is dated
 * January n+1, 2026.
 */
function history(): History {
  const commits = [
    commit(1, 1, [], "Initial import"),
    commit(2, 2, [1], "Wrap the header"),
    commit(3, 3, [2], "Fix the footer wrap"),
    commit(4, 4, [2], "Add a kiosk mode", "Hubot"),
    commit(5, 5, [3, 4], "Merge kiosk mode"),
    commit(6, 6, [5], "Tidy the header"),
  ];
  return {
    commits: new Map(commits.map((c) => [c.oid, c])),
    logs: [],
    fail: undefined,
  };
}

describe("commit search's index", () => {
  it("walks HEAD's branch a page at a time, then only a push's new commits, hiding what's indexed", async () => {
    const h = history();
    await repository(9401, h);
    await inRepo(9401, async (c) => {
      moveMain(c, ZERO_OID, oid(6));
      // A little later, so a burst of pushes walks once.
      expect(PacksSql.selectWork(c.sql, "commits") ?? 0).toBeGreaterThan(
        Date.now(),
      );
      await CommitsOps.walk(c);
      expect(h.logs).toHaveLength(0);
      expect(await walkAll(c)).toBe(1);
      expect(h.logs[0]).toMatchObject({ start: [oid(6)], hide: [] });
      expect(CommitsSql.selectWalk(c.sql)).toEqual({
        indexedTip: oid(6),
        walkTip: null,
        frontier: [],
        failures: 0,
        retryAt: undefined,
      });
      expect(await found(c, { q: "header" })).toHaveLength(2);
      // A push walks its new commit only: the indexed tip hidden.
      h.commits.set(oid(7), commit(7, 7, [6], "Header again"));
      moveMain(c, oid(6), oid(7));
      expect(await walkAll(c)).toBe(1);
      expect(h.logs[1]).toMatchObject({ start: [oid(7)], hide: [oid(6)] });
      expect((await found(c, { q: "header" })).sort((a, b) => a - b)).toEqual([
        2, 6, 7,
      ]);
    });
  });

  it("writes full-text search's rows inside the insert's statements, where they're counted, not at the commit", async () => {
    await repository(9410, history());
    await inRepo(9410, (c) => {
      const segments = (): number =>
        c.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM commits_fts_data")
          .one().n;
      const [before, after] = c.storage.transactionSync(() => {
        const was = segments();
        CommitsSql.insertCommits(c.sql, [
          commit(1, 1, [], "Initial import"),
          commit(2, 2, [1], "Wrap the header"),
        ]);
        return [was, segments()];
      });
      expect(after).toBeGreaterThan(before);
    });
  });

  it("holds a step to the rows packs/commits declares, at the worst: a whole page of the longest messages, into an index a page deep", async () => {
    const { PAGE, WALK_ROWS } = CommitsOps;
    const commits = Array.from({ length: 2 * PAGE }, (_, i) =>
      commit(i + 1, i, i === 0 ? [] : [i], longest(i + 1)),
    );
    const h: History = {
      commits: new Map(commits.map((c) => [c.oid, c])),
      logs: [],
      fail: undefined,
    };
    await repository(9409, h);
    await inRepo(9409, async (c) => {
      moveMain(c, ZERO_OID, oid(2 * PAGE));
      PacksSql.setWork(c.sql, "commits", Date.now() - 1);
      await CommitsOps.walk(c);
      expect(CommitsSql.selectWalk(c.sql).frontier).toEqual([oid(PAGE)]);
      PacksSql.setWork(c.sql, "commits", Date.now() - 1);
      // SQLite's clock, which runs while the step does (a Worker's Date.now waits on I/O).
      const clock = (): number =>
        c.sql
          .exec<{ t: number }>("SELECT unixepoch('subsec') * 1000 AS t")
          .one().t;
      const segments = (): number =>
        c.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM commits_fts_data")
          .one().n;
      // Every row the step changed, FTS5's shadow tables and triggers' included, which no cursor
      // counts (row-meter's probe: 7.6 hidden a row inserted into a full-text table).
      const changes = (): number =>
        c.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
      const [held, changed, began] = [segments(), changes(), clock()];
      const m = counted(c);
      await CommitsOps.walk(m.context);
      const took = clock() - began;
      expect(CommitsSql.selectWalk(c.sql).indexedTip).toBe(oid(2 * PAGE));
      const rows = m.rows();
      // Nothing of full-text search's is left to write after the step: whatever an optimize then
      // writes is a rewrite of what's stored, not terms the step held back where nobody counted.
      const grew = segments() - held;
      // Less the page's own commit rows, which the cursors count already (row-meter's fts count:
      // total_changes() less each statement's own changes).
      const hidden = changes() - changed - PAGE;
      const optimize = c.sql.exec(
        "INSERT INTO commits_fts (commits_fts) VALUES ('optimize')",
      );
      optimize.toArray();
      console.log(
        `packs/commits, a page of the longest messages: ${String(rows.read)} rows read, ${String(rows.written)} written; declared ${String(WALK_ROWS.read)} and ${String(WALK_ROWS.written)}; ${String(grew)} rows of commits_fts_data added; ${String(hidden)} more beneath the cursors (total_changes()); an optimize after wrote ${String(optimize.rowsWritten)}; the step took ${took.toFixed(0)} ms`,
      );
      expect(rows.read).toBeLessThanOrEqual(WALK_ROWS.read);
      // What the cursors count, and every row changed beneath them.
      expect(rows.written + hidden).toBeLessThanOrEqual(WALK_ROWS.written);
    });
  });

  it("reads a deep history in steps of one page each, keeps its place when a step fails, and backs off", async () => {
    // Two pages and 200 commits more, then one pushed.
    const { PAGE } = CommitsOps;
    const deep = 2 * PAGE + 200;
    const commits = Array.from({ length: deep + 1 }, (_, i) =>
      commit(i + 1, i, i === 0 ? [] : [i], "change " + String(i + 1)),
    );
    const h: History = {
      commits: new Map(commits.slice(0, deep).map((c) => [c.oid, c])),
      logs: [],
      fail: undefined,
    };
    /** Let a failure's wait pass, and make a step due. */
    const waited = (c: Repo.Context): void => {
      CommitsSql.setWalk(c.sql, {
        ...CommitsSql.selectWalk(c.sql),
        retryAt: Date.now() - 1,
      });
      PacksSql.setWork(c.sql, "commits", Date.now() - 1);
    };
    await repository(9402, h);
    await inRepo(9402, async (c) => {
      moveMain(c, ZERO_OID, oid(deep));
      PacksSql.setWork(c.sql, "commits", Date.now() - 1);
      await CommitsOps.walk(c);
      expect(CommitsSql.selectWalk(c.sql).frontier).toEqual([oid(deep - PAGE)]);
      // The engine fails: the walk keeps its place, and waits an hour.
      h.fail = 503;
      PacksSql.setWork(c.sql, "commits", Date.now() - 1);
      await CommitsOps.walk(c);
      const failed = CommitsSql.selectWalk(c.sql);
      expect(failed).toMatchObject({
        frontier: [oid(deep - PAGE)],
        failures: 1,
      });
      expect(failed.retryAt ?? 0).toBeGreaterThan(Date.now() + 59 * 60_000);
      expect(PacksSql.selectWork(c.sql, "commits")).toBe(failed.retryAt);
      // A search says it's incomplete, finds what's indexed, and asks for nothing sooner.
      const r = await readAction(call(c), "searchCommits", { q: "change" });
      expect(r).toMatchObject({
        ok: true,
        value: {
          total_count: PAGE,
          incomplete_results: true,
          indexed: null,
        },
      });
      expect(PacksSql.selectWork(c.sql, "commits")).toBe(failed.retryAt);
      // A push doesn't hurry it: its step is put off to the wait's end, reading nothing.
      h.fail = undefined;
      const next = commits[deep];
      if (next === undefined) throw new Error("no pushed commit");
      h.commits.set(next.oid, next);
      moveMain(c, oid(deep), oid(deep + 1));
      PacksSql.setWork(c.sql, "commits", Date.now() - 1);
      await CommitsOps.walk(c);
      expect(h.logs).toHaveLength(2);
      expect(PacksSql.selectWork(c.sql, "commits")).toBe(failed.retryAt);
      // The hour passes and it fails again: six hours.
      h.fail = 503;
      waited(c);
      await CommitsOps.walk(c);
      const again = CommitsSql.selectWalk(c.sql);
      expect(again.failures).toBe(2);
      expect(again.retryAt ?? 0).toBeGreaterThan(Date.now() + 5 * 60 * 60_000);
      // Then it reads again: from its place, then the pushed commit, its failures forgotten.
      h.fail = undefined;
      waited(c);
      expect(await walkAll(c)).toBe(3);
      expect(h.logs.map((p) => p["start"])).toEqual([
        [oid(deep)],
        [oid(deep - PAGE)],
        [oid(deep - PAGE)],
        [oid(deep - PAGE)],
        [oid(200)],
        [oid(deep + 1)],
      ]);
      expect(CommitsSql.selectWalk(c.sql)).toEqual({
        indexedTip: oid(deep + 1),
        walkTip: null,
        frontier: [],
        failures: 0,
        retryAt: undefined,
      });
      expect(
        await readAction(call(c), "searchCommits", { q: "change" }),
      ).toMatchObject({
        ok: true,
        value: {
          total_count: Math.min(deep + 1, 1000),
          incomplete_results: false,
          indexed: oid(deep + 1),
        },
      });
    });
  });
});

describe("the searchCommits action", () => {
  it("matches words, people, dates, merges and ids, sorts by a date, and refuses what it can't read", async () => {
    const h = history();
    await repository(9403, h);
    await inRepo(9403, async (c) => {
      moveMain(c, ZERO_OID, oid(6));
      await walkAll(c);
      expect((await found(c, { q: "wrap" })).sort((a, b) => a - b)).toEqual([
        2, 3,
      ]);
      expect(await found(c, { q: "author:hubot" })).toEqual([4]);
      expect(await found(c, { q: "author-email:hubot@example.com" })).toEqual([
        4,
      ]);
      expect(await found(c, { q: "committer-name:Mona merge:true" })).toEqual([
        5,
      ]);
      expect(
        await found(c, {
          q: "author-date:2026-01-03..2026-01-05",
          sort: "author-date",
          order: "asc",
        }),
      ).toEqual([2, 3, 4]);
      expect(await found(c, { q: "committer-date:>2026-01-05" })).toEqual([
        6, 5,
      ]);
      expect(await found(c, { q: "committer-date:<2026-01-03" })).toEqual([1]);
      expect(await found(c, { q: "hash:" + oid(4) })).toEqual([4]);
      expect(await found(c, { q: "hash:ffff" })).toEqual([]);
      expect(await found(c, { q: "parent:" + oid(4) })).toEqual([5]);
      expect(await found(c, { q: "tree:" + oid(1002) })).toEqual([2]);
      // Newest committed first without words.
      expect(await found(c, { q: "merge:false", per_page: 2 })).toEqual([6, 4]);
      // A word with a colon that isn't a qualifier is a word.
      expect(await found(c, { q: "fix: footer" })).toEqual([3]);
      // FTS5's syntax in a word is only text.
      expect(await found(c, { q: '"wrap OR' })).toEqual([]);
      const refusals: readonly (readonly [
        Readonly<Record<string, unknown>>,
        number,
      ])[] = [
        [{ q: " " }, 422],
        [{ q: "author-date:yesterday" }, 422],
        [{ q: "merge:maybe" }, 422],
        [{ q: "hash:xyz" }, 422],
        [{ q: "wrap", sort: "stars" }, 422],
        [{ q: "wrap", page: 11, per_page: 100 }, 422],
      ];
      for (const [params, status] of refusals)
        expect(
          await readAction(call(c), "searchCommits", params),
          JSON.stringify(params),
        ).toMatchObject({ ok: false, status });
    });
  });
});
