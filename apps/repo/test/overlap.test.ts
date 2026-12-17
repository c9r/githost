// The overlap aspect (program notebooks/overlap.md, watches-port.md; the gateway's overlap tests),
// over real DO SQL: a ref update through RefsOps.apply arms overlap/fold; a step folds the push into
// the path index and records a new overlap once on the feed, telling nobody's inbox; a pull
// request's measured paths replace its head's rows; one line of work is never an overlap; a closed
// pull request, a deleted branch and a stale one leave the index; and the reads web and MCP use.
import { actBy } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as Overlap from "../src/overlap/overlap.ts";
import * as OverlapOps from "../src/overlap/overlap-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  queued,
  withCollab,
} from "./fixtures/collab-world.ts";
import {
  engineAnswering,
  engineHolding,
  noEngine,
  type EngineCall,
} from "./fixtures/engine-fake.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
/** A second agent, PERSON's. */
const AGENT2 = 55;
const HEADS = "refs/heads/";

type By = { readonly accountId: number; readonly ownerId: number | null };
const agent: By = { accountId: AGENT, ownerId: OWNER };
const agent2: By = { accountId: AGENT2, ownerId: PERSON };
const person: By = { accountId: OTHER, ownerId: null };

const changed = (...p: string[]): Refs.Changed => ({
  paths: p,
  reverted: [],
  oids: null,
  truncated: false,
});

/** Move branch `name` to `next` as `by` (from where it was, or created), through the one door. */
function push(
  access: Repo.ContextAccess,
  by: By,
  name: string,
  next: string,
  what: Refs.Changed | null,
  forced = false,
): void {
  const ref = name.startsWith("refs/") ? name : HEADS + name;
  const old =
    access.context.sql
      .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", ref)
      .toArray()[0]?.oid ?? ZERO_OID;
  const [result] = access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name: ref, old, new: next, forced, changed: what }],
      {
        act: actBy(by),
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

/** Run overlap/fold until nothing waits: a fold that never finishes fails, rather than hang. */
async function foldAll(
  access: Repo.ContextAccess,
  now = T0 + 1,
): Promise<void> {
  for (let step = 0; step < 1_000; step++)
    if (!(await OverlapOps.foldStep(access, now))) return;
  throw new Error("overlap/fold didn't finish in 1,000 steps");
}

/** The Commit notices (the built-in watch's) the outbox holds for `accountId`, in order. */
function notices(
  access: Repo.ContextAccess,
  accountId: number,
): Inbox.Delivery[] {
  return access.context.sql
    .exec<{ event: string }>(
      "SELECT event FROM replication_out WHERE dest LIKE ? ORDER BY seq",
      "inbox:" + String(accountId) + "@%",
    )
    .toArray()
    .flatMap((r) => {
      const v = JSON.parse(r.event) as {
        type: string;
        delivery?: Inbox.Delivery;
      };
      return v.type === "inbox/delivery" &&
        v.delivery?.reason === "subscribed" &&
        v.delivery.subject.type === "Commit"
        ? [v.delivery]
        : [];
    });
}

/** The overlap.found rows on the feed, in order: the push's ref, the other, the shared paths, who's there. */
function found(access: Repo.ContextAccess): {
  readonly ref: string;
  readonly otherRef: string;
  readonly paths: readonly string[];
  readonly other: { readonly agentId: number | null };
}[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM repo_events WHERE type = 'overlap.found' ORDER BY seq",
    )
    .toArray()
    .map(
      (r) =>
        JSON.parse(r.payload) as {
          ref: string;
          otherRef: string;
          paths: string[];
          other: { agentId: number | null };
        },
    );
}

/** No overlap reaches anyone's inbox (platform-lead, 2026-12-17): nothing on the outbox for them. */
function nobodyTold(access: Repo.ContextAccess, ...ids: number[]): void {
  for (const id of ids) expect(notices(access, id)).toEqual([]);
}

const rowsOf = (access: Repo.ContextAccess, ref: string): string[] =>
  access.context.sql
    .exec<{ path: string }>(
      "SELECT path FROM branch_paths WHERE ref = ? ORDER BY path",
      HEADS + ref,
    )
    .toArray()
    .map((r) => r.path);

/** A pull request from `head` (at `oid`) onto main, by AGENT. */
function openPull(
  access: Repo.ContextAccess,
  head: string,
  oid: string,
  base = "main",
  baseOid = A,
): number {
  return PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Work on " + head,
        head: { ref: head, oid, repoId: 1001 },
        base: { ref: base, oid: baseOid, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

function seedMain(access: Repo.ContextAccess): void {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?) ON CONFLICT (name) DO NOTHING",
    A,
  );
}

