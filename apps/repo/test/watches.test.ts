// The watches aspect (program notebooks/watches.md, watches-port.md): its globs (lifted from the
// gateway's watches.test.ts), a watch's writes with their versions and the Inbox copy on the outbox
// stream, and ringing over real DO SQL: a ref update through RefsOps.apply arms watches/ring, and a
// step puts one `inbox/delivery` per matched watch, never the pusher's own, paged, wide when the
// update's paths are truncated, and with one engine read when they're unknown.
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import type { Granted } from "@githost/engine/contract";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as AuditActs from "../src/audit/audit-acts.ts";
import * as RepoOps from "../src/repo/repo-ops.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as Watches from "../src/watches/watches.ts";
import {
  keysOf,
  matches,
  normalizeGlob,
  prefixOf,
} from "../src/watches/watches-glob.ts";
import * as WatchesOps from "../src/watches/watches-ops.ts";
import * as WatchesSql from "../src/watches/watches-sql.ts";
import { changedOf } from "../src/git/git-service.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  queued,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const MAIN = "refs/heads/main";
const reader = (id: number) => acting(id, "read");

describe("watch globs", () => {
  it("normalizes: rooted, a trailing / is everything under it, no .., no ** inside a segment", () => {
    expect(normalizeGlob("/AGENTS.md")).toBe("AGENTS.md");
    expect(normalizeGlob("projects/web/")).toBe("projects/web/**");
    expect(normalizeGlob("a/../b")).toBeNull();
    expect(normalizeGlob("a//b")).toBeNull();
    expect(normalizeGlob("a**b")).toBeNull();
    expect(normalizeGlob("")).toBeNull();
    expect(normalizeGlob(3)).toBeNull();
  });

  const cases: [string, string, boolean][] = [
    ["AGENTS.md", "AGENTS.md", true],
    ["AGENTS.md", "docs/AGENTS.md", false],
    ["**/AGENTS.md", "AGENTS.md", true],
    ["**/AGENTS.md", "a/b/AGENTS.md", true],
    ["**/AGENTS.md", "a/b/AGENTS.mdx", false],
    ["src/*.ts", "src/x.ts", true],
    ["src/*.ts", "src/a/x.ts", false],
    ["src/**/*.ts", "src/x.ts", true],
    ["src/**/*.ts", "src/a/b/x.ts", true],
    ["projects/web/**", "projects/web/STATUS.md", true],
    ["projects/web/**", "projects/web", false],
    ["projects/web/**", "projects/website/x", false],
    ["issues/?.md", "issues/3.md", true],
    ["issues/?.md", "issues/30.md", false],
    ["**", "anything/at/all", true],
    ["a.b", "axb", false],
  ];
  it.each(cases)("%s against %s: %s", (glob, path, want) => {
    expect(matches(glob, path)).toBe(want);
  });

  it("a matching glob's prefix is always among the path's keys", () => {
    for (const [glob, path, want] of cases)
      if (want) expect(keysOf(path)).toContain(prefixOf(glob));
  });

  it("prefixes: the literal directories before the first wildcard, or the whole path", () => {
    expect(prefixOf("AGENTS.md")).toBe("AGENTS.md");
    expect(prefixOf("**/AGENTS.md")).toBe("");
    expect(prefixOf("projects/web/**")).toBe("projects/web/");
    expect(prefixOf("src/*.ts")).toBe("src/");
    expect(keysOf("a/b/c.md")).toEqual(["", "a/", "a/b/", "a/b/c.md"]);
  });
});

/** What the outbox holds, by destination account: each item's JSON, in seq order. */
function outbox(
  access: Repo.ContextAccess,
): Map<number, Record<string, unknown>[]> {
  const rows = ReplicationOps.pending(access.context)
    .filter((r) => r.dest.startsWith("inbox:"))
    .sort((a, b) => (a.dest < b.dest ? -1 : a.dest > b.dest ? 1 : 0));
  const out = new Map<number, Record<string, unknown>[]>();
  for (const r of rows) {
    const id = Number(r.dest.slice("inbox:".length));
    const list = out.get(id) ?? [];
    const v: unknown = JSON.parse(r.event);
    if (typeof v === "object" && v !== null)
      list.push(v as Record<string, unknown>);
    out.set(id, list);
  }
  return out;
}

