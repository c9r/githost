// register.ts's `schedule` hooks (pushhooks-schedule.ts), over real DO SQL with a scripted leaf: when
// each is next due, planned again when register.ts changes; a tick that runs what's due once and
// catches nothing up; a run that costs the names and the leaf, and is recorded once however often it
// runs; and what GET /push-hooks shows of it.
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import type { HooksService } from "@githost/hooks/client";
import { nextDue, type RegisteredHook } from "@githost/hooks/types";
import type { Account } from "@githost/github-shapes/users";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";
import { describe, expect, it } from "vitest";
import * as PushHooksOps from "../src/pushhooks/pushhooks-ops.ts";
import * as PushHooksSchedule from "../src/pushhooks/pushhooks-schedule.ts";
import type { ScheduleMessage } from "../src/pushhooks/pushhooks-schedule.ts";
import * as PushHooksLanding from "../src/pushhooks/pushhooks-landing.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { AGENT_IDS } from "@githost/directory/read";
import { OWNER, PERSON, T0, withCollab } from "./fixtures/collab-world.ts";

/** An agent by its id, whose home is asked how it stands. */
const AGENT = AGENT_IDS + 44;

const at = (iso: string): number => Date.parse(iso);
const iso = (ms: number): string => new Date(ms).toISOString();

describe("nextDue", () => {
  it("is the next whole hour, day or Monday at `at` (UTC), strictly after", () => {
    const after = at("2026-12-16T07:30:00Z"); // a Wednesday
    expect(iso(nextDue({ every: "hour", at: ":15" }, after))).toBe(
      "2026-12-16T08:15:00.000Z",
    );
    expect(iso(nextDue({ every: "hour", at: ":45" }, after))).toBe(
      "2026-12-16T07:45:00.000Z",
    );
    expect(iso(nextDue({ every: "day", at: "07:00" }, after))).toBe(
      "2026-12-17T07:00:00.000Z",
    );
    expect(iso(nextDue({ every: "day", at: "23:59" }, after))).toBe(
      "2026-12-16T23:59:00.000Z",
    );
    expect(iso(nextDue({ every: "week", at: "07:00" }, after))).toBe(
      "2026-12-21T07:00:00.000Z",
    );
    // Exactly due is not due again: a run on time is followed by the next one.
    expect(
      iso(nextDue({ every: "day", at: "07:00" }, at("2026-12-16T07:00:00Z"))),
    ).toBe("2026-12-17T07:00:00.000Z");
    expect(
      iso(nextDue({ every: "week", at: "00:00" }, at("2026-12-20T23:59:59Z"))),
    ).toBe("2026-12-21T00:00:00.000Z");
  });
});

const hook = (
  name: string,
  every: "hour" | "day" | "week",
  hookAt: string,
  start?: string,
): RegisteredHook => ({
  module: "register.ts",
  name,
  event: "schedule",
  ref: null,
  paths: null,
  content: false,
  partial: false,
  work: false,
  catches: false,
  from: null,
  ...(start === undefined ? {} : { start }),
  schedule: { every, at: hookAt },
});

const ON_ISSUE: RegisteredHook = {
  module: "register.ts",
  name: "triage",
  event: "issues",
  ref: null,
  paths: null,
  content: false,
  partial: false,
  work: false,
  catches: false,
  from: null,
};

/** Register `hooks` as register.ts `bundle`, landed by PERSON unless `lander` says otherwise. */
function land(
  access: Repo.ContextAccess,
  bundle: string,
  hooks: readonly RegisteredHook[],
  now: number,
  act: Acts.Def = actOf(PERSON, null, { login: "ann" }),
): void {
  const { context } = access;
  context.storage.transactionSync(() =>
    PushHooksOps.register(
      context.sql,
      {
        ref: "refs/heads/main",
        registration: {
          tree: "d".repeat(40),
          bundle,
          permissions: null,
          hooks: [...hooks],
        },
        code: "export function register(on) {}",
      },
      {
        act,
        ref: "refs/heads/main",
        old: "0".repeat(40),
        new: "1".repeat(40),
        pull: null,
      },
      now,
    ),
  );
}