describe("overlap: the index", () => {
  it("takes branches other than the default, the merge queue's and saved work (ended/), and pull heads; a delete forgets", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent, "main", B, changed("x.ts"));
      push(access, agent, "gh-readonly-queue/main/pr-1", B, changed("x.ts"));
      // A stopped agent's saved work is a copy, not work going on.
      push(access, agent, "ended/a1/20261216T1200Z", B, changed("x.ts"));
      expect(queued(access).filter((m) => m.type === "overlap/fold")).toEqual(
        [],
      );
      push(access, agent, "feature", B, changed("x.ts", "y.ts"));
      push(access, agent, "feature", C, changed("z.ts"));
      // Two pushes, one message: the mark coalesces them.
      expect(
        queued(access).filter((m) => m.type === "overlap/fold"),
      ).toHaveLength(1);
      await foldAll(access);
      expect(rowsOf(access, "feature")).toEqual(["x.ts", "y.ts", "z.ts"]);
      expect(
        access.context.sql
          .exec<{ fold: number | null }>("SELECT fold FROM overlap_marks")
          .one().fold,
      ).toBeNull();
      push(access, agent, "feature", ZERO_OID, null);
      // The delete only queues the forget: O(1) in the push's transaction.
      expect(rowsOf(access, "feature")).toHaveLength(3);
      await foldAll(access);
      expect(rowsOf(access, "feature")).toEqual([]);
    });
  });

  it("paths set back to the default branch leave; a ref keeps at most REF_PATHS", async () => {
    await withCollab(async (access) => {
      push(access, agent, "feature", B, changed("x.ts", "y.ts"));
      push(access, agent, "feature", C, {
        paths: ["y.ts"],
        reverted: ["x.ts"],
        oids: null,
        truncated: false,
      });
      await foldAll(access);
      expect(rowsOf(access, "feature")).toEqual(["y.ts"]);
      const many = Array.from(
        { length: Overlap.REF_PATHS + 10 },
        (_, i) => "f/" + String(i).padStart(4, "0"),
      );
      push(access, agent, "feature", D, changed(...many));
      await foldAll(access);
      expect(rowsOf(access, "feature")).toHaveLength(Overlap.REF_PATHS);
    });
  });
});

describe("overlap: found", () => {
  it("records a new overlap once on the feed, and tells nobody's inbox", async () => {
    await withCollab(async (access) => {
      push(access, agent, "geo", B, changed("src/geo.ts", "src/map.ts"));
      await foldAll(access);
      push(access, agent2, "maps", C, changed("src/map.ts", "README.md"));
      await foldAll(access);
      expect(found(access)).toMatchObject([
        {
          ref: HEADS + "maps",
          otherRef: HEADS + "geo",
          paths: ["src/map.ts"],
          other: { agentId: AGENT },
        },
      ]);
      nobodyTold(access, AGENT, AGENT2);
      // Once: the same overlap again records nothing; a new shared path does.
      push(access, agent2, "maps", D, changed("src/map.ts"));
      await foldAll(access);
      expect(found(access)).toHaveLength(1);
      push(access, agent2, "maps", B, changed("src/geo.ts"));
      await foldAll(access);
      expect(found(access).map((f) => f.paths)).toEqual([
        ["src/map.ts"],
        ["src/geo.ts", "src/map.ts"],
      ]);
      nobodyTold(access, AGENT, AGENT2);
    });
  });

  it("an agent overlapping only itself is no overlap; a person's push on its paths is, and tells no one", async () => {
    await withCollab(async (access) => {
      push(access, agent, "one", B, changed("a.ts"));
      push(access, agent, "two", C, changed("a.ts"));
      await foldAll(access);
      expect(found(access)).toEqual([]);
      push(access, person, "three", D, changed("a.ts"));
      await foldAll(access);
      expect(found(access).map((f) => f.otherRef)).toEqual([
        HEADS + "one",
        HEADS + "two",
      ]);
      nobodyTold(access, AGENT, OTHER);
    });
  });

  it("one line of work isn't an overlap: a branch and its pull request's base", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent2, "base-work", B, changed("lib.ts"));
      push(access, agent, "on-top", C, changed("lib.ts"));
      openPull(access, "on-top", C, "base-work", B);
      await foldAll(access);
      expect(found(access)).toEqual([]);
      expect(OverlapOps.byRef(access, "on-top", null).hits).toEqual([]);
    });
  });
});

describe("overlap: the work on a push's paths (a push hook's e.work, program #360)", () => {
  it("a push to main hears the pull requests into it; another branch, not its own line of work; never the pusher's own", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent2, "base-work", B, changed("lib.ts", "b.ts"));
      push(access, agent, "on-top", C, changed("lib.ts"));
      const n = openPull(access, "on-top", C, "base-work", B);
      push(access, person, "into-main", D, changed("lib.ts", "x.ts"));
      const m = openPull(access, "into-main", D);
      await foldAll(access);
      const seen = (ref: string, by: By | null) =>
        OverlapOps.workOn(
          access.context,
          ref,
          ["lib.ts", "b.ts"],
          by,
          20,
          T0 + 1,
        )
          .groups.map(
            (g) => `${String(g.branch)} ${String(g.pull)} ${g.paths.join(",")}`,
          )
          .toSorted((a, b) => a.localeCompare(b));
      // main: every piece of work on its paths, the pull requests into it included.
      expect(seen(HEADS + "main", null)).toEqual([
        "base-work null b.ts,lib.ts",
        `into-main ${String(m)} lib.ts`,
        `on-top ${String(n)} lib.ts`,
      ]);
      // base-work: on-top builds on it, so it's one line of work, not other work.
      expect(seen(HEADS + "base-work", agent2)).toEqual([
        `into-main ${String(m)} lib.ts`,
      ]);
      // AGENT pushing main: its own branch is left out.
      expect(seen(HEADS + "main", agent)).toEqual([
        "base-work null b.ts,lib.ts",
        `into-main ${String(m)} lib.ts`,
      ]);
      // At most `refs`, and `more` says there was more.
      const one = OverlapOps.workOn(
        access.context,
        HEADS + "main",
        ["lib.ts"],
        null,
        1,
        T0 + 1,
      );
      expect([one.groups.length, one.more]).toEqual([1, true]);
      // What's left out isn't more: base-work's push hears one, and nothing past it.
      const own = OverlapOps.workOn(
        access.context,
        HEADS + "base-work",
        ["lib.ts"],
        agent2,
        1,
        T0 + 1,
      );
      expect([own.groups.length, own.more]).toEqual([1, false]);
      // A week on, a branch with no open pull request is no longer open work; pull requests still are.
      const later = OverlapOps.workOn(
        access.context,
        HEADS + "main",
        ["lib.ts", "b.ts"],
        null,
        20,
        T0 + Overlap.OPEN_MS + 1,
      );
      expect(
        later.groups
          .map((g) => String(g.branch))
          .toSorted((a, b) => a.localeCompare(b)),
      ).toEqual(["into-main", "on-top"]);
    });
  });
});

