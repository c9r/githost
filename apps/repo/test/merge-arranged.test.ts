// What an agent arranged to merge later, once it's stopped (merge-arranged.ts): put down by whatever
// would act for it next (auto-merge's attempt, a queue's build, a landing) and by the pages that show
// it, each asking the agent's home; the agent told, unless it's gone for good. Over real DO SQL, with a
// fake MergePath and the home's answer.
import { actBy } from "./fixtures/acts.ts";
import { AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import * as AgentWorkOps from "../src/agent-work/agent-work-ops.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as MergeArranged from "../src/merge-queue/merge-arranged.ts";
import * as MergeQueueActor from "../src/merge-queue/merge-queue-actor.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import type * as Path from "../src/merge-queue/merge-queue-path.ts";
import { unwiredPath } from "../src/merge-queue/merge-queue-path.ts";
import * as MergeQueueSql from "../src/merge-queue/merge-queue-sql.ts";
import { MAX_PAGE_ASKS } from "../src/merge-queue/merge-queue-routes.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import {
  ALL_WRITE,
  OWNER,
  acting,
  queued,
  withCollab,
} from "./fixtures/collab-world.ts";
import * as Rules from "./fixtures/rules.ts";

/** An agent's id, whose home is its owner's (collab-world's AGENT is below an agent's ids). */
const AGENT = AGENT_IDS + 44;
const TIP = "f".repeat(40);
const GROUP = "e".repeat(40);
/** When everything here is arranged; the home's times are told from it. */
const AT = Date.now() - 60_000;

const agent: Repo.Actor = { accountId: AGENT, ownerId: OWNER };
const person: Repo.Actor = { accountId: OWNER, ownerId: null };

type Home = Pick<Reach.GrantAnswer, "stopped" | "stoppedBy" | "resumedAt">;
const WORKING: Home = { stopped: null, stoppedBy: null, resumedAt: null };
const STOPPED: Home = {
  stopped: { at: AT + 10, by: "mona" },
  stoppedBy: "mona",
  resumedAt: null,
};

interface World {
  readonly access: Repo.ContextAccess;
  /** The agents whose homes were asked, in order. */
  readonly asked: number[];
  /** What each agent's home says now; null: it doesn't answer. */
  home: Home | null;
}

/** A protected main with a merge queue (unless `queue` is false), and the agent's home. */
async function withWorld<T>(
  fn: (w: World) => Promise<T>,
  queue = true,
): Promise<T> {
  return await withCollab(async (base) => {
    const { context } = base;
    const asked: number[] = [];
    const w: World = {
      asked,
      home: WORKING,
      access: {
        ...base,
        context: {
          ...context,
          ports: {
            ...context.ports,
            tenant: {
              ...context.ports.tenant,
              grant: async (_home, accountId) => {
                asked.push(accountId);
                if (w.home === null) throw new Error("the home is away");
                return {
                  accountId,
                  version: 5,
                  grant: {
                    scopes: { pulls: "write" },
                    repos: "all",
                    refs: null,
                    paths: null,
                    expiresAt: null,
                    makesRepos: false,
                  },
                  retiredAt: null,
                  ...w.home,
                };
              },
            },
          },
        },
      },
    };
    context.sql.exec(
      "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
      TIP,
    );
    Rules.put(
      context.sql,
      "main",
      {
        ...Protection.MIGRATED,
        reviews: null,
        checks: null,
        mergeQueue: queue
          ? {
              timeout: 60,
              grouping: "ALLGREEN",
              maxBuild: 5,
              maxMerge: 5,
              minMerge: 1,
              minWait: 0,
              method: "SQUASH",
            }
          : null,
      },
      OWNER,
      AT,
    );
    return await fn(w);
  });
}

/** A mergeable pull from branch `ref`, whose head is forty of `digit`. */
function open(access: Repo.ContextAccess, ref: string, digit: string): number {
  const head = digit.repeat(40);
  const n = PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Change " + ref,
        head: { ref, oid: head, repoId: 1001 },
        base: { ref: "main", oid: TIP, repoId: 1001 },
      },
      mentions: [],
    },
    AT,
  ).number;
  const clean = {
    state: "clean" as const,
    reason: null,
    conflicts: [],
    conflictCount: 0,
  };
  MergeSql.putCheck(access.context.sql, n, {
    head,
    tip: TIP,
    methods: { merge: clean, squash: clean, rebase: clean },
    owners: null,
    at: AT,
  });
  return n;
}

