// GitHub's git database writes on the Repo object (objects-ops.ts), over real DO SQL with a fake
// engine: what's made is kept, counted and forgotten, and a ref is pointed only at what this
// repository has, through the receive a push goes through. The git itself is crates/engine make.rs's.
import type {
  CodeAction,
  CodeActions,
  Granted,
  ReceiveAnswer,
} from "@githost/engine/contract";
import type { Claims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Objects from "../src/objects/objects.ts";
import { MADE_KEPT_MS, MAX_UNUSED_OBJECTS } from "../src/objects/objects.ts";
import * as ObjectsActor from "../src/objects/objects-actor.ts";
import * as ObjectsOps from "../src/objects/objects-ops.ts";
import * as ObjectsSql from "../src/objects/objects-sql.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import { visibleAmong, visibleQueries } from "../src/packs/readable-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  OWNER,
  eventTypes,
  queued,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

const MAIN = "a".repeat(40);
const BLOB = "1".repeat(40);
const TREE = "2".repeat(40);
const COMMIT = "3".repeat(40);
const STRANGER = "4".repeat(40);
const MISSING = "5".repeat(40);

const owner: Claims = {
  kind: "user",
  id: OWNER,
  login: "octo",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};

interface World {
  readonly access: Repo.ContextAccess;
  readonly calls: [string, Engine.Params][];
  readonly reserved: number[];
  /** What the engine finds stored, by id. */
  readonly kinds: Map<string, "commit" | "tree" | "blob">;
  /** The commits a tip reaches, besides the tips. */
  readonly reached: Set<string>;
  /** Run as the engine makes an object. */
  during: () => void;
  /** What `make` answers instead of making, when set: the engine's refusal. */
  refuse: Engine.Answer<unknown> | null;
}

/** A repository with main at MAIN in one pack, and an engine that makes BLOB, TREE and COMMIT. */
function world(base: Repo.ContextAccess): World {
  const { context } = base;
  context.sql.exec(
    "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
    MAIN,
  );
  PacksSql.insert(
    context.sql,
    {
      key: "r1001/0.pack",
      objects: 3,
      bytes: 300,
      agent: "octo",
      cut: null,
      merged: null,
    },
    PacksSql.UNCOUNTED,
    0,
  );
  const calls: [string, Engine.Params][] = [];
  const reserved: number[] = [];
  const kinds: World["kinds"] = new Map([
    [MAIN, "commit"],
    [STRANGER, "commit"],
  ]);
  const reached = new Set<string>();
  const w: Pick<World, "during" | "refuse"> = {
    during: () => {},
    refuse: null,
  };
  const made = {
    blob: { oid: BLOB, names: [] },
    tree: { oid: TREE, names: [BLOB] },
    commit: { oid: COMMIT, names: [TREE, MAIN] },
  };
  const code = (
    action: CodeAction,
    params: Engine.Params,
  ): Engine.Answer<unknown> => {
    calls.push([action, params]);
    if (action === "make") {
      w.during();
      if (w.refuse !== null) return w.refuse;
      const { kind } = params["object"] as Objects.MakeObject;
      if (kind === "tag") throw new Error("no tags here");
      kinds.set(made[kind].oid, kind);
      const value: CodeActions["make"]["answer"] = {
        ...made[kind],
        kind,
        pack: {
          key: String(params["key"]),
          objects: 1,
          bytes: 100,
        },
        value: null,
      };
      return { ok: true, value };
    }
    if (action !== "reach") throw new Error("unexpected " + action);
    const oid = String(params["oid"]);
    const value: CodeActions["reach"]["answer"] = {
      kind: kinds.get(oid) ?? null,
      known: reached.has(oid),
      forward: params["old"] === undefined ? null : oid === COMMIT,
    };
    return { ok: true, value };
  };
  const engine: Engine.Port = {
    ...noEngine,
    // The fake's answers are the engine's JSON, which the caller types.
    code: <T>(_: Granted, action: CodeAction, params: Engine.Params) =>
      Promise.resolve(code(action, params) as Engine.Answer<T>),
    receiveNothing: (head) => {
      calls.push(["receive", { commands: head.commands }]);
      const answer: ReceiveAnswer = {
        kind: "received",
        error: null,
        stored: false,
        objects: 0,
        bytes: 0,
        duplicates: 0,
        tips: head.commands.map((c) => ({
          oid: c.new,
          kind: kinds.get(c.new) ?? "commit",
          peeled: null,
        })),
        used: head.scope.keys,
        commits: [],
        cut: { bottom: [], heads: [] },
        protected: [],
        forgotten: [],
      };
      return Promise.resolve(answer);
    },
  };
  return Object.assign(w, {
    calls,
    reserved,
    kinds,
    reached,
    access: {
      claims: owner,
      iss: "auth" as const,
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine,
          tenant: {
            ...context.ports.tenant,
            reserve: async (_: number, r: { bytes: number }) => {
              reserved.push(r.bytes);
              return { ok: true as const, reservationId: "res-1" };
            },
          },
        },
      },
    },
  });
}