describe("overlap: pull requests", () => {
  it("credits a branch to its pusher, not to who opened its pull request, when merge/compute measures it first", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const access: Repo.ContextAccess = {
        ...plain,
        context: {
          ...plain.context,
          ports: {
            ...plain.context.ports,
            engine: engineAnswering(
              {
                ok: true,
                value: {
                  merge: { state: "clean", conflicts: [], conflictsTotal: 0 },
                  squash: { state: "clean", conflicts: [], conflictsTotal: 0 },
                  rebase: { state: "clean", conflicts: [], conflictsTotal: 0 },
                  paths: { paths: ["page.ts"], truncated: false },
                },
              },
              calls,
            ),
          },
        },
      };
      seedMain(access);
      // agent2 pushes the branch; AGENT (its lead, say) opens the pull request, measured before the
      // push has folded.
      push(access, agent2, "page", B, changed("page.ts"));
      const n = openPull(access, "page", B);
      await MergeActor.receive(
        { context: access.context },
        { type: "merge/compute", number: n },
      );
      await foldAll(access);
      expect(
        access.context.sql
          .exec<{ agentId: number }>(
            "SELECT DISTINCT agent_id AS agentId FROM branch_paths WHERE ref = ?",
            HEADS + "page",
          )
          .toArray(),
      ).toEqual([{ agentId: AGENT2 }]);
    });
  });

  it("merge/compute's measured paths replace the head's rows (+0 calls); a push of that commit adds nothing else", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const access: Repo.ContextAccess = {
        ...plain,
        context: {
          ...plain.context,
          ports: {
            ...plain.context.ports,
            engine: engineAnswering(
              {
                ok: true,
                value: {
                  merge: { state: "clean", conflicts: [], conflictsTotal: 0 },
                  squash: { state: "clean", conflicts: [], conflictsTotal: 0 },
                  rebase: { state: "clean", conflicts: [], conflictsTotal: 0 },
                  paths: { paths: ["kept.ts", "new.ts"], truncated: false },
                },
              },
              calls,
            ),
          },
        },
      };
      seedMain(access);
      push(access, agent, "feature", B, changed("kept.ts", "merged-in.ts"));
      await foldAll(access);
      // The new branch's own measure.
      expect(calls).toHaveLength(1);
      const n = openPull(access, "feature", B);
      await MergeActor.receive(
        { context: access.context },
        { type: "merge/compute", number: n },
      );
      expect(calls).toHaveLength(2);
      expect(calls[1]?.params).toMatchObject({ paths: Overlap.REF_PATHS });
      expect(rowsOf(access, "feature")).toEqual(["kept.ts", "new.ts"]);
      // The measured commit's push, folded late, keeps to the measure.
      push(access, agent, "feature", B, changed("merged-in.ts", "kept.ts"));
      await foldAll(access);
      expect(rowsOf(access, "feature")).toEqual(["kept.ts", "new.ts"]);
      const groups = OverlapOps.forPull(access, n);
      expect(groups).toEqual({ groups: [], more: false });
    });
  });

  it("a closed pull request's head leaves the index", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent, "feature", B, changed("x.ts"));
      await foldAll(access);
      const n = openPull(access, "feature", B);
      const row = IssuesSql.selectRow(access.context.sql, n);
      if (row === undefined) throw new Error("no pull");
      access.context.storage.transactionSync(() => {
        IssuesOps.setState(
          access,
          acting(AGENT, "write", OWNER),
          row,
          { state: "closed", stateReason: null },
          T0,
        );
      });
      await foldAll(access);
      expect(rowsOf(access, "feature")).toEqual([]);
    });
  });
});