/** The watch deliveries the outbox holds for `accountId`. */
function rings(
  access: Repo.ContextAccess,
  accountId: number,
): Inbox.Delivery[] {
  return (outbox(access).get(accountId) ?? [])
    .filter((e) => e.type === "inbox/delivery")
    .map((e) => e.delivery as Inbox.Delivery)
    .filter((d) => d.reason === "watch");
}

/** Move `name` from `old` to `next` as `by`, changing `changed`, through the one door. */
function push(
  access: Repo.ContextAccess,
  by: number,
  name: string,
  old: string,
  next: string,
  changed: Refs.Changed | null,
  forced = false,
): void {
  // The ref is where the push saw it (a fixture's history starts there).
  if (old !== ZERO_OID)
    access.context.sql.exec(
      "INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
      name,
      old,
    );
  const [result] = access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: next, forced, changed }],
      {
        act: actOf(by),
        reason: "push",
        session: null,
      },
      T0,
      true,
    ),
  );
  if (result?.ok !== true)
    throw new Error("the push was refused: " + JSON.stringify(result));
}

const paths = (...p: string[]): Refs.Changed => ({
  paths: p,
  reverted: [],
  oids: null,
  truncated: false,
});

/** Run watches/ring until nothing waits (each step bounded); how many steps it took. */
async function ringAll(access: Repo.ContextAccess): Promise<number> {
  let steps = 0;
  while (await WatchesOps.ringStep(access, T0 + 1)) steps += 1;
  return steps + 1;
}

/** `access` with its engine replaced. */
function withEngine(
  access: Repo.ContextAccess,
  engine: Engine.Port,
): Repo.ContextAccess {
  return {
    ...access,
    context: { ...access.context, ports: { ...access.context.ports, engine } },
  };
}

