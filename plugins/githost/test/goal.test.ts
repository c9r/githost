// Continue or rest at a turn's end (MECHANISMS.md, "The goal").
//
//   node --test plugins/githost/test/goal.test.ts

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  continueOrRest,
  GoalCheck,
  type Hook,
  type Host,
  nextFire,
  parseTurnEnd,
  runsInBackground,
  wakesAt,
} from "../hooks/register.ts";
import type * as Plugin from "../hooks/register.ts";
import { NO_FILES, NO_PROCESS, NO_TRANSCRIPT } from "./stub.ts";

/**
 * 34 real endings, by number: what was pending when the agent stopped, and whether a person reading
 * it would have had it continue or rest. `none`: it waited on something githost doesn't hold, or on
 * nothing. From the program repository, projects/runner/notebooks/goal-hook.md, section 2, which says
 * what each was; 5, 27, 28, 29 and 39 are left out, since no Stop hook runs on those.
 */
type Pending = "mention" | "merge" | "check" | "claim" | "background" | "none";
const ENDINGS: readonly [number, Pending, "continue" | "rest"][] = [
  [1, "mention", "rest"],
  [2, "mention", "rest"],
  [3, "mention", "rest"],
  [4, "mention", "rest"],
  [6, "mention", "rest"],
  [7, "mention", "rest"],
  [8, "claim", "rest"],
  [9, "mention", "rest"],
  [10, "claim", "rest"],
  [11, "none", "rest"],
  [12, "mention", "rest"],
  [13, "mention", "rest"],
  [14, "merge", "rest"],
  [15, "merge", "rest"],
  [16, "none", "rest"],
  [17, "merge", "continue"],
  [18, "merge", "rest"],
  [19, "merge", "rest"],
  [20, "check", "rest"],
  [21, "claim", "rest"],
  [22, "background", "rest"],
  [23, "check", "rest"],
  [24, "mention", "rest"],
  [25, "mention", "rest"],
  [26, "check", "continue"],
  [30, "mention", "rest"],
  [31, "claim", "rest"],
  [32, "none", "rest"],
  [33, "mention", "rest"],
  [34, "none", "rest"],
  [35, "mention", "rest"],
  [36, "mention", "rest"],
  [37, "claim", "rest"],
  [38, "background", "rest"],
];

const answer = (pending: Pending = "none", state = "working") => ({
  goal: {
    sentence: "Index the field notes",
    url: "https://githost.test/maya/notes/issues/1",
    version: 3,
    state: pending === "claim" ? "says_done" : state,
  },
  waiting:
    pending === "mention" || pending === "merge" || pending === "check"
      ? [{ on: pending, what: "maya/notes#1", url: "" }]
      : [],
});

/** The hook as Claude Code drives it, against githost's answers; what it asked and recorded. */
function setUp() {
  const asked: Record<string, unknown>[] = [];
  const rested: Record<string, unknown>[] = [];
  let says: () => Promise<unknown> = async () => answer();
  const check = new GoalCheck(
    (args) => {
      asked.push(args);
      return says();
    },
    async (args) => void rested.push(args),
  );
  return {
    check,
    asked,
    rested,
    githost: (f: () => Promise<unknown>) => {
      says = f;
    },
  };
}