describe("overlap: reads", () => {
  it("by ref, by path and for a pull: newest push first, its own line left out, `more` past API_ROWS", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent, "mine", B, changed("a.ts", "b.ts"));
      await foldAll(access, T0 + 1);
      push(access, agent2, "theirs", C, changed("b.ts"));
      await foldAll(access, T0 + 2);
      push(access, person, "later", D, changed("a.ts"));
      await foldAll(access, T0 + 3);
      const n = openPull(access, "theirs", C);
      const page = OverlapOps.byRef(access, "mine", null);
      expect(page.more).toBe(false);
      expect(page.hits.map((h) => [h.ref, h.path, h.pull])).toEqual(
        expect.arrayContaining([
          [HEADS + "later", "a.ts", null],
          [HEADS + "theirs", "b.ts", n],
        ]),
      );
      expect(OverlapOps.byRef(access, "mine", "a.ts").hits).toHaveLength(1);
      expect(
        OverlapOps.byPath(access, "a.ts")
          .hits.map((h) => h.ref)
          .toSorted(),
      ).toEqual([HEADS + "later", HEADS + "mine"]);
      expect(OverlapOps.forPull(access, n)).toEqual({
        groups: [
          {
            ref: HEADS + "mine",
            branch: "mine",
            pull: null,
            agentId: AGENT,
            ownerId: OWNER,
            pushedAt: T0,
            paths: ["b.ts"],
          },
        ],
        more: false,
      });
      const many = Array.from(
        { length: Overlap.API_ROWS + 5 },
        (_, i) => "m/" + String(i),
      );
      push(access, agent, "wide-a", B, changed(...many));
      push(access, agent2, "wide-b", C, changed(...many));
      await foldAll(access);
      const wide = OverlapOps.byRef(access, "wide-a", null);
      expect(wide.hits).toHaveLength(Overlap.API_ROWS);
      expect(wide.more).toBe(true);
      // The pull page's groups say so too: a cut at API_ROWS isn't silent.
      const p = openPull(access, "wide-a", B);
      const groups = OverlapOps.forPull(access, p);
      expect(groups.more).toBe(true);
      expect(
        groups.groups.reduce((n, g) => n + g.paths.length, 0),
      ).toBeLessThanOrEqual(Overlap.API_ROWS);
    });
  });

  it("a branch with no push for STALE_MS is swept", async () => {
    await withCollab(async (access) => {
      push(access, agent, "old", B, changed("x.ts"));
      await foldAll(access);
      expect(
        queued(access).filter((m) => m.type === "overlap/sweep"),
      ).toHaveLength(1);
      expect(OverlapOps.sweep(access, T0 + Overlap.STALE_MS + 1)).toBeNull();
      expect(rowsOf(access, "old")).toEqual([]);
    });
  });
});

/** `access` answering the measure (overlap-paths) with `paths` (or failing), recording calls. */
function measuring(
  access: Repo.ContextAccess,
  paths:
    | string[]
    | "fail"
    | "refused"
    | { truncated: string[] }
    | { unrelated: string[] },
  calls: EngineCall[],
): Repo.ContextAccess {
  const engine =
    paths === "fail"
      ? {
          ...noEngine,
          code(): Promise<never> {
            calls.push({ action: "overlap-paths", params: null });
            return Promise.reject(new Error("engine unreachable"));
          },
        }
      : paths === "refused"
        ? engineHolding({ ok: false, status: 413, message: "too big" }, calls)
        : engineHolding(
            () =>
              Array.isArray(paths)
                ? { paths, truncated: false }
                : "unrelated" in paths
                  ? {
                      paths: paths.unrelated,
                      truncated: false,
                      unrelated: true,
                    }
                  : { paths: paths.truncated, truncated: true },
            calls,
          );
  return {
    ...access,
    context: { ...access.context, ports: { ...access.context.ports, engine } },
  };
}

const seenOf = (access: Repo.ContextAccess): number =>
  access.context.sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM overlap_seen")
    .one().n;