describe("watches: a watch's writes", () => {
  it("puts, lists and reads the caller's own; the Inbox copy follows on the stream", async () => {
    await withCollab((access) => {
      const put = WatchesOps.put(
        access,
        reader(PERSON),
        "agents",
        { ref: null, paths: ["/AGENTS.md", "projects/web/"] },
        T0,
      );
      expect(put.created).toBe(true);
      expect(put.watch).toMatchObject({
        accountId: PERSON,
        watchId: "agents",
        ref: null,
        paths: ["AGENTS.md", "projects/web/**"],
      });
      expect(
        WatchesOps.list(access, reader(PERSON)).watches.map((w) => w.watchId),
      ).toEqual(["agents"]);
      expect(WatchesOps.list(access, reader(OTHER)).watches).toEqual([]);
      expect(
        thrown(() => WatchesOps.read(access, reader(OTHER), "agents")).status,
      ).toBe(404);
      const branch = WatchesOps.put(
        access,
        reader(PERSON),
        "web",
        { ref: "feature", paths: ["src/*.ts"] },
        T0,
      );
      expect(branch.watch.ref).toBe("refs/heads/feature");
      expect(
        outbox(access)
          .get(PERSON)
          ?.map((e) => e.type),
      ).toEqual(["inbox/watch-put", "inbox/watch-put"]);
      expect(outbox(access).get(PERSON)?.[0]?.watch).toEqual({
        repoId: 1001,
        watchId: "agents",
        ref: null,
        paths: ["AGENTS.md", "projects/web/**"],
      });
    });
  });

  it("refuses a bad glob, too many globs, a bad id, and past the repository's cap", async () => {
    await withCollab((access) => {
      const me = reader(PERSON);
      expect(
        thrown(() =>
          WatchesOps.put(access, me, "w", { ref: null, paths: ["a/../b"] }, T0),
        ).status,
      ).toBe(422);
      expect(
        thrown(() =>
          WatchesOps.put(access, me, "w", { ref: null, paths: [] }, T0),
        ).status,
      ).toBe(422);
      const eleven = Array.from(
        { length: 11 },
        (_, i) => "d" + String(i) + "/**",
      );
      expect(
        thrown(() =>
          WatchesOps.put(access, me, "w", { ref: null, paths: eleven }, T0),
        ).status,
      ).toBe(422);
      expect(
        thrown(() =>
          WatchesOps.put(access, me, "-w", { ref: null, paths: ["a"] }, T0),
        ).status,
      ).toBe(422);
      // 100 watches of 10 globs fill the repository; a 1,001st glob is refused, a replacement isn't.
      const ten = Array.from({ length: 10 }, (_, i) => "d" + String(i) + "/**");
      for (let i = 0; i < 100; i++)
        WatchesOps.put(
          access,
          reader(1000 + i),
          "w",
          { ref: null, paths: ten },
          T0,
        );
      expect(
        thrown(() =>
          WatchesOps.put(access, me, "w", { ref: null, paths: ["x"] }, T0),
        ).status,
      ).toBe(422);
      expect(
        WatchesOps.put(
          access,
          reader(1000),
          "w",
          { ref: null, paths: ten.slice(0, 9) },
          T0,
        ).created,
      ).toBe(false);
      expect(
        WatchesOps.put(access, me, "w", { ref: null, paths: ["x"] }, T0)
          .created,
      ).toBe(true);
    });
  });

  it("keeps a replaced or removed watch as a version, and restores it (also after removal)", async () => {
    await withCollab((access) => {
      const me = reader(PERSON);
      WatchesOps.put(access, me, "w", { ref: null, paths: ["a/**"] }, T0);
      WatchesOps.put(access, me, "w", { ref: "dev", paths: ["b/**"] }, T0 + 1);
      WatchesOps.remove(access, me, "w", T0 + 2);
      expect(
        thrown(() => WatchesOps.remove(access, me, "w", T0 + 3)).status,
      ).toBe(404);
      const vs = WatchesOps.versions(access, me, "w", { limit: 10 });
      expect(vs.map((v) => v.reason)).toEqual(["delete", "edit"]);
      expect(
        WatchesOps.versions(access, reader(OTHER), "w", { limit: 10 }),
      ).toEqual([]);
      const first = vs.at(-1);
      if (first === undefined) throw new Error("no version");
      const back = WatchesOps.restore(access, me, "w", first.version, T0 + 4);
      expect(back).toMatchObject({
        created: true,
        watch: { ref: null, paths: ["a/**"] },
      });
      expect(
        WatchesSql.select(access.context.sql, {
          accountId: PERSON,
          watchId: "w",
        })?.paths,
      ).toEqual(["a/**"]);
      expect(
        outbox(access)
          .get(PERSON)
          ?.map((e) => e.type),
      ).toEqual([
        "inbox/watch-put",
        "inbox/watch-put",
        "inbox/watch-delete",
        "inbox/watch-put",
      ]);
      // A version arms the retention sweep once.
      expect(
        queued(access).filter((m) => m.type === "watches/sweep"),
      ).toHaveLength(1);
    });
  });
});

describe("watches: a purged repository", () => {
  it("tells every watcher's Inbox to drop its copies when the purge begins, and not before", async () => {
    await withCollab((access) => {
      const { context } = access;
      const put = (who: number, id: string) =>
        WatchesOps.put(
          access,
          reader(who),
          id,
          { ref: null, paths: ["docs/"] },
          T0,
        );
      put(PERSON, "a");
      put(PERSON, "b");
      put(OTHER, "c");
      const deletes = (who: number) =>
        (outbox(access).get(who) ?? [])
          .filter((e) => e.type === "inbox/watch-delete")
          .map((e) => e.watch);
      AuditActs.byNobody(context, { now: T0 }, () => {
        RepoSql.setState(context.sql, "deleted", T0);
        RepoSql.insertDeletion(
          context.sql,
          { repoId: 1001, byId: PERSON, lastSeq: 0, restorableUntil: T0 + 1 },
          T0,
        );
      });
      // Deleted, still restorable: the watches stay, and so do their copies.
      expect(deletes(PERSON)).toEqual([]);
      expect(
        AuditActs.byNobody(context, { now: T0 + 2 }, () =>
          RepoOps.beginPurge(context, null, T0 + 2),
        ),
      ).toBe(true);
      expect(deletes(PERSON)).toEqual([
        { repoId: 1001, watchId: "a" },
        { repoId: 1001, watchId: "b" },
      ]);
      expect(deletes(OTHER)).toEqual([{ repoId: 1001, watchId: "c" }]);
    });
  });
});