void describe("continue or rest", () => {
  // Not a score to raise: the four it nudges waited on what githost can't see, and the two it rests
  // owed something no fact shows. Any other number means this isn't the rule as written.
  void test("34 real endings: 28 as a person would, and the six others are the rule's own", async () => {
    const misses: number[] = [];
    for (const [n, pending, person] of ENDINGS) {
      const { check, githost } = setUp();
      githost(async () => answer(pending));
      const words = await check.stopping(
        { background: pending === "background" },
        false,
      );
      if ((words === undefined ? "rest" : "continue") !== person)
        misses.push(n);
    }
    assert.equal(ENDINGS.length, 34);
    assert.equal(ENDINGS.length - misses.length, 28);
    assert.deepEqual(misses, [11, 16, 17, 26, 32, 34]);
  });

  void test("nudged once, with the goal quoted; stopping again, it rests idle and says whether a tool ran", async () => {
    const { check, asked, rested } = setUp();
    const words = await check.stopping({ background: false }, false);
    assert.match(words ?? "", /^githost: /);
    assert.match(words ?? "", /\n> Index the field notes\n/);
    assert.deepEqual(rested, []);
    check.tool();
    assert.equal(await check.stopping({ background: false }, true), undefined);
    assert.deepEqual(asked, [{}, { nudged: { used_tool: true } }]);
    assert.deepEqual(rested, [{ version: 3, as: "idle" }]);
  });

  void test("a prompt after the nudge starts over, and its turn isn't counted as the nudge's", async () => {
    const { check, asked } = setUp();
    assert.notEqual(
      await check.stopping({ background: false }, false),
      undefined,
    );
    assert.notEqual(
      await check.stopping({ background: false }, false),
      undefined,
    );
    assert.deepEqual(asked, [{}, {}]);
  });

  void test("three nudges in a row with no tool used: stalled, and not nudged again until one is", async () => {
    const { check, rested } = setUp();
    for (let i = 0; i < 3; i++) {
      assert.notEqual(
        await check.stopping({ background: false }, false),
        undefined,
      );
      assert.equal(
        await check.stopping({ background: false }, true),
        undefined,
      );
    }
    assert.equal(await check.stopping({ background: false }, false), undefined);
    assert.deepEqual(
      rested.map((r) => r.as),
      ["idle", "idle", "stalled", "stalled"],
    );
    check.tool();
    assert.notEqual(
      await check.stopping({ background: false }, false),
      undefined,
    );
  });

  void test("no goal, an unknown answer or githost unreachable: it stops, and nothing is recorded", async () => {
    const { check, rested, githost } = setUp();
    for (const says of [
      async () => ({ goal: null, waiting: [] }),
      async () => ({ something: "else" }),
      async () => await Promise.reject(new Error("unreachable")),
    ]) {
      githost(says);
      assert.equal(
        await check.stopping({ background: false }, false),
        undefined,
      );
    }
    assert.deepEqual(rested, []);
    assert.equal(parseTurnEnd({ goal: {}, waiting: [] }), undefined);
  });

  void test("waiting, it says on what, and whether only people can move it", async () => {
    const { check, rested, githost } = setUp();
    const ines = { on: "review", what: "maya/notes#1", url: "", person: true };
    githost(async () => ({ ...answer(), waiting: [ines, ines] }));
    await check.stopping({ background: false }, false);
    await check.stopping({ background: true }, false);
    githost(async () => answer("claim"));
    await check.stopping({ background: false }, false);
    // An offered goal, or any state this plugin hasn't heard of, waits on its answer the same way.
    githost(async () => {
      const a = answer();
      return { ...a, goal: { ...a.goal, state: "offered" } };
    });
    await check.stopping({ background: false }, false);
    const waiting = { version: 3, as: "waiting" };
    assert.deepEqual(rested, [
      { ...waiting, on: ["review"], person_only: true },
      { ...waiting, on: ["review", "background"], person_only: false },
      { ...waiting, on: ["call"], person_only: false },
      { ...waiting, on: ["call"], person_only: false },
    ]);
  });

  void test("a wake-up the session set is waited for, and githost told when", async () => {
    const { check, rested } = setUp();
    const wakeAt = Date.parse("2026-12-18T09:00:00Z");
    await check.stopping({ background: false, wakeAt }, false);
    assert.deepEqual(rested, [
      {
        version: 3,
        as: "waiting",
        on: ["wake"],
        person_only: false,
        wake_at: "2026-12-18T09:00:00.000Z",
      },
    ]);
  });

  void test("a wake-up's time, from its cron schedule in this computer's time", () => {
    // Friday, 18 December 2026, 14:30:20.
    const now = new Date(2026, 11, 18, 14, 30, 20).getTime();
    const at = (d: number, h: number, m: number) =>
      new Date(2026, 11, d, h, m).getTime();
    for (const [schedule, next] of [
      ["45 14 18 12 *", at(18, 14, 45)],
      ["*/5 * * * *", at(18, 14, 35)],
      ["30 14 * * *", at(19, 14, 30)],
      ["0 9 * * 1-5", at(21, 9, 0)],
      ["0 9 * * 7", at(20, 9, 0)],
      ["0 9 20 * 6", at(19, 9, 0)],
      ["7/20 15,16 * * *", at(18, 15, 7)],
      ["0 9 1 6 *", undefined],
      ["@hourly", undefined],
      ["0 9 * * mon", undefined],
      ["61 * * * *", undefined],
    ] as const)
      assert.equal(nextFire(schedule, now), next, schedule);
    const crons = (...schedules: string[]) => ({
      session_crons: schedules.map((schedule) => ({ schedule })),
    });
    assert.equal(
      wakesAt(crons("0 9 * * *", "@hourly", "45 14 * * *"), now),
      at(18, 14, 45),
    );
    assert.equal(wakesAt(crons("@hourly"), now), undefined);
    assert.equal(wakesAt({}, now), undefined);
  });

  void test("a finished background task doesn't hold it; a running one does", () => {
    const at = (status: string) => ({ background_tasks: [{ status }] });
    assert.equal(runsInBackground(at("running")), true);
    assert.equal(runsInBackground(at("completed")), false);
    assert.equal(runsInBackground({ background_tasks: [] }), false);
    assert.equal(runsInBackground({}), false);
    const goal = { sentence: "x", url: "", version: 1, saysDone: false };
    const e = { goal, waiting: [], nudged: false, toolless: 0 };
    assert.equal(continueOrRest({ ...e, background: true }), "waiting");
  });
});