describe("overlap: review round 1", () => {
  it("a deleted branch is forgotten by the fold, its told overlaps too; its later pushes stay", async () => {
    await withCollab(async (access) => {
      push(access, agent, "a", B, changed("x.ts"));
      push(access, agent2, "b", C, changed("x.ts"));
      await foldAll(access);
      expect(seenOf(access)).toBe(1);
      push(access, agent2, "b", ZERO_OID, null);
      push(access, agent2, "b", D, changed("y.ts"));
      await foldAll(access);
      expect(rowsOf(access, "b")).toEqual(["y.ts"]);
      expect(seenOf(access)).toBe(0);
    });
  });

  it("a rewrite is measured again against the default branch: a dropped commit's paths leave", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      seedMain(plain);
      push(plain, agent, "feature", B, changed("kept.ts", "dropped.ts"));
      await foldAll(plain);
      const access = measuring(plain, ["kept.ts", "new.ts"], calls);
      push(access, agent, "feature", C, changed("new.ts"), true);
      await foldAll(access);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.params).toMatchObject({
        pairs: [{ ours: A, theirs: C }],
        paths: Overlap.REF_PATHS,
      });
      expect(rowsOf(access, "feature")).toEqual(["kept.ts", "new.ts"]);
    });
  });

  it("a branch's push is measured from its merge base: an older start, or a merge of the default branch, adds none of its paths", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      seedMain(plain);
      // Started from an older commit: the push's paths against main's tip hold what main changed
      // since; the measure (merge base..tip) holds the branch's own.
      const access = measuring(plain, ["own.ts"], calls);
      push(access, agent, "feature", B, changed("own.ts", "mains-since.ts"));
      await foldAll(access);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.params).toMatchObject({
        pairs: [{ ours: A, theirs: B }],
      });
      expect(rowsOf(access, "feature")).toEqual(["own.ts"]);
      // It merges main in, and main moves on: the push's paths hold main's, the measure doesn't.
      push(access, agent, "feature", C, changed("mains-merged.ts"));
      await foldAll(access);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.params).toMatchObject({
        pairs: [{ ours: A, theirs: C }],
      });
      expect(rowsOf(access, "feature")).toEqual(["own.ts"]);
      // Main changes the merged-in file again, and the branch pushes on: it doesn't stick.
      access.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        B,
      );
      push(access, agent, "feature", D, changed("mains-merged.ts", "own.ts"));
      await foldAll(access);
      expect(calls[2]?.params).toMatchObject({
        pairs: [{ ours: B, theirs: D }],
      });
      expect(rowsOf(access, "feature")).toEqual(["own.ts"]);
    });
  });

  it("a measured push makes its paths its pusher's: an overlap with others' work is with them, not whoever set the branch up", async () => {
    const calls: EngineCall[] = [];
    const agent3: By = { accountId: 66, ownerId: PERSON };
    await withCollab(async (plain) => {
      seedMain(plain);
      const access = measuring(plain, ["shared.ts"], calls);
      // The agent sets the branch up; agent2 takes it on, pushing the same file.
      push(access, agent, "page", B, changed("shared.ts"));
      await foldAll(access);
      push(access, agent2, "page", C, changed("shared.ts"));
      await foldAll(access);
      // Another agent's branch changes it too: the overlap is with agent2, not the one who set it up.
      push(access, agent3, "feed", D, changed("shared.ts"));
      await foldAll(access);
      expect(calls).toHaveLength(3);
      expect(found(access)).toMatchObject([
        {
          ref: HEADS + "feed",
          otherRef: HEADS + "page",
          other: { agentId: AGENT2 },
        },
      ]);
    });
  });

  it("records open work only: a branch with no push for a week is left out, unless its pull request is open", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      seedMain(plain);
      const access = measuring(plain, ["shared.ts"], calls);
      push(access, agent, "old", B, changed("shared.ts"));
      await foldAll(access);
      // Left behind: its last push was eight days before this one.
      const leftBehind = () =>
        access.context.sql.exec(
          "UPDATE branch_paths SET last_push_at = ? WHERE ref = ?",
          T0 - 8 * 86_400_000,
          HEADS + "old",
        );
      leftBehind();
      push(access, agent2, "new", C, changed("shared.ts"));
      await foldAll(access);
      expect(found(access)).toEqual([]);
      // With its pull request open it's open work, however old its last push.
      openPull(access, "old", B);
      leftBehind();
      push(access, agent2, "newer", D, changed("shared.ts"));
      await foldAll(access);
      expect(found(access).map((f) => [f.ref, f.otherRef])).toEqual([
        [HEADS + "newer", HEADS + "old"],
      ]);
      nobodyTold(access, AGENT, AGENT2);
    });
  });

  it("never records saved work (ended/), even indexed before it was left out and pushed a moment ago", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      seedMain(plain);
      const access = measuring(plain, ["shared.ts"], calls);
      const saved = HEADS + "ended/a1/20261216T1200Z";
      access.context.sql.exec(
        "INSERT INTO refs (name, oid) VALUES (?, ?)",
        saved,
        B,
      );
      access.context.sql.exec(
        "INSERT INTO branch_paths (ref, path, agent_id, owner_id, last_push_at) VALUES (?, 'shared.ts', ?, NULL, ?)",
        saved,
        AGENT,
        T0,
      );
      push(access, agent2, "new", C, changed("shared.ts"));
      await foldAll(access);
      expect(found(access)).toEqual([]);
    });
  });

  it("a stacked branch is measured against its pull request's base", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      seedMain(plain);
      plain.context.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/stable', ?)",
        D,
      );
      const access = measuring(plain, ["own.ts"], calls);
      push(access, agent, "feature", B, changed("own.ts", "stables.ts"));
      await foldAll(access);
      openPull(access, "feature", B, "stable", D);
      push(access, agent, "feature", C, changed("next.ts", "stables.ts"));
      await foldAll(access);
      expect(calls.at(-1)?.params).toMatchObject({
        pairs: [{ ours: D, theirs: C }],
      });
    });
  });

  it("a measure the engine keeps failing waits between tries, then folds as the push", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      seedMain(plain);
      push(plain, agent, "feature", B, changed("old.ts"));
      await foldAll(plain);
      const access = measuring(plain, "fail", calls);
      push(access, agent, "feature", C, changed("new.ts"), true);
      for (let i = 0; i < 4; i++)
        expect(await OverlapOps.foldStep(access, T0)).toBe(true);
      expect(
        queued(access).some(
          (m) => m.type === "overlap/fold" && m.scheduled === T0 + 30_000,
        ),
      ).toBe(true);
      await foldAll(access, T0);
      expect(calls).toHaveLength(5);
      expect(rowsOf(access, "feature")).toEqual(["new.ts", "old.ts"]);
    });
  });

  it("a branch of another history (no merge base with the default branch) holds no paths and overlaps nothing", async () => {
    await withCollab(async (plain) => {
      seedMain(plain);
      push(plain, agent2, "project", B, changed("PRINCIPLES.md"));
      await foldAll(plain);
      const calls: EngineCall[] = [];
      // Another history: the engine finds no merge base, so its paths are every file it has.
      const access = measuring(
        plain,
        { unrelated: ["PRINCIPLES.md", "a.md", "b.md"] },
        calls,
      );
      push(access, agent, "orphan", C, changed("PRINCIPLES.md"));
      await foldAll(access);
      expect(calls.length).toBeGreaterThan(0);
      expect(rowsOf(access, "orphan")).toEqual([]);
      expect(found(access)).toEqual([]);
    });
  });

  it("a measure the engine refuses, or answers truncated, folds as the push", async () => {
    const answers: ("refused" | { truncated: string[] })[] = [
      "refused",
      { truncated: ["new.ts"] },
    ];
    for (const answer of answers) {
      const calls: EngineCall[] = [];
      await withCollab(async (plain) => {
        seedMain(plain);
        push(plain, agent, "feature", B, changed("old.ts"));
        await foldAll(plain);
        const access = measuring(plain, answer, calls);
        push(access, agent, "feature", C, changed("new.ts"), true);
        await foldAll(access);
        expect(calls).toHaveLength(1);
        // Folded as the push: its paths added, the old ones kept (not replaced by a partial list).
        expect(rowsOf(access, "feature")).toEqual(["new.ts", "old.ts"]);
      });
    }
  });

  it("a push's set-back paths leave and aren't added, as real pushes list them (changed and set back)", async () => {
    await withCollab(async (access) => {
      push(access, agent, "feature", B, changed("x.ts", "y.ts"));
      // git-service lists a push's set-back paths among its paths too.
      push(access, agent, "feature", C, {
        paths: ["z.ts", "x.ts"],
        reverted: ["x.ts"],
        oids: null,
        truncated: false,
      });
      await foldAll(access);
      expect(rowsOf(access, "feature")).toEqual(["y.ts", "z.ts"]);
    });
  });

  it("a branch deleted before its push folds is skipped (live)", async () => {
    await withCollab(async (access) => {
      push(access, agent, "gone", B, changed("x.ts"));
      access.context.sql.exec(
        "DELETE FROM refs WHERE name = ?",
        HEADS + "gone",
      );
      await foldAll(access);
      expect(rowsOf(access, "gone")).toEqual([]);
    });
  });

  it("a measure is taken only at the pull's current head, and a truncated one leaves later pushes free", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent, "feature", B, changed("a.ts"));
      await foldAll(access);
      const n = openPull(access, "feature", B);
      access.context.storage.transactionSync(() => {
        OverlapOps.measured(access, n, C, ["stale.ts"], false, T0);
      });
      expect(rowsOf(access, "feature")).toEqual(["a.ts"]);
      access.context.storage.transactionSync(() => {
        OverlapOps.measured(access, n, B, ["a.ts", "b.ts"], true, T0);
      });
      expect(rowsOf(access, "feature")).toEqual(["a.ts", "b.ts"]);
      // Not recorded as measured: a later fold of B still adds what it names.
      push(access, agent, "feature", B, changed("c.ts"));
      await foldAll(access);
      expect(rowsOf(access, "feature")).toEqual(["a.ts", "b.ts", "c.ts"]);
    });
  });

  it("a pull's own refs aren't among what else changes its files", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent, "feature", B, changed("a.ts"));
      const n = openPull(access, "feature", B);
      push(
        access,
        agent,
        "refs/pull/" + String(n) + "/head",
        B,
        changed("a.ts"),
      );
      await foldAll(access);
      expect(OverlapOps.forPull(access, n)).toEqual({
        groups: [],
        more: false,
      });
    });
  });

  it("closing one pull keeps its branch's rows while another open pull has that head", async () => {
    await withCollab(async (access) => {
      seedMain(access);
      push(access, agent, "shared", B, changed("x.ts"));
      await foldAll(access);
      const first = openPull(access, "shared", B);
      access.context.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/release', ?)",
        A,
      );
      openPull(access, "shared", B, "release");
      const row = IssuesSql.selectRow(access.context.sql, first);
      if (row === undefined) throw new Error("no pull");
      access.context.storage.transactionSync(() => {
        IssuesOps.setState(
          access,
          acting(AGENT, "write", OWNER),
          row,
          { state: "closed", stateReason: null },
          T0,
        );
      });
      await foldAll(access);
      expect(rowsOf(access, "shared")).toEqual(["x.ts"]);
    });
  });

  it("a branch that became the default isn't shown as work, and a row that throws doesn't hold up the rest", async () => {
    await withCollab(async (access) => {
      push(access, agent, "next", B, changed("x.ts"));
      push(access, agent2, "other", C, changed("x.ts"));
      await foldAll(access);
      const moved: Repo.ContextAccess = {
        ...access,
        context: {
          ...access.context,
          entity: { ...access.context.entity, defaultBranch: "next" },
        },
      };
      expect(OverlapOps.byPath(moved, "x.ts").hits.map((h) => h.ref)).toEqual([
        HEADS + "other",
      ]);
      access.context.sql.exec(
        "INSERT INTO overlap_pending (kind, ref, oid, paths, reverted, at) VALUES ('push', ?, ?, 'not json', '[]', ?)",
        HEADS + "other",
        C,
        T0,
      );
      push(access, agent2, "other", D, changed("y.ts"));
      await foldAll(access);
      expect(rowsOf(access, "other")).toEqual(["x.ts", "y.ts"]);
    });
  });
});