const blob: Objects.Ask = { kind: "blob", content: "a", encoding: "utf-8" };
const tree: Objects.Ask = {
  kind: "tree",
  base: null,
  entries: [{ path: "a.md", mode: "100644", sha: BLOB }],
};
const commit = (parent: string): Objects.Ask => ({
  kind: "commit",
  tree: TREE,
  parents: [parent],
  message: "m",
});
const make = (w: World, object: Objects.Ask): Promise<Objects.Made> =>
  ObjectsOps.make(w.access, { object, api: "https://x/api" }, 10);
const point = (
  w: World,
  ref: string,
  oid: string,
  how: { create?: boolean; force?: boolean } = {},
) =>
  ObjectsOps.point(w.access, {
    ref,
    oid,
    create: how.create ?? true,
    force: how.force ?? false,
  });

async function refused(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpError) return `${String(e.status)} ${e.message}`;
    throw e;
  }
  throw new Error("expected a refusal");
}

const rows = (w: World) =>
  w.access.context.sql
    .exec<{ oid: string; objects: number; bytes: number }>(
      "SELECT oid, objects, bytes FROM made_objects ORDER BY oid",
    )
    .toArray();

const settled = (w: World): number[] =>
  w.access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'packs/settle' ORDER BY messageId",
    )
    .toArray()
    .map((r) => (JSON.parse(r.payload) as { bytes: number }).bytes);

afterEach(() => vi.restoreAllMocks());