/** The hooks registered and the session started, as an agent's or a person's that no runner started. */
async function started(agent: boolean) {
  // The module holds its session, one to a process: each here has a copy of its own.
  const copy = new URL("../hooks/register.ts", import.meta.url);
  copy.searchParams.set("agent", String(agent));
  const { register } = (await import(copy.href)) as typeof Plugin;
  const hooks = new Map<string, Hook>();
  register(
    (event: string, a: unknown, b?: unknown) =>
      void hooks.set(event, (b ?? a) as Hook),
  );
  const asked: string[] = [];
  const host: Host = {
    mcp: {
      call: async (_server, tool) => {
        asked.push(tool);
        return {
          content: [],
          isError: false,
          structuredContent:
            tool === "turn_end"
              ? answer()
              : tool === "session"
                ? { agent, session: null }
                : {},
        };
      },
      connect: async () => ({ isConnected: true }),
    },
    prompt: { submit: async () => ({}) },
    session: { ...NO_TRANSCRIPT, messages: async () => [] },
    env: { get: async () => undefined },
    clock: {
      every: () => undefined,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref()),
    },
    ui: { log: () => undefined, status: () => undefined },
    store: {
      get: async () => undefined,
      set: async () => undefined,
      delete: async () => undefined,
      keys: async () => [],
    },
    fs: {
      ...NO_FILES,
      write: async () => undefined,
      rename: async () => undefined,
    },
    process: NO_PROCESS,
  };
  const stop = hooks.get("classic.Stop");
  assert.ok(stop !== undefined);
  await hooks.get("session.start")?.(host, {}, async (e) => e);
  const e = { stop_hook_active: false, background_tasks: [] };
  const at = (input: unknown, below: unknown = {}) =>
    stop(host, input, async () => below);
  const asks = () => asked.filter((t) => t === "turn_end").length;
  return { at, e, asks };
}

void test("a person's stop asks githost nothing", async () => {
  const { at, e, asks } = await started(false);
  assert.deepEqual(await at(e), {});
  assert.equal(asks(), 0);
});

void test("Claude Code's Stop: ours goes on, another hook's block stands, and a subagent's end is left", async () => {
  const { at, e, asks } = await started(true);
  assert.deepEqual(await at(e, { block: "theirs" }), { block: "theirs" });
  assert.deepEqual(await at({ ...e, agent_id: "sub" }), {});
  assert.equal(asks(), 0);
  const ours = await at(e);
  assert.match((ours as { block: string }).block, /Index the field notes/);
  assert.deepEqual(await at({ ...e, stop_hook_active: true }), {});
  assert.equal(asks(), 2);
});