const queued = (access: Repo.ContextAccess) =>
  access.context.sql
    .exec<{ type: string; payload: string; scheduled: number }>(
      "SELECT type, payload, scheduled FROM actor_queue WHERE type LIKE 'pushhooks/%' ORDER BY messageId",
    )
    .toArray();

const ticks = (access: Repo.ContextAccess) =>
  queued(access)
    .filter((q) => q.type === "pushhooks/tick")
    .map((q) => q.scheduled);

describe("schedule hooks", () => {
  it("are planned when register.ts lands, and planned again when it changes", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      land(
        access,
        "b1",
        [
          hook("stale", "day", "07:00"),
          hook("hourly", "hour", ":30"),
          ON_ISSUE,
        ],
        T0, // 2026-12-14 12:00 UTC
      );
      const plan = () =>
        PushHooksSchedule.scheduled(sql).map((s) => [s.hook, iso(s.next)]);
      expect(plan()).toEqual([
        ["hourly", "2026-12-14T12:30:00.000Z"],
        ["stale", "2026-12-15T07:00:00.000Z"],
      ]);
      // One tick waits, for the earliest.
      expect(ticks(access)).toEqual([at("2026-12-14T12:30:00Z")]);

      // Unchanged keeps its due time; changed is due anew; gone is dropped.
      land(
        access,
        "b2",
        [hook("stale", "day", "07:00"), hook("weekly", "week", "09:00")],
        T0 + 3 * 3_600_000,
      );
      expect(plan()).toEqual([
        ["stale", "2026-12-15T07:00:00.000Z"],
        ["weekly", "2026-12-21T09:00:00.000Z"],
      ]);
      expect(ticks(access)).toEqual([at("2026-12-15T07:00:00Z")]);

      // register.ts removed: nothing is planned, and the tick left finds nothing.
      access.context.storage.transactionSync(() =>
        PushHooksOps.register(
          sql,
          { ref: "refs/heads/main", registration: null, code: null },
          {
            act: actOf(PERSON),
            ref: "refs/heads/main",
            old: "1".repeat(40),
            new: "2".repeat(40),
            pull: null,
          },
          T0,
        ),
      );
      expect(plan()).toEqual([]);
      PushHooksSchedule.receiveTick(access, { type: "pushhooks/tick" });
      expect(
        queued(access).filter((q) => q.type === "pushhooks/schedule"),
      ).toEqual([]);
    });
  });

  it("run what's due once, catch nothing up, cost the names and the leaf, and show the last run", async () => {
    const leaf: string[] = [];
    const named: number[][] = [];
    const asked: number[] = [];
    const hooks: HooksService = {
      async fetch(url, init) {
        leaf.push(init.body);
        const { input } = JSON.parse(init.body) as {
          input: { hooks: number[] };
        };
        return Response.json({
          ran: true,
          ms: 3,
          result: {
            runs: input.hooks.map((i) => ({
              hook: ["stale", "hourly"][i],
              outcome: "pass",
              message: null,
              ms: 1,
              effects:
                i === 0
                  ? [{ kind: "start", goal: null, message: "remind" }]
                  : [
                      {
                        kind: "notify",
                        to: ["ann"],
                        text: "an hour on",
                        key: "hourly",
                      },
                    ],
            })),
            logs: [],
          },
        });
      },
    };
    await withCollab(async (access0) => {
      const access: Repo.ContextAccess = {
        ...access0,
        context: {
          ...access0.context,
          ports: {
            ...access0.context.ports,
            hooks,
            tenant: {
              ...access0.context.ports.tenant,
              role: async (_t, q) => {
                asked.push(q.accountId);
                throw new Error("no one's role is asked");
              },
            },
            webhooks: {
              send: () => Promise.reject(new Error("no deliveries")),
              names: async (ids) => {
                named.push([...ids]);
                const people = new Map<number, Account>([
                  [OWNER, { id: OWNER, login: "acme", type: "User" }],
                  [PERSON, { id: PERSON, login: "ann", type: "User" }],
                ]);
                return { people, forks: new Map() };
              },
            },
          },
        },
      };
      const { sql } = access.context;
      const now = Date.now();
      land(
        access,
        "b1",
        [
          hook("stale", "day", "07:00", "acme/clerk"),
          hook("hourly", "hour", ":30"),
        ],
        now,
      );
      // Three hours late: one run each, then the next due time after now.
      sql.exec("UPDATE push_hook_schedules SET due = ?", now - 3 * 3_600_000);
      PushHooksSchedule.receiveTick(access, { type: "pushhooks/tick" });
      const runs = queued(access).filter(
        (q) => q.type === "pushhooks/schedule",
      );
      expect(runs).toHaveLength(1);
      const m = JSON.parse(runs[0]?.payload ?? "") as ScheduleMessage;
      expect(m.due.map((d) => d.hook).sort()).toEqual(["hourly", "stale"]);
      for (const s of PushHooksSchedule.scheduled(sql))
        expect(s.next).toBeGreaterThan(now);
      expect(ticks(access)).toEqual([
        Math.min(...PushHooksSchedule.scheduled(sql).map((s) => s.next)),
      ]);
      // Nothing more is due: a second tick queues no run.
      PushHooksSchedule.receiveTick(access, { type: "pushhooks/tick" });
      expect(
        queued(access).filter((q) => q.type === "pushhooks/schedule"),
      ).toHaveLength(1);

      await PushHooksSchedule.receiveSchedule(access, m);
      // Whether the lander can push (1), the names (1) and the leaf (1).
      // The bot needs no one's role.
      expect(asked).toEqual([]);
      expect(named).toHaveLength(1);
      expect(leaf).toHaveLength(1);
      const sent = JSON.parse(leaf[0] ?? "") as {
        input: {
          event: string;
          payload: { sender: { login: string }; repository: unknown };
          each: Record<string, { schedule: unknown; due_at: string }>;
        };
      };
      expect(sent.input.event).toBe("schedule");
      expect(sent.input.payload.sender.login).toBe("githost-mods[bot]");
      expect(sent.input.payload.repository).toBeDefined();
      expect(sent.input.each["0"]?.schedule).toEqual({
        every: "day",
        at: "07:00",
      });
      expect(sent.input.each["0"]?.due_at).toBe(iso(now - 3 * 3_600_000));

      const recorded = PushHooksSql.selectRuns(sql, 10, null, true);
      expect(
        recorded.map((r) => [r.hook, r.event, r.outcome, r.agent]),
      ).toEqual(
        expect.arrayContaining([
          ["stale", "schedule", "pass", "ann"],
          ["hourly", "schedule", "pass", "ann"],
        ]),
      );
      expect(recorded[0]?.cause?.by.login).toBe("ann");
      const types = queued(access).map((q) => q.type);
      expect(types).toContain("pushhooks/start");
      expect(types).toContain("pushhooks/effects");
      for (const s of PushHooksSchedule.scheduled(sql))
        expect(s.last).toMatchObject({
          due: now - 3 * 3_600_000,
          outcome: "pass",
        });

      // Run again (an alarm that died after the leaf answered): nothing is recorded twice.
      await PushHooksSchedule.receiveSchedule(access, m);
      expect(PushHooksSql.selectRuns(sql, 10, null, true)).toHaveLength(2);
      expect(leaf).toHaveLength(1);

      // A newer register.ts has its own plan: the old run does nothing.
      land(access, "b2", [hook("stale", "day", "07:00", "acme/clerk")], now);
      await PushHooksSchedule.receiveSchedule(access, {
        ...m,
        due: [{ hook: "stale", at: now - 60_000 }],
      });
      expect(leaf).toHaveLength(1);
    });
  });
});