describe("POST /objects", () => {
  it("asks every root a read by id or a ref write looks for by index, never by reading the table", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { context } = w.access;
      const plan = (queries: readonly string[]) =>
        context.sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN " + PacksSql.rootsAmongSql(queries),
            JSON.stringify([MAIN]),
          )
          .toArray()
          .map((r) => r.detail)
          .filter(
            (d) => !d.startsWith("CORRELATED") && !d.includes("DISTINCT"),
          );
      return {
        readable: plan([...RefsSql.ROOTS, ...PullsSql.ROOTS]),
        visible: plan(visibleQueries(context.entity.repoId)),
      };
    });
    for (const steps of [out.readable, out.visible]) {
      // The ids themselves, then a SEARCH by index or key for each root query: no SCAN of a root table.
      expect(steps[0]).toMatch(/^SCAN j\b/);
      expect(steps.slice(1).length).toBeGreaterThan(0);
      for (const step of steps.slice(1))
        expect(step).toMatch(
          /^SEARCH \w+ USING ((COVERING )?INDEX |INTEGER PRIMARY KEY )/,
        );
    }
  });

  it("counts as a root a clone reaches a ref's commit or tag target, never a review ref's", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/tags/v1', ?, ?), ('refs/reviews/1/head', ?, NULL)",
        BLOB,
        TREE,
        STRANGER,
      );
      return [
        ...visibleAmong(w.access.context, [
          MAIN,
          BLOB,
          TREE,
          STRANGER,
          MISSING,
        ]),
      ].sort();
    });
    expect(out).toEqual([MAIN, BLOB, TREE].sort());
  });

  it("marks the hidden packs for a ref only when what it points at may name what they alone hold", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      const add = (key: string, stray: readonly string[], hidden = false) =>
        PacksSql.insert(
          sql,
          {
            key,
            objects: 1,
            bytes: 100,
            agent: "octo",
            cut: null,
            merged: null,
            stray,
            hidden,
          },
          PacksSql.UNCOUNTED,
          0,
        );
      add("r1001/hidden.pack", [], true);
      const marked = () =>
        PacksSql.select(sql).find((p) => p.key === "r1001/hidden.pack")
          ?.stray ?? [];
      const clear = () =>
        sql.exec(
          "UPDATE packs SET stray = NULL WHERE key = 'r1001/hidden.pack'",
        );
      w.reached.add(STRANGER);
      // A root a clone reaches already: nothing new to reach.
      await point(w, "refs/heads/again", MAIN);
      const atRoot = marked();
      // A commit the receive found in unmarked packs alone.
      await point(w, "refs/heads/stranger", STRANGER);
      const inClosed = marked();
      // Another, relying on a pack a refused push left: it may name what only a hidden one holds.
      add("r1001/refused.pack", [MISSING]);
      const other = "6".repeat(40);
      w.kinds.set(other, "commit");
      w.reached.add(other);
      await point(w, "refs/heads/other", other);
      const onRefused = marked();
      clear();
      return { atRoot, inClosed, onRefused };
    });
    expect(out.atRoot).toEqual([]);
    expect(out.inClosed).toEqual([]);
    expect(out.onRefused).toEqual([PacksSql.UNKNOWN_TIP]);
  });

  it("in a fork, fences out what's borrowed from a repository its writer can't read, asking only when an id is named", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { context } = w.access;
      const { sql } = context;
      ForksSql.setNetwork(sql, 77);
      const own = `r${String(context.entity.repoId)}/`;
      const add = (key: string) =>
        PacksSql.insert(
          sql,
          {
            key,
            objects: 1,
            bytes: 100,
            agent: "fork",
            cut: null,
            merged: null,
          },
          PacksSql.UNCOUNTED,
          0,
        );
      add("r7/parent.pack");
      add("r8/grandparent.pack");
      const asked: number[] = [];
      const as = (readable: ReadonlySet<number>): Repo.ContextAccess => ({
        ...w.access,
        context: {
          ...context,
          ports: {
            ...context.ports,
            forks: {
              ...context.ports.forks,
              lend: (owner: number) => {
                asked.push(owner);
                return Promise.resolve(
                  readable.has(owner) ? { keys: [] } : ("unreadable" as const),
                );
              },
            },
          },
        },
      });
      const fenced = () =>
        w.calls
          .filter(([a]) => a === "make")
          .map(([, p]) => ({
            unreadable: p["unreadable"],
            lent: p["lent"],
            reach: p["reach"],
          }))
          .at(-1);
      // The fork's last scan, whose reachable set says what of the lent packs is its own.
      PacksSql.setReach(sql, { key: `${own}scan.reach`, seq: 1 }, 0);
      const made = (access: Repo.ContextAccess, object: Objects.Ask) =>
        ObjectsOps.make(access, { object, api: "https://x/api" }, 10);
      await made(as(new Set([8])), blob);
      const byContent = { asked: [...asked], fenced: fenced() };
      await made(as(new Set([8])), tree);
      const byId = {
        asked: [...asked].sort((a, b) => a - b),
        fenced: fenced(),
      };
      asked.length = 0;
      await made(as(new Set([7, 8])), tree);
      const reading = {
        asked: [...asked].sort((a, b) => a - b),
        fenced: fenced(),
      };
      for (const n of [9, 10, 11]) add(`r${String(n)}/more.pack`);
      asked.length = 0;
      const deep = await refused(made(as(new Set([7, 8, 9, 10, 11])), tree));
      return { own, byContent, byId, reading, deep, deepAsked: asked.length };
    });
    expect(out.own).not.toBe("r7/");
    // Content alone names nothing: nobody is asked.
    const none = { unreadable: [], lent: undefined, reach: undefined };
    expect(out.byContent).toEqual({ asked: [], fenced: none });
    // The parent can't be read by this writer: what only its packs hold is answered as not here,
    // but for what the fork's own last scan reached (make.rs `lent`).
    expect(out.byId).toEqual({
      asked: [7, 8],
      fenced: {
        unreadable: [],
        lent: ["r7/parent.pack"],
        reach: `${out.own}scan.reach`,
      },
    });
    expect(out.reading).toEqual({ asked: [7, 8], fenced: none });
    // Past MAX_LENDERS nobody is asked: the route's bound (objects-routes.ts) counts at most 4.
    expect(out.deepAsked).toBe(0);
    expect(out.deep).toMatch(
      /^422 this fork's history is held by more repositories/,
    );
  });

  it("fences out the packs a reader mayn't be given, never one only what's made here marks", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      const add = (key: string, stray: readonly string[], hidden = false) =>
        PacksSql.insert(
          sql,
          {
            key,
            objects: 1,
            bytes: 100,
            agent: "octo",
            cut: null,
            merged: null,
            stray,
            hidden,
          },
          PacksSql.UNCOUNTED,
          0,
        );
      add("r1001/unknown.pack", [PacksSql.UNKNOWN_TIP]);
      add("r1001/moved.pack", [PacksSql.MOVED_TIP]);
      add("r1001/refused.pack", [MISSING]);
      add("r1001/hidden.pack", [], true);
      await make(w, blob);
      await make(w, tree);
      await make(w, commit(MAIN));
      const fenced = w.calls
        .filter(([a]) => a === "make")
        .map(([, p]) => p["unreadable"]);
      const marked = () =>
        PacksSql.select(sql).find((p) => p.key === "r1001/hidden.pack")?.stray;
      const before = marked();
      await point(w, "refs/heads/topic", COMMIT);
      return { fenced, before, after: marked() };
    });
    // Each make's: the made blob's and tree's packs, marked by what's made here, are named freely.
    expect(out.fenced).toEqual(
      Array.from({ length: 3 }, () => [
        "r1001/unknown.pack",
        "r1001/refused.pack",
      ]),
    );
    // A ref at what's made may reach into a hidden pack through what it names: the write marks it.
    expect(out.before).toBeUndefined();
    expect(out.after).toEqual([PacksSql.UNKNOWN_TIP]);
  });

  it("keeps what's made as one root, charged to the payer, until a ref lands on it", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await make(w, blob);
      await make(w, tree);
      await make(w, commit(MAIN));
      const kept = rows(w);
      const charged = settled(w);
      const { sql } = w.access.context;
      const stray = (): unknown[] =>
        PacksSql.select(sql).flatMap((p) => p.stray ?? []);
      const unreached = stray();
      const at = await point(w, "refs/heads/topic", COMMIT);
      return {
        kept,
        unreached,
        reached: stray(),
        charged,
        at,
        left: rows(w),
        tip: RefsSql.select(sql, "refs/heads/topic")?.oid,
        packs: PacksSql.select(sql).length,
        events: eventTypes(w.access),
        by: sql
          .exec<{ login: string }>(
            "SELECT a.login FROM commit_pushes c JOIN acts a ON a.id = c.act WHERE c.oid = ?",
            COMMIT,
          )
          .toArray(),
        author: w.calls
          .filter(([a]) => a === "make")
          .map(([, p]) => p["object"] as Objects.MakeObject)
          .at(-1),
      };
    });
    expect(out.kept).toEqual([{ oid: COMMIT, objects: 3, bytes: 300 }]);
    // Until then no clone streams their packs; the commit's landing clears its tree's and blob's too.
    expect(out.unreached).toEqual([COMMIT, COMMIT, COMMIT]);
    expect(out.reached).toEqual([]);
    expect(out.charged).toEqual([100, 100, 100]);
    expect(out.at).toEqual({
      ref: "refs/heads/topic",
      oid: COMMIT,
      kind: "commit",
    });
    expect(out.left).toEqual([]);
    expect(out.tip).toBe(COMMIT);
    // Three made and the one before: the ref's push stored none.
    expect(out.packs).toBe(4);
    expect(out.events).toContain("refs.pushed");
    expect(out.by).toEqual([{ login: "octo" }]);
    const { author } = out;
    if (author?.kind !== "commit") throw new Error("no commit made");
    expect(author.author.name).toBe("octo");
    expect(author.committer).toEqual(author.author);
  });

  it("secret scanning: an object the engine refuses for holding a githost credential is refused by where it is, and the holder's Account is sent its hash", async () => {
    const HASH = "5".repeat(64);
    const HOLDER = 4242;
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    const out = await withCollab(async (base) => {
      const w = world(base);
      w.refuse = {
        ok: false,
        status: 422,
        message: "this write holds githost credentials (1 found)",
        detail: {
          tokens: [{ account: HOLDER, hash: HASH, object: BLOB }],
          tokensMore: false,
        },
      };
      const found = await refused(make(w, blob));
      return { found, kept: ObjectsSql.isMade(w.access.context.sql, BLOB) };
    }).finally(() => spy.mockRestore());
    expect(out.found).toMatch(
      /^422 Secret scanning refused a git object: it holds a githost credential/,
    );
    expect(out.found).toContain("object " + BLOB.slice(0, 12));
    expect(out.kept).toBe(false);
    expect(JSON.stringify(sent)).toContain('"where":"in a git object to ');
    expect(sent).toEqual([
      expect.objectContaining({
        kind: "credential-leaked",
        accountId: HOLDER,
        hashes: [HASH],
      }),
    ]);
  });

  it("refuses past the repository's limit of unused objects, before it reserves anything", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      ObjectsSql.keep(
        w.access.context.sql,
        { oid: MISSING, kind: "blob", objects: MAX_UNUSED_OBJECTS, bytes: 1 },
        [],
        Date.now(),
      );
      const full = await refused(make(w, blob));
      const reserved = [...w.reserved];
      // Naming what was made frees nothing; a ref at it does.
      ObjectsSql.forget(w.access.context.sql, [MISSING]);
      return { full, reserved, then: (await make(w, blob)).oid };
    });
    expect(out.full).toContain("422 this repository holds as many objects");
    expect(out.reserved).toEqual([]);
    expect(out.then).toBe(BLOB);
  });

  it("asks the engine whether a parent this repository has no ref at is its own", async () => {
    const asked = await withCollab(async (base) => {
      const w = world(base);
      await make(w, commit(MAIN));
      w.access.context.sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (9, 'refs/heads/old', ?, NULL, 0)",
        BLOB,
      );
      await make(w, commit(STRANGER));
      return w.calls.map(([, p]) => [p["strangers"], p["tips"]]);
    });
    expect(asked).toEqual([
      [[], []],
      // The made commit and the kept tip are its history's too.
      [[STRANGER], [MAIN, COMMIT, BLOB]],
    ]);
  });

  it("makes it again when a rewrite replaced a pack it was made against", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      w.during = () => {
        w.during = () => {};
        PacksSql.addRewritten(sql, "r1001/0.pack");
        sql.exec("UPDATE packs SET key = 'r1001/1.pack'");
      };
      const { oid } = await make(w, blob);
      return {
        oid,
        makes: w.calls.length,
        garbage: sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM pack_garbage")
          .one().n,
        charged: settled(w),
      };
    });
    expect(out).toEqual({ oid: BLOB, makes: 2, garbage: 1, charged: [100] });
  });

  it("forgets what nothing pointed at in 7 days, and has reclaim take it", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { context } = w.access;
      const start = Date.now();
      await make(w, blob);
      const due = queued(w.access).filter((m) => m.type === "objects/expire");
      const expire = (at: number) => {
        vi.spyOn(Date, "now").mockReturnValue(at);
        return ObjectsActor.receive(
          { context, signal: undefined } as Parameters<
            typeof ObjectsActor.receive
          >[0],
          { type: "objects/expire" },
        );
      };
      await expire(start + MADE_KEPT_MS - 1000);
      const before = rows(w).length;
      await expire(start + MADE_KEPT_MS + 60_000);
      return {
        armed: due.length,
        before,
        after: rows(w).length,
        mark: context.sql.exec("SELECT 1 FROM made_expiry").toArray().length,
        reclaim: PacksSql.selectWork(context.sql, "reclaim") !== undefined,
      };
    });
    expect(out).toEqual({
      armed: 1,
      before: 1,
      after: 0,
      mark: 0,
      reclaim: true,
    });
  });
});