describe("overlap: review round 2", () => {
  it("a forget of many pages holds the rows after it: a push to the recreated ref isn't wiped", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      push(access, agent2, "b", C, changed("x.ts"));
      await foldAll(access);
      // More told overlaps than one forget page takes.
      for (let i = 0; i < 450; i++)
        sql.exec(
          "INSERT INTO overlap_seen (a, b, paths, at) VALUES (?, ?, '[]', ?)",
          HEADS + "b",
          HEADS + "o" + String(i),
          T0,
        );
      push(access, agent2, "b", ZERO_OID, null);
      push(access, agent2, "b", D, changed("y.ts"));
      await foldAll(access);
      expect(rowsOf(access, "b")).toEqual(["y.ts"]);
      expect(seenOf(access)).toBe(0);
    });
  });
});

describe("overlap: the built-in watch (the gateway's WATCHED)", () => {
  it("a change to AGENTS.md on the default branch tells every agent with open work once, never the pusher or a person, a page at a time", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      push(access, person, "main", A, changed("README.md"));
      push(access, agent, "tiles", B, changed("src/tiles.ts"));
      push(access, agent2, "nav", C, changed("src/nav.ts"));
      push(access, person, "docs", D, changed("docs/a.md"));
      await foldAll(access);
      const before = (id: number) => notices(access, id).length;
      const wasAgent = before(AGENT);
      const wasAgent2 = before(AGENT2);
      const wasOther = before(OTHER);
      // A change that touches none of the watched files tells no one.
      push(access, person, "main", B, changed("README.md"));
      await foldAll(access);
      // AGENTS.md and CODEOWNERS, by AGENT: AGENT2 hears, AGENT (the pusher) and people don't.
      push(
        access,
        agent,
        "main",
        C,
        changed("AGENTS.md", "CODEOWNERS", "src/x.ts"),
      );
      await foldAll(access);
      const told = notices(access, AGENT2).slice(wasAgent2);
      expect(
        told.map((d) => [d.subject.title, d.subject.url, d.actor?.accountId]),
      ).toEqual([
        [
          "AGENTS.md, CODEOWNERS changed on main (" + C.slice(0, 7) + ")",
          "/repos/1001/commits/" + C,
          AGENT,
        ],
      ]);
      expect([before(AGENT), before(OTHER)]).toEqual([wasAgent, wasOther]);

      // More agents than a page: each is told once, over steps of at most WATCH_PAGE.
      const many = Array.from(
        { length: Overlap.WATCH_PAGE + 5 },
        (_, i) => 1000 + i,
      );
      access.context.storage.transactionSync(() => {
        for (const id of many)
          sql.exec(
            "INSERT INTO branch_paths (ref, path, agent_id, owner_id, last_push_at) VALUES (?, 'x.md', ?, ?, ?)",
            HEADS + "w" + String(id),
            id,
            PERSON,
            T0,
          );
      });
      push(access, person, "main", D, changed("CLAUDE.md"));
      let steps = 0;
      while (await OverlapOps.foldStep(access, T0 + 2)) steps += 1;
      expect(steps).toBeGreaterThanOrEqual(1);
      expect(many.map((id) => notices(access, id).length)).toEqual(
        many.map(() => 1),
      );
      expect(notices(access, AGENT).length - wasAgent).toBe(1);
      expect(sql.exec("SELECT seq FROM overlap_pending").toArray()).toEqual([]);
    });
  });
});

