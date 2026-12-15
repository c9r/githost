// `pushed` reactions (src/pushhooks/pushed.ts): hooks that react after a push lands, from a queue.
// What comes out of the isolate is checked in the gateway (check.ts checkPushed); caps are errors,
// never cuts; each hook's reaction to an event applies once (store.ts takePushed). End to end with
// git and the queue: tests/api/pushhooks.ts.
import { constructed } from "./construct";
import type { WorkerLoader } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { checkPushed } from "../src/pushhooks/check";
import { judge, register, specHeader } from "../src/pushhooks/push";
import {
  pushedHooks,
  react,
  type PushedJob,
  type PushedUpdate,
} from "../src/pushhooks/pushed";
import { takePushed } from "../src/pushhooks/store";
import { PUSHED_CAPS } from "../src/pushhooks/types";
import type { Repo } from "../src/repo";

const A = "a".repeat(40);
const B = "b".repeat(40);
let n = 0;

async function registered(code: string) {
  const oid = (++n).toString(16).padStart(40, "e");
  const key = `r-pushed-${n}`;
  const made = await register(env, key, {
    ref: "refs/heads/main",
    tree: "c".repeat(40),
    outside: false,
    register: { oid, source: code },
    config: { keys: {}, builtins: { "keep-comments": ["**/issues/**"] } },
  });
  if (typeof made === "string") throw new Error(made);
  const reg = made.write.registration;
  if (reg === null) throw new Error("no registration");
  return { reg, code, key };
}

function counting() {
  let calls = 0;
  const loader = env.HookLoader;
  if (loader === undefined) throw new Error("tests bind HookLoader");
  const counted: WorkerLoader = {
    get: (...a: Parameters<WorkerLoader["get"]>) => (calls++, loader.get(...a)),
    load: (...a: Parameters<WorkerLoader["load"]>) => (
      calls++,
      loader.load(...a)
    ),
  };
  return { env: { ...env, HookLoader: counted }, calls: () => calls };
}

const update: PushedUpdate = {
  seq: 7,
  ref: "refs/heads/main",
  old: A,
  new: B,
  pusher: { name: "builder-1", kind: "agent" },
};

function job(r: Awaited<ReturnType<typeof registered>>, ref = update.ref) {
  return {
    key: r.key,
    packs: [],
    reg: r.reg,
    code: r.code,
    hooks: pushedHooks(r.reg, ref),
    files: [],
    pulls: [
      {
        number: 9,
        title: "Faster tiles",
        head: "tiles",
        base: "main",
        draft: false,
      },
    ],
  } satisfies PushedJob;
}