describe("POST /objects/ref", () => {
  it("answers a commit only another repository reaches as one that isn't there", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const stranger = await refused(point(w, "refs/heads/x", STRANGER));
      const missing = await refused(point(w, "refs/heads/x", MISSING));
      w.reached.add(STRANGER);
      return {
        stranger,
        missing,
        reached: (await point(w, "refs/heads/x", STRANGER)).oid,
      };
    });
    expect(out).toEqual({
      stranger: "422 Object does not exist",
      missing: "422 Object does not exist",
      reached: STRANGER,
    });
  });

  it("refuses as GitHub does: a ref that exists, one that doesn't, a move that drops commits", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await make(w, commit(MAIN));
      const update = (ref: string, oid: string, force = false) =>
        point(w, ref, oid, { create: false, force });
      const first = [
        await refused(point(w, "refs/heads/main", COMMIT)),
        await refused(update("refs/heads/none", COMMIT)),
        await refused(point(w, "heads/x", COMMIT)),
        await refused(point(w, "refs/for/main", COMMIT)),
      ];
      const forward = await update("refs/heads/main", COMMIT);
      const back = await refused(update("refs/heads/main", MAIN));
      // Kept by the force push before, MAIN is this repository's own still.
      const forced = await update("refs/heads/main", MAIN, true);
      return { first, forward: forward.oid, back, forced: forced.oid };
    });
    expect(out.first.slice(0, 2)).toEqual([
      "422 Reference already exists",
      "422 Reference does not exist",
    ]);
    expect(out.first[2]).toContain("422 Reference name must start with");
    expect(out.first[3]).toContain("422 refs/for/");
    expect(out).toMatchObject({
      forward: COMMIT,
      back: "422 Update is not a fast forward",
      forced: MAIN,
    });
  });

  it("refuses past the payer's storage as 403, with the plan's numbers, to make an object or write a ref", async () => {
    await withCollab(async (base) => {
      const w = world(base);
      const limit = {
        code: "storage_limit" as const,
        account: "octo",
        plan: "Free",
        page: "https://x/billing",
        used: 1_200,
        included: 1_000,
        refusedAt: 1_100,
      };
      const { context } = w.access;
      const full: World = {
        ...w,
        access: {
          ...w.access,
          context: {
            ...context,
            ports: {
              ...context.ports,
              tenant: {
                ...context.ports.tenant,
                reserve: async () => ({
                  ok: false as const,
                  reason: "over-limit" as const,
                  message: "octo's storage is full",
                  limit,
                }),
              },
            },
          },
        },
      };
      const refusal = {
        status: 403,
        type: "over-limit",
        message: "octo's storage is full",
        planLimit: limit,
      };
      await expect(
        make(full, { kind: "blob", content: "hi", encoding: "utf-8" }),
      ).rejects.toMatchObject(refusal);
      await expect(point(full, "refs/heads/new", MAIN)).rejects.toMatchObject(
        refusal,
      );
    });
  });

  it("gives a push's own refusal", async () => {
    const said = await withCollab(async (base) => {
      const w = world(base);
      await make(w, blob);
      return [
        await refused(point(w, "refs/heads/x", BLOB)),
        (await point(w, "refs/tags/x", BLOB)).kind,
      ];
    });
    expect(said).toEqual(["422 branch must point to a commit", "blob"]);
  });

  it("says which refusal it is, as git is told", async () => {
    await withCollab(async (base) => {
      const w = world(base);
      await expect(point(w, "refs/archive/x", MAIN)).rejects.toMatchObject({
        status: 403,
        code: "ref_reserved",
      });
    });
  });
});