function arm(
  access: Repo.ContextAccess,
  number: number,
  by: Repo.Actor,
  at = AT,
): void {
  MergeSql.putAutoMerge(
    access.context.sql,
    number,
    { enabledBy: by, method: "squash", commitTitle: null, commitMessage: null },
    actBy(by),
    at,
  );
}

function enter(
  access: Repo.ContextAccess,
  number: number,
  by: Repo.Actor,
  at = AT,
): void {
  MergeQueueOps.enqueue(
    access,
    unwiredPath,
    {
      acting: acting(
        by.accountId,
        by.ownerId === null ? "admin" : "write",
        by.ownerId,
      ),
      bypass: false,
      reviewers: ALL_WRITE,
    },
    number,
    {},
    at,
  );
}

const isArmed = (access: Repo.ContextAccess, number: number): boolean =>
  MergeSql.selectAutoMerge(access.context.sql, number) !== null;
const inQueue = (access: Repo.ContextAccess): readonly number[] =>
  MergeQueueSql.selectBase(access.context.sql, "main").map((e) => e.number);

/** The timeline's last item of `event` on `number`: who did it, and its facts. */
function said(
  access: Repo.ContextAccess,
  number: number,
  event: string,
): unknown {
  const row = access.context.sql
    .exec<{ actor: number | null; data: string }>(
      "SELECT actor_id AS actor, data FROM issue_events WHERE number = ? AND event = ? ORDER BY event_id DESC LIMIT 1",
      number,
      event,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : [row.actor, JSON.parse(row.data) as unknown];
}

/** What the agent's Inbox is sent of merges turned off: each notice's pull and what changed. */
function heard(access: Repo.ContextAccess): unknown[] {
  return access.context.sql
    .exec<{ event: string }>("SELECT event FROM replication_out ORDER BY seq")
    .toArray()
    .flatMap((r) => {
      const e: unknown = JSON.parse(r.event);
      if (Reflect.get(Object(e), "type") !== "inbox/delivery") return [];
      const d: unknown = Reflect.get(Object(e), "delivery");
      const state: unknown = Reflect.get(Object(d), "state");
      const now: unknown = Reflect.get(Object(state), "now");
      const keys = Object.keys(
        typeof now === "object" && now !== null ? now : {},
      );
      if (!keys.some((k) => k.startsWith("merge_off:"))) return [];
      const subject: unknown = Reflect.get(Object(d), "subject");
      return [[Reflect.get(Object(subject), "number"), now]];
    });
}

interface Calls {
  readonly groups: number[];
  readonly lands: number[];
}

/** A MergePath that builds every group, and whose prepare refuses the pulls in `refuses`. */
function fakePath(calls: Calls, refuses: readonly number[] = []): Path.Path {
  return {
    ...unwiredPath,
    group: (_a, ask) => {
      calls.groups.push(ask.number);
      return Promise.resolve({
        ok: true,
        oid: GROUP.slice(1) + String(calls.groups.length),
        login: null,
      });
    },
    prepareLand: (_a, ask) => {
      calls.lands.push(ask.number);
      return Promise.resolve(
        refuses.includes(ask.number)
          ? { ok: false, refused: "merge", reason: "this agent is stopped" }
          : {
              ok: true,
              acting: acting(OWNER, "admin"),
              bypass: false,
              reviewers: ALL_WRITE,
            },
      );
    },
    applyLand: (access, ask) => {
      access.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        ask.groupHead,
      );
      return "ok";
    },
    writeRefs: () => undefined,
  };
}