/**
 * How the lander stands at the owner's Tenant now, as `/reach/role` answers it: a role here, and
 * for an agent what its home says of it. The grant is left in place throughout.
 */
interface Standing {
  role: "write" | null;
  stopped: Reach.AgentStop | null;
  /** When it was retired, its grant gone with it; or that it was revoked. */
  ended?: { retiredAt: number | null };
}

/** A repository whose lander's standing is `standing`, with a leaf and names that count their calls. */
function standingWorld(access0: Repo.ContextAccess, standing: Standing) {
  const leaf: string[] = [];
  const asked: number[] = [];
  /** Whose homes were asked whether they're suspended. */
  const homes: number[] = [];
  const hooks: HooksService = {
    async fetch(_url, init) {
      leaf.push(init.body);
      const { input } = JSON.parse(init.body) as {
        input: { hooks: number[] };
      };
      return Response.json({
        ran: true,
        ms: 3,
        result: {
          runs: input.hooks.map(() => ({
            hook: "daily",
            outcome: "pass",
            message: null,
            ms: 1,
            effects: [
              { kind: "comment", on: { issue: 1 }, body: "a day on" },
              { kind: "notify", to: ["ann"], text: "a day on", key: "daily" },
            ],
          })),
          logs: [],
        },
      });
    },
  };
  const access: Repo.ContextAccess = {
    ...access0,
    context: {
      ...access0.context,
      ports: {
        ...access0.context.ports,
        hooks,
        tenant: {
          ...access0.context.ports.tenant,
          grant: async (_home, accountId) => {
            homes.push(accountId);
            return {
              accountId,
              version: 1,
              grant:
                standing.ended === undefined
                  ? null
                  : {
                      repos: [],
                      scopes: {},
                      refs: [],
                      paths: [],
                      expiresAt: null,
                      makesRepos: false,
                    },
              stopped: standing.stopped,
              stoppedBy: standing.stopped?.by ?? null,
              resumedAt: null,
              retiredAt: standing.ended?.retiredAt ?? null,
            };
          },
          role: async (_t, q) => {
            asked.push(q.accountId);
            const answer: Reach.RoleAnswer = {
              role: standing.role,
              inside: standing.role !== null,
              epoch: 1,
              refs: [],
              paths: [],
              countsAs: null,
              cappedBy: null,
              grantVersion: 1,
              grant: null,
              teams: [],
              stopped: standing.stopped,
            };
            return answer;
          },
        },
        webhooks: {
          send: () => Promise.reject(new Error("no deliveries")),
          names: async () => ({
            people: new Map<number, Account>([
              [OWNER, { id: OWNER, login: "acme", type: "User" }],
              [PERSON, { id: PERSON, login: "ann", type: "User" }],
              [AGENT, { id: AGENT, login: "ann/bot", type: "User" }],
            ]),
            forks: new Map(),
          }),
        },
      },
    },
  };
  return { access, leaf, asked, homes };
}