describe("pushed reactions", () => {
  it("register beside push hooks; neither event's matchers see the other's hooks", async () => {
    const r = await registered(`
      export function register(on) {
        on("push", { paths: ["src/**"] }, function guard() {});
        on("pushed", { ref: "refs/heads/main" }, function tell($) {});
        on("pushed", { paths: ["docs/**"], content: true }, function docs($) {});
      }`);
    expect(r.reg.hooks.map((h) => [h.name, h.event])).toEqual([
      ["guard", "push"],
      ["tell", "pushed"],
      ["docs", "pushed"],
    ]);
    const spec = (e: "push" | "pushed") =>
      JSON.parse(decodeURIComponent(specHeader(r.reg, e))) as {
        m: { p: string[]; c: boolean; b?: boolean }[];
      };
    // Indices stay registration indices; the other event's hooks match nothing (NUL is in no path).
    expect(spec("push").m).toEqual([
      { p: ["src/**"], c: false },
      { p: ["\u0000"], c: false },
      { p: ["\u0000"], c: false },
      { p: ["**/issues/**"], c: false, b: true },
    ]);
    // keep-comments judges pushes; it doesn't react to them.
    expect(spec("pushed").m).toEqual([
      { p: ["\u0000"], c: false },
      { p: [], c: false },
      { p: ["docs/**"], c: true },
    ]);
    expect(pushedHooks(r.reg, "refs/heads/main")).toEqual([1, 2]);
    expect(pushedHooks(r.reg, "refs/heads/other")).toEqual([2]);
  });

  it("a push that only pushed hooks could match makes no Loader call", async () => {
    const r = await registered(`
      export function register(on) {
        on("pushed", function tell($) { $.notify("x", "y"); });
      }`);
    const c = counting();
    const got = await judge({
      env: c.env,
      repoKey: r.key,
      reg: r.reg,
      engine: {
        refs: [{ ref: "refs/heads/main", changes: [] }],
      },
      updates: [{ ref: "refs/heads/main", old: A, new: B }],
      pusher: { name: "builder-1", kind: "agent" },
      admin: false,
      hooksGranted: false,
      skip: false,
      bundleCode: async () => r.code,
      registering: async () => ({ ok: true, count: 1, limit: 100, resets: 0 }),
    });
    expect(c.calls()).toBe(0);
    expect(got.refused.size).toBe(0);
  });

  it("a reaction's effects come back checked; its logs are its run's message", async () => {
    const r = await registered(`
      export function register(on) {
        on("pushed", function tell($, e) {
          $.log("saw", e.ref, e.pusher.name);
          $.notify(["ana", "ana", "bo/helper"], "pushed to\\n" + e.ref, { key: "release" });
          $.notify("cy", "again");
          $.comment({ pull: 3 }, "built " + e.new.slice(0, 7));
        });
        on("pushed", function broken($) {
          $.notify("ana", "never sent");
          throw new Error("no");
        });
        on("pushed", function caught($) {
          throw new Error("first");
        }).catch((err, $) => { $.comment({ issue: 2 }, "handled " + err.message); });
      }`);
    const c = counting();
    const runs = await react(c.env, job(r), update);
    expect(c.calls()).toBe(1);
    expect(runs).toEqual([
      {
        hook: "tell",
        outcome: "pass",
        message: "tell: saw refs/heads/main builder-1",
        ms: expect.any(Number) as number,
        effects: [
          {
            kind: "notify",
            to: ["ana", "bo/helper"],
            text: "pushed to refs/heads/main",
            key: "release",
          },
          { kind: "notify", to: ["cy"], text: "again", key: "refs/heads/main" },
          { kind: "comment", on: { pull: 3 }, body: "built bbbbbbb" },
        ],
      },
      {
        hook: "broken",
        outcome: "threw",
        message: "threw: no",
        ms: expect.any(Number) as number,
        effects: [],
      },
      {
        hook: "caught",
        outcome: "pass",
        message: null,
        ms: expect.any(Number) as number,
        effects: [{ kind: "comment", on: { issue: 2 }, body: "handled first" }],
      },
    ]);
  });

  it("a reaction sees the open pull requests from or into its ref, to comment on", async () => {
    const r = await registered(`
      export function register(on) {
        on("pushed", function onPull($, e) {
          const p = e.pulls.find((p) => p.head === "tiles");
          if (p !== undefined) $.comment({ pull: p.number }, "seen " + p.title + " into " + p.base);
        });
      }`);
    const runs = await react(env, job(r), update);
    expect(runs[0]?.effects).toEqual([
      { kind: "comment", on: { pull: 9 }, body: "seen Faster tiles into main" },
    ]);
  });

  it("past a cap a reaction fails, naming the cap; nothing is cut", async () => {
    const many = Array.from(
      { length: PUSHED_CAPS.recipients + 1 },
      (_, i) => `u${i}`,
    );
    const r = await registered(`
      export function register(on) {
        on("pushed", function crowd($) { $.notify(${JSON.stringify(many)}, "hi"); });
        on("pushed", function chatty($) { for (let i = 0; i < 6; i++) $.notify("ana", "hi " + i); });
        on("pushed", function wordy($) { $.comment({ pull: 1 }, "x".repeat(${PUSHED_CAPS.commentChars + 1})); });
        on("pushed", function fine($) { $.notify("ana", "ok"); });
      }`);
    const runs = await react(env, job(r), update);
    expect(
      runs.map((x) => [x.hook, x.outcome, x.message, x.effects.length]),
    ).toEqual([
      [
        "crowd",
        "threw",
        "threw: $.notify: at most 50 recipients a notice (51 given)",
        0,
      ],
      ["chatty", "threw", "threw: $.notify: at most 5 notices a reaction", 0],
      [
        "wordy",
        "threw",
        "threw: $.comment: the body is at most 8192 characters",
        0,
      ],
      ["fine", "pass", null, 1],
    ]);
  });

  it("a register.ts that throws fails every hook with its error", async () => {
    const r = await registered(`
      let loaded = 0;
      export function register(on) {
        if (loaded++ > 0) throw new Error("only once");
        on("pushed", function a($) {});
        on("pushed", function b($) {});
      }`);
    const runs = await react(env, job(r), update);
    expect(runs.map((x) => [x.hook, x.outcome, x.message])).toEqual([
      ["a", "threw", "register.ts threw: only once"],
      ["b", "threw", "register.ts threw: only once"],
    ]);
  });

  it("a deletion reaches only hooks without paths, with no engine call", async () => {
    const r = await registered(`
      export function register(on) {
        on("pushed", { paths: ["docs/**"] }, function docs($) { $.notify("ana", "docs"); });
        on("pushed", function gone($, e) { $.notify("ana", "deleted " + e.ref); });
      }`);
    // ENGINE_URL unreachable: a call would throw.
    const runs = await react(
      { ...env, ENGINE_URL: "http://127.0.0.1:9" },
      job(r),
      { ...update, new: "0".repeat(40) },
    );
    expect(runs.map((x) => [x.hook, x.outcome, x.effects])).toEqual([
      [
        "gone",
        "pass",
        [
          {
            kind: "notify",
            to: ["ana"],
            text: "deleted refs/heads/main",
            key: "refs/heads/main",
          },
        ],
      ],
    ]);
  });

  it("checks what the isolate answers: forged names, malformed effects and caps fail the hook", () => {
    const pass = (effects: unknown[]) => ({
      hook: "a",
      outcome: "pass",
      message: null,
      ms: 3,
      effects,
    });
    const one = (effects: unknown[]) =>
      checkPushed({ runs: [pass(effects)], logs: [] }, ["a"], 5000).runs[0];
    // A run for a hook that didn't match is dropped; one that matched but gave none fails.
    expect(
      checkPushed(
        {
          runs: [
            { ...pass([]), hook: "forged" },
            pass([]),
            {
              ...pass([{ kind: "comment", on: { pull: 1 }, body: "x" }]),
              hook: "a",
            },
          ],
          logs: [],
        },
        ["a", "b"],
        5000,
      ).runs.map((x) => [x.hook, x.outcome, x.message, x.effects.length]),
    ).toEqual([
      ["a", "pass", null, 0],
      ["b", "threw", "the hooks gave no answer for it", 0],
    ]);
    expect(
      one([{ kind: "notify", to: ["no such/login/x"], text: "t", key: "k" }])
        ?.message,
    ).toBe("$.notify: a recipient isn't a login");
    expect(
      one([{ kind: "notify", to: ["register.ts[hook]"], text: "t", key: "k" }])
        ?.outcome,
    ).toBe("threw");
    expect(
      one([{ kind: "comment", on: { pull: 0 }, body: "x" }])?.message,
    ).toBe("$.comment: on is {pull: n} or {issue: n}");
    expect(one([{ kind: "merge" }])?.message).toBe(
      "an effect is a notice or a comment",
    );
    expect(
      one(
        Array.from({ length: 4 }, () => ({
          kind: "comment",
          on: { issue: 1 },
          body: "x",
        })),
      )?.message,
    ).toBe("$.comment: at most 3 comments a reaction");
    expect(
      one([
        {
          kind: "notify",
          to: ["a"],
          text: "x".repeat(PUSHED_CAPS.textChars + 1),
          key: "k",
        },
      ])?.message,
    ).toBe("$.notify: the text is 1 to 500 characters");
    // Control characters are cleaned; the time is clamped.
    const ok = checkPushed(
      {
        runs: [
          {
            ...pass([
              { kind: "notify", to: ["a"], text: "hi\u001b[2Jthere", key: "k" },
            ]),
            ms: 1e9,
          },
        ],
      },
      ["a"],
      5000,
    ).runs[0];
    expect(ok?.ms).toBe(5000);
    expect(ok?.effects[0]).toMatchObject({ kind: "notify" });
    expect(JSON.stringify(ok?.effects)).not.toContain("\u001b");
    // Not an answer at all.
    expect(checkPushed("nope", ["a"], 5000).runs[0]?.outcome).toBe("threw");
  });

  it("a hook's reaction to an event is taken once", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "pushed-test/once")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        const now = Date.now();
        expect(takePushed(sql, 4, "tell", now)).toBe(true);
        expect(takePushed(sql, 4, "tell", now)).toBe(false);
        expect(takePushed(sql, 4, "other", now)).toBe(true);
        expect(takePushed(sql, 5, "tell", now)).toBe(true);
        // Past a week a record goes, pruned by a later take.
        expect(takePushed(sql, 6, "tell", now + 8 * 86_400_000)).toBe(true);
        expect(takePushed(sql, 4, "tell", now + 8 * 86_400_000)).toBe(true);
      },
    );
  });
});