/** Run the queue's due build and landing messages, in order. */
async function drain(
  access: Repo.ContextAccess,
  path: Path.Path,
): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const row = access.context.sql
      .exec<{ messageId: number; type: string; payload: string }>(
        "SELECT messageId, type, payload FROM actor_queue WHERE type IN ('merge-queue/build', 'merge-queue/land') ORDER BY messageId LIMIT 1",
      )
      .toArray()[0];
    if (row === undefined) return;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.messageId,
    );
    const payload: unknown = JSON.parse(row.payload);
    await MergeQueueActor.receiveWith(path, access, {
      type:
        row.type === "merge-queue/build"
          ? "merge-queue/build"
          : "merge-queue/land",
      number: Number(Reflect.get(Object(payload), "number")),
      gen: Number(Reflect.get(Object(payload), "gen")),
    });
  }
}

const stopped = { accountId: AGENT, ownerId: OWNER, by: "mona" };
const AUTO_OFF = [
  null,
  {
    event: "auto_merge_disabled",
    reason: "the agent that turned it on was stopped",
    stopped,
  },
];
const LEFT = [
  null,
  {
    event: "removed_from_merge_queue",
    code: "MANUAL",
    detail: null,
    stopped,
  },
];

describe("a merge a stopped agent arranged", () => {
  it("goes when its page is opened: the timeline says who stopped it and the agent hears; a person's stays", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const [mine, persons, both] = [
        open(access, "a", "1"),
        open(access, "b", "2"),
        open(access, "c", "3"),
      ];
      arm(access, mine, agent);
      arm(access, persons, person);
      arm(access, both, agent);
      enter(access, both, agent);
      w.home = STOPPED;
      for (const n of [mine, persons, both])
        await MergeArranged.settlePull(access, unwiredPath, n);
      expect([mine, persons, both].map((n) => isArmed(access, n))).toEqual([
        false,
        true,
        false,
      ]);
      expect(inQueue(access)).toEqual([]);
      expect(said(access, mine, "auto_merge_disabled")).toEqual(AUTO_OFF);
      expect(said(access, both, "removed_from_merge_queue")).toEqual(LEFT);
      const told = [
        [mine, { "merge_off:auto_merge": "mona" }],
        [both, { "merge_off:auto_merge": "mona" }],
        [both, { "merge_off:queue": "mona" }],
      ];
      expect(heard(access)).toEqual(told);
      // Its home is asked once for a minute's pages, and nothing is said twice.
      expect(w.asked).toEqual([AGENT]);
      await MergeArranged.settlePull(access, unwiredPath, mine);
      expect(heard(access)).toEqual(told);
    });
  });

  it("goes from the next page once the agent is retired, though a page looked at it just before", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const n = open(access, "a", "1");
      arm(access, n, agent);
      await MergeArranged.settlePull(access, unwiredPath, n);
      expect(isArmed(access, n)).toBe(true);
      w.home = STOPPED;
      // A page goes on the answer it had, for a minute.
      await MergeArranged.settlePull(access, unwiredPath, n);
      expect(isArmed(access, n)).toBe(true);
      const { tenant } = access.context.ports;
      await AgentWorkOps.handBack(
        {
          ...access,
          context: {
            ...access.context,
            ports: {
              ...access.context.ports,
              tenant: { ...tenant, roles: async () => ({ roles: [] }) },
            },
          },
        },
        {
          agentId: AGENT,
          ownerId: OWNER,
          to: { accountId: OWNER, ownerId: null, chain: [] },
        },
        Date.now(),
      );
      await MergeArranged.settlePull(access, unwiredPath, n);
      expect(isArmed(access, n)).toBe(false);
    });
  });

  it("doesn't come back when the agent begins again; what it arranges after does stay", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const [before, after] = [open(access, "a", "1"), open(access, "b", "2")];
      arm(access, before, agent);
      w.home = STOPPED;
      // Looked at while it was stopped, so a page holds that answer.
      const seen = open(access, "c", "3");
      arm(access, seen, agent);
      await MergeArranged.settlePull(access, unwiredPath, seen);
      expect(isArmed(access, seen)).toBe(false);
      const began = Date.now();
      w.home = { ...WORKING, stoppedBy: "mona", resumedAt: began };
      arm(access, after, agent, began + 1);
      await MergeArranged.settlePull(access, unwiredPath, after);
      await MergeArranged.settlePull(access, unwiredPath, before);
      expect(isArmed(access, after)).toBe(true);
      expect(isArmed(access, before)).toBe(false);
      expect(said(access, before, "auto_merge_disabled")).toEqual(AUTO_OFF);
    });
  });

  it("leaves a person's auto-merge on when the agent's place in the queue goes, and tells no revoked agent", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const n = open(access, "a", "1");
      arm(access, n, person);
      enter(access, n, agent);
      // Revoked: its home is told a grant that allows nothing, and no stop.
      const { tenant } = access.context.ports;
      const revoked: Repo.ContextAccess = {
        ...access,
        context: {
          ...access.context,
          ports: {
            ...access.context.ports,
            tenant: {
              ...tenant,
              grant: async (home, id) => ({
                ...(await tenant.grant(home, id)),
                grant: {
                  scopes: {},
                  repos: [],
                  refs: null,
                  paths: null,
                  expiresAt: null,
                  makesRepos: false,
                },
              }),
            },
          },
        },
      };
      await MergeArranged.settleQueue(revoked, unwiredPath, "main");
      expect(inQueue(access)).toEqual([]);
      expect(isArmed(access, n)).toBe(true);
      expect(heard(access)).toEqual([]);
    });
  });

  it("stays as it is on a page while the agent's home doesn't answer, and stops a step, which is tried again", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const n = open(access, "a", "1");
      enter(access, n, agent);
      w.home = null;
      await MergeArranged.settlePull(access, unwiredPath, n);
      expect(inQueue(access)).toEqual([n]);
      const calls: Calls = { groups: [], lands: [] };
      await expect(drain(access, fakePath(calls))).rejects.toThrow("away");
      expect(calls.groups).toEqual([]);
      expect(inQueue(access)).toEqual([n]);
    });
  });

  it(
    "asks at most " +
      String(MAX_PAGE_ASKS) +
      " agents' homes for a queue's page",
    async () => {
      await withWorld(async (w) => {
        const { access } = w;
        for (let i = 0; i < MAX_PAGE_ASKS + 2; i++)
          enter(access, open(access, "x" + String(i), String(i)), {
            accountId: AGENT + i,
            ownerId: OWNER,
          });
        await MergeArranged.settleQueue(access, unwiredPath, "main");
        expect(new Set(w.asked).size).toBe(MAX_PAGE_ASKS);
        expect(w.asked).toHaveLength(MAX_PAGE_ASKS);
        expect(inQueue(access)).toHaveLength(MAX_PAGE_ASKS + 2);
      });
    },
  );
});