describe("watches: ringing", () => {
  it("a matching push by someone else rings once per watch; one that doesn't match, or is the watcher's own, doesn't", async () => {
    await withCollab(async (access) => {
      WatchesOps.put(
        access,
        reader(PERSON),
        "agents",
        { ref: null, paths: ["**/AGENTS.md"] },
        T0,
      );
      WatchesOps.put(
        access,
        reader(AGENT),
        "src",
        { ref: null, paths: ["src/"] },
        T0,
      );
      push(access, OTHER, MAIN, A, B, paths("AGENTS.md", "docs/x.md"));
      push(access, PERSON, MAIN, B, C, paths("AGENTS.md"));
      // Two pushes, one message: the mark coalesces them.
      expect(
        queued(access).filter((m) => m.type === "watches/ring"),
      ).toHaveLength(1);
      await ringAll(access);
      const got = rings(access, PERSON);
      expect(got).toHaveLength(1);
      const d = got[0];
      expect(d?.watch).toEqual({
        watchId: "agents",
        ref: MAIN,
        before: A,
        after: B,
        paths: ["AGENTS.md"],
        total: 1,
      });
      expect(d?.subject).toEqual({
        type: "Commit",
        title: "AGENTS.md changed on main",
        url: "/repos/1001/compare/" + A + "..." + B,
      });
      expect(d?.repo).toEqual({
        repoId: 1001,
        tenantId: 11,
        visibility: "public",
      });
      expect(d?.actor).toEqual({
        accountId: OTHER,
        kind: "User",
        ownerId: null,
      });
      expect(d?.admin).toBe(false);
      expect(rings(access, AGENT)).toEqual([]);
      expect(
        access.context.sql.exec("SELECT seq FROM watch_pending").toArray(),
      ).toEqual([]);
      expect(
        access.context.sql
          .exec<{ ring: number | null }>("SELECT ring FROM watches_marks")
          .one().ring,
      ).toBeNull();
    });
  });

  it("a branch watch hears its branch only; a default-branch watch hears the default branch only", async () => {
    await withCollab(async (access) => {
      WatchesOps.put(
        access,
        reader(PERSON),
        "dev",
        { ref: "dev", paths: ["**"] },
        T0,
      );
      WatchesOps.put(
        access,
        reader(AGENT),
        "main",
        { ref: null, paths: ["**"] },
        T0,
      );
      push(access, OTHER, "refs/heads/dev", ZERO_OID, B, paths("x"));
      push(access, OTHER, "refs/heads/other", ZERO_OID, B, paths("x"));
      push(access, OTHER, MAIN, ZERO_OID, A, paths("y"));
      await ringAll(access);
      expect(rings(access, PERSON).map((d) => d.watch?.ref)).toEqual([
        "refs/heads/dev",
      ]);
      expect(rings(access, AGENT).map((d) => d.watch?.ref)).toEqual([MAIN]);
      // A deleted branch, a tag and the merge queue's refs never ring.
      push(access, OTHER, "refs/heads/dev", B, ZERO_OID, null);
      push(
        access,
        OTHER,
        "refs/heads/gh-readonly-queue/main/pr-1-x",
        ZERO_OID,
        B,
        paths("x"),
      );
      expect(
        access.context.sql.exec("SELECT seq FROM watch_pending").toArray(),
      ).toEqual([]);
    });
  });

  it("names each path's blob as a facet when the push said them, so a change set back can settle as none", async () => {
    await withCollab(async (access) => {
      WatchesOps.put(
        access,
        reader(PERSON),
        "w",
        { ref: null, paths: ["src/**"] },
        T0,
      );
      const o1 = "1".repeat(40);
      const o2 = "2".repeat(40);
      push(access, OTHER, MAIN, A, B, {
        paths: ["src/a.ts", "README.md"],
        reverted: [],
        oids: [
          [o1, o2],
          [o1, o2],
        ],
        truncated: false,
      });
      await ringAll(access);
      expect(rings(access, PERSON)[0]?.state).toEqual({
        v: T0,
        now: { "path:src/a.ts": o2 },
        was: { "path:src/a.ts": o1 },
      });
    });
  });

  it("pages: more than RING_PAGE matched watches ring over several steps, each watch once", async () => {
    await withCollab(async (access) => {
      const n = Watches.RING_PAGE + 7;
      for (let i = 0; i < n; i++)
        WatchesOps.put(
          access,
          reader(2000 + i),
          "w",
          { ref: null, paths: ["AGENTS.md"] },
          T0,
        );
      push(access, OTHER, MAIN, A, B, paths("AGENTS.md"));
      expect(await ringAll(access)).toBe(2);
      const all = [...outbox(access).entries()].filter(([, items]) =>
        items.some((e) => e.type === "inbox/delivery"),
      );
      expect(all).toHaveLength(n);
    });
  });

  it("a truncated push rings every watch on the ref, matched or not (wide), never the pusher", async () => {
    await withCollab(async (access) => {
      WatchesOps.put(
        access,
        reader(PERSON),
        "w",
        { ref: null, paths: ["docs/**"] },
        T0,
      );
      WatchesOps.put(
        access,
        reader(AGENT),
        "w",
        { ref: null, paths: ["src/**"] },
        T0,
      );
      WatchesOps.put(
        access,
        reader(OTHER),
        "w",
        { ref: null, paths: ["src/**"] },
        T0,
      );
      push(access, OTHER, MAIN, A, B, {
        paths: ["src/a.ts"],
        reverted: [],
        oids: null,
        truncated: true,
      });
      await ringAll(access);
      expect(rings(access, PERSON)[0]?.watch?.paths).toEqual([]);
      expect(rings(access, PERSON)[0]?.subject.title).toBe(
        "Watched files changed on main",
      );
      expect(rings(access, AGENT)[0]?.watch?.paths).toEqual(["src/a.ts"]);
      expect(rings(access, AGENT)[0]?.state).toEqual({
        v: T0,
        now: { range: B },
        was: { range: A },
      });
      expect(rings(access, OTHER)).toEqual([]);
    });
  });

  it("a wide page is never short for the pusher's own watches: they're left out before the LIMIT", async () => {
    await withCollab(async (access) => {
      for (const id of ["p1", "p2"])
        WatchesOps.put(
          access,
          reader(OTHER),
          id,
          { ref: null, paths: ["x/**"] },
          T0,
        );
      const others = Array.from({ length: 60 }, (_, i) => 1000 + i);
      for (const id of others)
        WatchesOps.put(
          access,
          reader(id),
          "w",
          { ref: null, paths: ["x/**"] },
          T0,
        );
      push(access, OTHER, MAIN, A, B, {
        paths: [],
        reverted: [],
        oids: null,
        truncated: true,
      });
      await ringAll(access);
      expect(
        others.filter((id) => rings(access, id).length === 1),
      ).toHaveLength(60);
      expect(rings(access, OTHER)).toEqual([]);
    });
  });

  it("unknown paths on an update that may rewrite history ring wide, with no engine read", async () => {
    await withCollab(async (outer) => {
      let calls = 0;
      const access = withEngine(outer, {
        ...noEngine,
        code(): Promise<never> {
          calls += 1;
          return Promise.reject(new Error("not asked"));
        },
      });
      WatchesOps.put(
        access,
        reader(PERSON),
        "w",
        { ref: null, paths: ["AGENTS.md"] },
        T0,
      );
      push(access, OTHER, MAIN, A, B, null, true);
      await ringAll(access);
      expect(calls).toBe(0);
      expect(rings(access, PERSON)).toHaveLength(1);
      expect(rings(access, PERSON)[0]?.watch?.paths).toEqual([]);
    });
  });

  it("unknown paths: one engine read (merge base..after), then rings what it said", async () => {
    await withCollab(async (outer) => {
      const calls: { action: string; params: unknown }[] = [];
      const access = withEngine(outer, {
        ...noEngine,
        code<T>(
          _g: Granted,
          action: string,
          params: Readonly<Record<string, unknown>>,
        ): Promise<Engine.Answer<T>> {
          calls.push({ action, params });
          const value = { paths: { paths: ["AGENTS.md"], truncated: false } };
          return Promise.resolve({ ok: true, value: value as T });
        },
      });
      WatchesOps.put(
        access,
        reader(PERSON),
        "w",
        { ref: null, paths: ["AGENTS.md"] },
        T0,
      );
      push(access, OTHER, MAIN, A, B, null);
      await ringAll(access);
      expect(calls).toEqual([
        {
          action: "mergeability",
          params: {
            ours: A,
            theirs: B,
            methods: [],
            paths: Watches.CHANGED_MAX,
          },
        },
      ]);
      expect(rings(access, PERSON).map((d) => d.watch?.paths)).toEqual([
        ["AGENTS.md"],
      ]);
    });
  });

  it("unknown paths the engine refuses, or keeps failing to read, ring wide", async () => {
    await withCollab(async (outer) => {
      const refusing = withEngine(outer, {
        ...noEngine,
        code<T>(): Promise<Engine.Answer<T>> {
          return Promise.resolve({
            ok: false,
            status: 422,
            message: "merge base too far",
          });
        },
      });
      WatchesOps.put(
        refusing,
        reader(PERSON),
        "w",
        { ref: null, paths: ["AGENTS.md"] },
        T0,
      );
      push(refusing, OTHER, MAIN, A, B, null);
      await ringAll(refusing);
      expect(rings(refusing, PERSON)).toHaveLength(1);
      let tries = 0;
      const failing = withEngine(outer, {
        ...noEngine,
        code(): Promise<never> {
          tries += 1;
          return Promise.reject(new Error("engine unreachable"));
        },
      });
      push(failing, OTHER, MAIN, B, C, null);
      // The steps run by hand here: the push's own message, due by the real clock, would cover the
      // retry asked for at this test's T0 (one message waits per kind).
      failing.context.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'watches/ring'",
      );
      for (let i = 0; i < 4; i++) {
        expect(await WatchesOps.ringStep(failing, T0)).toBe(true);
        expect(rings(failing, PERSON)).toHaveLength(1);
      }
      // A failed read is tried again after a pause, not at once.
      expect(
        queued(failing).filter(
          (m) => m.type === "watches/ring" && m.scheduled === T0 + 30_000,
        ).length,
      ).toBeGreaterThan(0);
      expect(await WatchesOps.ringStep(failing, T0)).toBe(false);
      expect(tries).toBe(5);
      expect(rings(failing, PERSON)).toHaveLength(2);
    });
  });

  it("a server-side commit's edits ring as a push's paths do (RefsOps.apply carries them)", async () => {
    await withCollab(async (access) => {
      WatchesOps.put(
        access,
        reader(PERSON),
        "w",
        { ref: null, paths: ["plans/*.md"] },
        T0,
      );
      push(access, OWNER, MAIN, A, B, paths("plans/q1.md", "plans/q2.md", "x"));
      await ringAll(access);
      expect(rings(access, PERSON)[0]?.watch).toMatchObject({
        paths: ["plans/q1.md", "plans/q2.md"],
        total: 2,
      });
      expect(rings(access, PERSON)[0]?.subject.title).toBe(
        "plans/q1.md and 1 more changed on main",
      );
    });
  });
});