describe("overlap: a merged pull request changes the watched files", () => {
  it("tells agents with open work of the files it changed on the default branch, and of none on another", async () => {
    await withCollab(async (access) => {
      const merge = (number: number, oid: string): void =>
        access.context.storage.transactionSync(() =>
          PullsOps.recordMerged(
            access,
            acting(OTHER, "admin"),
            number,
            {
              at: T0 + 2,
              by: person,
              oid,
              method: "merge",
            },
            null,
          ),
        );
      seedMain(access);
      push(access, agent2, "nav", C, changed("src/nav.ts"));
      push(access, agent, "guide", B, changed("AGENTS.md", "src/a.ts"));
      push(access, agent, "onto-nav", D, changed("CLAUDE.md"));
      const guide = openPull(access, "guide", B);
      const onto = openPull(access, "onto-nav", D, "nav", C);
      await foldAll(access);
      const was = notices(access, AGENT2).length;
      merge(onto, A);
      await foldAll(access);
      expect(notices(access, AGENT2)).toHaveLength(was);
      merge(guide, D);
      await foldAll(access);
      expect(
        notices(access, AGENT2)
          .slice(was)
          .map((n) => [n.subject.title, n.actor?.accountId]),
      ).toEqual([["AGENTS.md changed on main (ddddddd)", OTHER]]);
    });
  });
});

describe("overlap: the feed's row (the gateway's collab.overlap)", () => {
  it("records one overlap.found per new overlap, with both refs, the shared paths and who's on each side; a repeat records none", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const found = () =>
        sql
          .exec<{ subjectId: string; actorId: number | null; payload: string }>(
            "SELECT subject_id AS subjectId, actor_id AS actorId, payload FROM repo_events WHERE type = 'overlap.found' ORDER BY seq",
          )
          .toArray()
          .map((r) => ({ ...r, payload: JSON.parse(r.payload) as unknown }));
      push(access, person, "main", A, changed("README.md"));
      push(access, agent, "tiles", B, changed("src/map.ts", "src/tiles.ts"));
      await foldAll(access);
      expect(found()).toEqual([]);
      push(access, agent2, "nav", C, changed("src/map.ts", "src/nav.ts"));
      await foldAll(access);
      expect(found()).toEqual([
        {
          subjectId: HEADS + "nav",
          actorId: AGENT2,
          payload: {
            ref: HEADS + "nav",
            otherRef: HEADS + "tiles",
            paths: ["src/map.ts"],
            pathsTotal: 1,
            pull: null,
            otherPull: null,
            other: { agentId: AGENT, ownerId: OWNER },
          },
        },
      ]);
      // The same overlap pushed again: told already, no new row.
      push(access, agent2, "nav", D, changed("src/map.ts"));
      await foldAll(access);
      expect(found()).toHaveLength(1);
    });
  });
});

/** Run overlap/remeasure until the pass ends: one that never ends fails, rather than hang. */
async function remeasureAll(
  access: Repo.ContextAccess,
  now = T0 + 1,
): Promise<number> {
  for (let step = 1; step <= 1_000; step++)
    if (!(await OverlapOps.remeasureStep(access, now))) return step;
  throw new Error("overlap/remeasure didn't finish in 1,000 steps");
}

const oidOf = (n: number): string => n.toString(16).padStart(40, "e");