describe("a person's auto-merge on a pull a stopped agent put in the queue", () => {
  for (const [where, putDown] of [
    [
      "the pull's page",
      async (w: World, n: number) => {
        w.home = STOPPED;
        await MergeArranged.settlePull(w.access, unwiredPath, n);
      },
    ],
    [
      "its group's build",
      async (w: World) => {
        w.home = STOPPED;
        await drain(w.access, fakePath({ groups: [], lands: [] }));
      },
    ],
    [
      "its landing",
      async (w: World, n: number) => {
        const path = fakePath({ groups: [], lands: [] }, [n]);
        await drain(w.access, {
          ...path,
          prepareLand: (a, ask) => {
            w.home = STOPPED;
            return path.prepareLand(a, ask);
          },
        });
      },
    ],
  ] as const)
    it(
      "stays on when the agent's place goes at " +
        where +
        ", and enters the queue again as the person",
      async () => {
        await withWorld(async (w) => {
          const { access } = w;
          const n = open(access, "a", "1");
          arm(access, n, person);
          enter(access, n, agent);
          await putDown(w, n);
          expect(inQueue(access)).toEqual([]);
          expect(said(access, n, "removed_from_merge_queue")).toEqual(LEFT);
          expect(said(access, n, "auto_merge_disabled")).toBeUndefined();
          expect(MergeSql.selectAutoMerge(access.context.sql, n)).toMatchObject(
            {
              enabledBy: person,
            },
          );
          // Nobody has to touch the pull: its auto-merge is tried again, as the person who turned it on.
          expect(queued(access).map((m) => m.type)).toContain("merge/auto");
          const { context } = access;
          const role: Reach.RoleAnswer = {
            role: "admin",
            inside: true,
            epoch: 1,
            refs: [],
            paths: [],
            countsAs: null,
            cappedBy: null,
            grantVersion: null,
            grant: null,
            stopped: null,
            teams: [],
          };
          await MergeActor.receive(
            {
              context: {
                ...context,
                ports: {
                  ...context.ports,
                  tenant: { ...context.ports.tenant, role: async () => role },
                },
              },
            },
            { type: "merge/auto", number: n },
          );
          expect(MergeQueueSql.selectEntry(context.sql, n)).toMatchObject({
            enqueuer: person,
          });
        });
      },
    );
});