describe("watches: reordering is quiet (the gateway's changed_keys)", () => {
  it("an issue file only reordered rings no one; the ring waits for the record to read the push, up to 30 s", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const D = "d".repeat(40);
      WatchesOps.put(
        access,
        reader(PERSON),
        "issues",
        { ref: null, paths: ["issues/"] },
        T0,
      );
      // The record's rows as its pass leaves them: x's last change was its rank, y's its title.
      const file = (path: string, keys: string) =>
        sql.exec(
          "INSERT INTO record_files (path, project, kind, title, front, body, body_truncated, built_from, changed_keys) VALUES (?, '', 'issue', 'T', '{}', '', 0, ?, ?)",
          path,
          B,
          keys,
        );
      file("issues/x.md", '["rank"]');
      file("issues/y.md", '["#title"]');
      const readTo = (oid: string) =>
        sql.exec(
          "INSERT INTO record_meta (k, v) VALUES ('issues_from', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
          oid,
        );
      readTo(B);
      push(access, OTHER, MAIN, A, B, paths("issues/x.md"));
      await ringAll(access);
      expect(rings(access, PERSON)).toEqual([]);
      expect(sql.exec("SELECT seq FROM watch_pending").toArray()).toEqual([]);

      // Not read yet: the step waits, and looks again in 2 s.
      push(access, OTHER, MAIN, B, C, paths("issues/x.md", "issues/y.md"));
      // Run by hand at this test's T0: the push's own message, due by the real clock, would cover
      // the look asked for at T0 + 2 s (one message waits per kind).
      sql.exec("DELETE FROM actor_queue WHERE type = 'watches/ring'");
      expect(await WatchesOps.ringStep(access, T0 + 1)).toBe(false);
      expect(rings(access, PERSON)).toEqual([]);
      expect(sql.exec("SELECT seq FROM watch_pending").toArray()).toHaveLength(
        1,
      );
      expect(
        sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'watches/ring'",
          )
          .toArray()
          .map((r) => r.scheduled),
      ).toContain(T0 + 1 + 2_000);
      readTo(C);
      await WatchesOps.ringStep(access, T0 + 2);
      expect(
        rings(access, PERSON).map((d) => [d.watch?.after, d.watch?.paths]),
      ).toEqual([[C, ["issues/y.md"]]]);

      // Never read: past 30 s it rings as it would without the record.
      push(access, OTHER, MAIN, C, D, paths("issues/x.md"));
      expect(await WatchesOps.ringStep(access, T0 + 29_000)).toBe(false);
      await WatchesOps.ringStep(access, T0 + 30_001);
      expect(
        rings(access, PERSON).map((d) => [d.watch?.after, d.watch?.paths]),
      ).toEqual([
        [C, ["issues/y.md"]],
        [D, ["issues/x.md"]],
      ]);
    });
  });
});