/** An agent of PERSON's lands a daily hook, which is then due: the message its tick queues. */
function landByAgent(access: Repo.ContextAccess): ScheduleMessage {
  const now = Date.now();
  land(
    access,
    "b1",
    [hook("daily", "day", "07:00")],
    now,
    actOf(AGENT, PERSON, { login: "ann/bot" }),
  );
  access.context.sql.exec(
    "UPDATE push_hook_schedules SET due = ?",
    now - 60_000,
  );
  PushHooksSchedule.receiveTick(access, { type: "pushhooks/tick" });
  const q = queued(access)
    .filter((x) => x.type === "pushhooks/schedule")
    .at(-1);
  return JSON.parse(q?.payload ?? "") as ScheduleMessage;
}

/** What a run queued to do: effects or starts. */
const wrote = (access: Repo.ContextAccess) =>
  queued(access)
    .map((q) => q.type)
    .filter((t) => t === "pushhooks/effects" || t === "pushhooks/start");

describe("a schedule runs as the repository's mods", () => {
  it.each<[string, Standing]>([
    ["while whoever landed it stands", { role: "write", stopped: null }],
    ["once they've left", { role: null, stopped: null }],
    [
      "once they're retired",
      { role: null, stopped: null, ended: { retiredAt: 1 } },
    ],
  ])("%s, asking only whether they're suspended", async (_, standing) => {
    await withCollab(async (access0) => {
      const { access, leaf, asked, homes } = standingWorld(access0, standing);
      await PushHooksSchedule.receiveSchedule(access, landByAgent(access));
      expect(leaf).toHaveLength(1);
      expect(wrote(access)).toEqual(["pushhooks/effects"]);
      expect(asked).toEqual([]);
      expect(homes).toEqual([AGENT]);
      const [run] = PushHooksSql.selectRuns(access.context.sql, 1, null, true);
      // Its run is under whoever landed it, who answers for it.
      expect(run).toMatchObject({ outcome: "pass", agent: "ann/bot" });
      expect(
        (JSON.parse(leaf[0] ?? "") as { input: { event: unknown } }).input,
      ).toMatchObject({
        payload: { sender: { login: "githost-mods[bot]", type: "Bot" } },
      });
    });
  });

  it.each<[string, Standing, string]>([
    [
      "suspended",
      { role: "write", stopped: { at: 0, by: "ann" } },
      "was suspended by ann at 1970-01-01T00:00:00.000Z",
    ],
    [
      "revoked",
      { role: "write", stopped: null, ended: { retiredAt: null } },
      "was revoked",
    ],
  ])(
    "waits while the agent that landed it is %s, and runs after",
    async (_, standing, why) => {
      await withCollab(async (access0) => {
        const { access, leaf } = standingWorld(access0, standing);
        await PushHooksSchedule.receiveSchedule(access, landByAgent(access));
        expect(leaf).toHaveLength(0);
        expect(wrote(access)).toEqual([]);
        const [run] = PushHooksSql.selectRuns(
          access.context.sql,
          1,
          null,
          true,
        );
        expect(run).toMatchObject({
          outcome: "skipped",
          agent: "ann/bot",
          message: `didn't run: ann/bot, who put register.ts in place, ${why}, and its schedules wait until that's lifted or someone else pushes or merges the file`,
        });
        standing.stopped = null;
        delete standing.ended;
        await PushHooksSchedule.receiveSchedule(access, landByAgent(access));
        expect(leaf).toHaveLength(1);
      });
    },
  );

  it("doesn't run when githost doesn't know who landed register.ts, asking no one", async () => {
    await withCollab(async (access0) => {
      const { access, leaf, asked } = standingWorld(access0, {
        role: "write",
        stopped: null,
      });
      const m = landByAgent(access);
      access.context.sql.exec("UPDATE push_hook_registration SET act = 0");
      await PushHooksSchedule.receiveSchedule(access, m);
      expect(leaf).toHaveLength(0);
      expect(asked).toEqual([]);
      const [run] = PushHooksSql.selectRuns(access.context.sql, 1, null, true);
      expect(run?.outcome).toBe("skipped");
      expect(run?.message).toContain(
        "has no record of who put register.ts in place",
      );
      expect(wrote(access)).toEqual([]);
    });
  });
});