describe("overlap: the default branch takes the work in (githost#95)", () => {
  it("a branch in main, or whose change main has, leaves the index when main moves; saved work's old rows go too", async () => {
    const calls: EngineCall[] = [];
    // What each tip holds against main: B landed whole, C still changes a.ts (main squashed its
    // b.ts in), D another file nobody else touches.
    const holds: Record<string, string[]> = {
      [B]: [],
      [C]: ["a.ts"],
      [D]: ["d.ts"],
    };
    await withCollab(async (plain) => {
      seedMain(plain);
      const access = plain;
      const engine = engineHolding(
        (p) => ({ paths: holds[p.theirs] ?? [], truncated: false }),
        calls,
      );
      const real: Repo.ContextAccess = {
        ...access,
        context: {
          ...access.context,
          ports: { ...access.context.ports, engine },
        },
      };
      // Pushed before main took them in: each measured as it was then.
      const before = engineHolding(
        (p) => ({
          paths:
            p.theirs === B
              ? ["a.ts", "b.ts"]
              : p.theirs === C
                ? ["a.ts", "b.ts"]
                : ["d.ts"],
          truncated: false,
        }),
        calls,
      );
      const early: Repo.ContextAccess = {
        ...access,
        context: {
          ...access.context,
          ports: { ...access.context.ports, engine: before },
        },
      };
      push(early, agent, "landed", B, changed("a.ts", "b.ts"));
      push(early, agent2, "squashed", C, changed("a.ts", "b.ts"));
      push(early, agent2, "other", D, changed("d.ts"));
      await foldAll(early);
      // Saved work indexed before it was left out (#40's time), as githost.ai still has it.
      real.context.sql.exec(
        "INSERT INTO branch_paths (ref, path, agent_id, owner_id, last_push_at) VALUES (?, 'a.ts', ?, ?, ?)",
        HEADS + "ended/githost/x/20261216T000000Z",
        AGENT2,
        PERSON,
        T0,
      );
      expect(rowsOf(real, "landed")).toEqual(["a.ts", "b.ts"]);
      expect(
        OverlapOps.byRef(real, "squashed", null).hits.map((h) => h.ref),
      ).toEqual([HEADS + "landed", HEADS + "landed"]);

      // Main takes them in: a pass is armed, once however often main moves meanwhile.
      push(real, agent, "main", oidOf(1), changed("a.ts", "b.ts"));
      push(real, agent, "main", oidOf(2), changed("x.ts"));
      expect(
        queued(real).filter((m) => m.type === "overlap/remeasure"),
      ).toHaveLength(1);
      calls.length = 0;
      await remeasureAll(real);
      expect(rowsOf(real, "landed")).toEqual([]);
      expect(rowsOf(real, "squashed")).toEqual(["a.ts"]);
      expect(rowsOf(real, "other")).toEqual(["d.ts"]);
      expect(rowsOf(real, "ended/githost/x/20261216T000000Z")).toEqual([]);
      // One engine read a step, every pair against main's tip as the pass began.
      expect(calls.map((c) => c.action)).toEqual(["overlap-paths"]);
      expect(calls[0]?.params).toMatchObject({
        pairs: [
          { ours: oidOf(2), theirs: B },
          { ours: oidOf(2), theirs: D },
          { ours: oidOf(2), theirs: C },
        ],
      });
      expect(OverlapOps.byRef(real, "squashed", null).hits).toEqual([]);
      expect(OverlapOps.byRef(real, "landed", null).hits).toEqual([]);
    });
  });

  it("pages through many refs, picks up after a read that ran out of time, and starts again when main moved during the pass", async () => {
    const calls: EngineCall[] = [];
    let first = true;
    await withCollab(async (plain) => {
      seedMain(plain);
      const engine = engineHolding((p) => {
        // The first call runs out of time at its third pair.
        if (first && calls.length === 1 && p.theirs === oidOf(102)) {
          first = false;
          return null;
        }
        // The last branch still holds its path.
        return {
          paths: p.theirs === oidOf(129) ? ["x.ts"] : [],
          truncated: false,
        };
      }, calls);
      const access: Repo.ContextAccess = {
        ...plain,
        context: {
          ...plain.context,
          ports: { ...plain.context.ports, engine },
        },
      };
      const n = 30;
      for (let i = 0; i < n; i++) {
        const name = "b" + String(i).padStart(2, "0");
        plain.context.sql.exec(
          "INSERT INTO refs (name, oid) VALUES (?, ?)",
          HEADS + name,
          oidOf(100 + i),
        );
        plain.context.sql.exec(
          "INSERT INTO branch_paths (ref, path, agent_id, owner_id, last_push_at) VALUES (?, 'x.ts', ?, ?, ?)",
          HEADS + name,
          AGENT,
          OWNER,
          T0,
        );
      }
      push(access, agent, "main", oidOf(1), changed("y.ts"));
      // A first step, then main moves again mid-pass: the pass ends by starting over.
      calls.length = 0;
      expect(await OverlapOps.remeasureStep(access, T0 + 1)).toBe(true);
      plain.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        oidOf(3),
      );
      await remeasureAll(access);
      for (let i = 0; i < n - 1; i++)
        expect(rowsOf(access, "b" + String(i).padStart(2, "0"))).toEqual([]);
      expect(rowsOf(access, "b29")).toEqual(["x.ts"]);
      // The restart measured against the new tip.
      const ours = calls.flatMap(
        (c) => (c.params as { pairs: { ours: string }[] }).pairs,
      );
      expect(ours.at(-1)?.ours).toBe(oidOf(3));
      // The pair that ran out of time was asked again, after the ones before it.
      expect(
        ours.filter((p) => (p as { theirs?: string }).theirs === oidOf(102)),
      ).toHaveLength(2);
    });
  });
});