describe("watches: what a push says changed", () => {
  it("counts 200 or more set-back paths as truncated: the engine stops listing them there", () => {
    const tip = (n: number) => ({
      ref: MAIN,
      paths: ["a.ts"],
      reverted: Array.from({ length: n }, (_, i) => "r/" + String(i)),
      truncated: false,
    });
    expect(changedOf(tip(199))?.truncated).toBe(false);
    expect(changedOf(tip(200))?.truncated).toBe(true);
  });

  it("keeps at most CHANGED_MAX blob ids with the paths of a pending update", async () => {
    await withCollab(async (access) => {
      WatchesOps.put(
        access,
        reader(PERSON),
        "w",
        { ref: null, paths: ["**"] },
        T0,
      );
      const n = Watches.CHANGED_MAX + 5;
      push(access, OTHER, MAIN, A, B, {
        paths: Array.from({ length: n }, (_, i) => "f/" + String(i)),
        reverted: [],
        oids: Array.from({ length: n }, (): readonly [string, string] => [
          B,
          C,
        ]),
        truncated: false,
      });
      const row = access.context.sql
        .exec<{ paths: string; oids: string }>(
          "SELECT paths, oids FROM watch_pending",
        )
        .one();
      expect(JSON.parse(row.paths)).toHaveLength(Watches.CHANGED_MAX);
      expect(JSON.parse(row.oids)).toHaveLength(Watches.CHANGED_MAX);
    });
  });
});