describe("a queue entry a stopped agent made", () => {
  it("leaves before its group is built: no engine merge, no CI, and the next one builds", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const [mine, next] = [open(access, "a", "1"), open(access, "b", "2")];
      enter(access, mine, agent);
      enter(access, next, person);
      w.home = STOPPED;
      const calls: Calls = { groups: [], lands: [] };
      await drain(access, fakePath(calls));
      expect(calls.groups).toEqual([next]);
      expect(inQueue(access)).not.toContain(mine);
      expect(said(access, mine, "removed_from_merge_queue")).toEqual(LEFT);
      expect(heard(access)).toEqual([[mine, { "merge_off:queue": "mona" }]]);
    });
  });

  it("stopped after it built, leaves at the landing that's refused, saying so; the one ahead lands", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const [ahead, mine] = [open(access, "a", "1"), open(access, "b", "2")];
      enter(access, ahead, person);
      enter(access, mine, agent);
      const calls: Calls = { groups: [], lands: [] };
      // The home is asked at the build, then at the refusal.
      const path = fakePath(calls, [mine]);
      await drain(access, {
        ...path,
        prepareLand: (a, ask) => {
          if (ask.number === mine) w.home = STOPPED;
          return path.prepareLand(a, ask);
        },
      });
      expect(calls.lands).toEqual([ahead, mine]);
      expect(inQueue(access)).toEqual([]);
      expect(said(access, mine, "removed_from_merge_queue")).toEqual(LEFT);
      expect(
        access.context.sql
          .exec("SELECT oid FROM refs WHERE name = 'refs/heads/main'")
          .one()["oid"],
      ).toBe(GROUP.slice(1) + "1");
    });
  });
});

describe("auto-merge a stopped agent turned on", () => {
  it("turns off at its next attempt, naming the stop and not a changed grant", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const n = open(access, "a", "1");
      arm(access, n, agent);
      w.home = STOPPED;
      const { context } = access;
      // As its Tenant answers for a stopped agent: its grant's version moved with the stop.
      const role: Reach.RoleAnswer = {
        role: "write",
        inside: true,
        epoch: 1,
        refs: [],
        paths: [],
        countsAs: null,
        cappedBy: null,
        grantVersion: 5,
        grant: null,
        stopped: STOPPED.stopped,
        teams: [],
      };
      await MergeActor.receive(
        {
          context: {
            ...context,
            ports: {
              ...context.ports,
              tenant: { ...context.ports.tenant, role: async () => role },
            },
          },
        },
        { type: "merge/auto", number: n },
      );
      expect(isArmed(access, n)).toBe(false);
      expect(said(access, n, "auto_merge_disabled")).toEqual(AUTO_OFF);
      expect(queued(access).map((m) => m.type)).not.toContain("merge/auto");
    }, false);
  });
});

describe("GET /agent-work/:agentId", () => {
  it("names what the agent has set to merge, each pull once, and nothing of anyone else's", async () => {
    await withWorld(async (w) => {
      const { access } = w;
      const [a, b, c] = [
        open(access, "a", "1"),
        open(access, "b", "2"),
        open(access, "c", "3"),
      ];
      arm(access, a, agent);
      enter(access, a, agent);
      enter(access, b, agent);
      arm(access, c, person);
      expect(AgentWorkOps.held(access, AGENT)).toEqual({
        merging: 2,
        pulls: [
          { number: a, title: "Change a" },
          { number: b, title: "Change b" },
        ],
        running: 0,
        runs: [],
      });
      expect(w.asked).toEqual([]);
    });
  });
});