describe("a repository that registered its hooks before mods had permissions", () => {
  it("starts with them still registered, its mods given what a file that declares none is", async () => {
    await withCollab(async (access0) => {
      const { access, leaf } = standingWorld(access0, {
        role: "write",
        stopped: null,
      });
      const m = landByAgent(access);
      const { sql, storage } = access.context;
      // As version 7 left it.
      sql.exec("ALTER TABLE push_hook_registration DROP COLUMN permissions");
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'pushhooks' AND version = 8",
      );
      applyAspectMigrations(storage, MIGRATIONS);

      const reg = PushHooksSql.selectRegistration(sql)?.registration;
      expect(reg).toMatchObject({
        hooks: [{ name: "daily" }],
        permissions: null,
      });
      expect(PushHooksSql.selectLanding(sql)?.act).toMatchObject({
        accountId: AGENT,
      });
      // What it had planned runs, and what it asks for is let through.
      await PushHooksSchedule.receiveSchedule(access, m);
      expect(leaf).toHaveLength(1);
      const hook = {
        hook: "daily",
        landing: PushHooksSql.selectLanding(sql)?.act.id ?? Acts.NOBODY,
        by: null,
      };
      for (const action of ["issues:write", "contents:write"] as const)
        expect(
          await PushHooksLanding.botMay(access, hook, action),
        ).toMatchObject({ role: "write", subject: { kind: "mods" } });
      // Never what no mod is given.
      expect(
        await PushHooksLanding.botMay(access, hook, "settings:write"),
      ).toHaveProperty("refused");
    });
  });
});
