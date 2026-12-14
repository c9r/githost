// Push hooks (src/pushhooks/): register.ts run in the Worker Loader, the chain, built-ins beneath
// `next`, fail-closed caps, and the Loader calls made. End to end with git: tests/api/pushhooks.ts.
import type { WorkerLoader } from "@cloudflare/workers-types";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  HOOKS_OFF,
  judge,
  keepComments,
  refMatches,
  register,
  specHeader,
  type JudgeInput,
} from "../src/pushhooks/push";
import { judgeWrite, writeJudged } from "../src/pushhooks/write";
import type {
  EngineChange,
  EngineHooks,
  Registration,
} from "../src/pushhooks/types";

const A = "a".repeat(40);
const B = "b".repeat(40);
let n = 0;

/** register.ts's JavaScript registered as the engine would hand it over; its oid unique per test. */
async function registered(code: string, builtins = true) {
  const oid = (++n).toString(16).padStart(40, "0");
  const made = await register(env, `r-test-${n}`, {
    ref: "refs/heads/main",
    tree: "c".repeat(40),
    outside: false,
    register: { oid, source: code },
    config: {
      keys: {},
      builtins: builtins ? { "keep-comments": ["**/issues/**"] } : {},
    },
  });
  if (typeof made === "string") throw new Error(made);
  const reg = made.write.registration;
  if (reg === null) throw new Error("no registration");
  return { reg, code, key: `r-test-${n}` };
}

/** A Loader whose `get` calls are counted. */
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

function change(
  path: string,
  status: EngineChange["status"],
  m: number[],
  extra: Partial<EngineChange> = {},
): EngineChange {
  return { path, status, m, ...extra };
}

function input(
  r: { reg: Registration; code: string; key: string },
  engine: EngineHooks,
  more: Partial<JudgeInput> = {},
): JudgeInput {
  return {
    env,
    repoKey: r.key,
    reg: r.reg,
    engine,
    updates: [{ ref: "refs/heads/main", old: A, new: B }],
    pusher: { name: "builder-1", kind: "agent" },
    admin: false,
    hooksGranted: false,
    skip: false,
    bundleCode: async () => r.code,
    registering: async () => ({ ok: true, count: 1, limit: 100, resets: 0 }),
    ...more,
  };
}

const KEEP_ONLY = `export function register(on) {}`;

describe("push hooks", () => {
  it("registers hooks in order, with matchers and names", async () => {
    const r = await registered(`
      export function register(on) {
        on("push", { paths: ["notes/**"], content: true }, function authorDate($, e, next) { return next(e); });
        on("push", ($, e, next) => next(e)).catch(() => undefined);
        on("push", { ref: "refs/heads/main", name: "mainOnly", partial: true }, async () => {});
      }`);
    expect(r.reg.hooks).toEqual([
      {
        module: "register.ts",
        name: "authorDate",
        event: "push",
        ref: null,
        paths: ["notes/**"],
        content: true,
        partial: false,
        catches: false,
      },
      {
        module: "register.ts",
        name: "push#2",
        event: "push",
        ref: null,
        paths: null,
        content: false,
        partial: false,
        catches: true,
      },
      {
        module: "register.ts",
        name: "mainOnly",
        event: "push",
        ref: ["refs/heads/main"],
        paths: null,
        content: false,
        partial: true,
        catches: false,
      },
    ]);
    expect(r.reg.builtins).toEqual({ "keep-comments": ["**/issues/**"] });
    // keep-comments' matcher comes last.
    expect(decodeURIComponent(specHeader(r.reg))).toBe(
      JSON.stringify({
        m: [
          { p: ["notes/**"], c: true },
          { p: [], c: false },
          { p: [], c: false },
          { p: ["**/issues/**"], c: false, b: true },
        ],
      }),
    );
  });

  it("refuses a register.ts that registers wrongly, naming what to fix", async () => {
    const bad = async (code: string) =>
      register(env, `r-bad-${++n}`, {
        ref: "refs/heads/main",
        tree: "c".repeat(40),
        outside: false,
        register: { oid: n.toString(16).padStart(40, "0"), source: code },
      });
    expect(await bad(`export const x = 1;`)).toBe(
      "register.ts: register.ts must export function register(on)",
    );
    expect(
      await bad(`export function register(on) { on("pull", () => {}); }`),
    ).toMatch(
      /on\("pull"\): register.ts can use the events "push" and "pushed"/,
    );
    expect(
      await bad(
        `export function register(on) { on("push", { path: ["x"] }, () => {}); }`,
      ),
    ).toMatch(/matcher key "path"/);
    const many = `export function register(on) { for (let i = 0; i < 65; i++) on("push", { paths: ["a/" + i] }, () => {}); }`;
    expect(await bad(many)).toMatch(/too many matchers/);
    expect(
      await register(env, "r-cfg", {
        ref: "refs/heads/main",
        tree: "c".repeat(40),
        outside: false,
        config: { error: "line 3: anchors aren't read" },
      }),
    ).toBe(".githost/config: line 3: anchors aren't read");
  });

  it("keep-comments refuses a deletion, beneath the program's hooks, with no Loader call when nothing else matches", async () => {
    const r = await registered(KEEP_ONLY);
    const kc = r.reg.hooks.length;
    const c = counting();
    const del = await judge(
      input(
        r,
        {
          refs: [
            {
              ref: "refs/heads/main",
              changes: [change("issues/1.md", "D", [kc])],
            },
          ],
        },
        { env: c.env },
      ),
    );
    expect(del.refused.get("refs/heads/main")).toBe("refused by keep-comments");
    expect(del.lines[0]).toMatch(
      /^githost's keep-comments \(built in\) refused refs\/heads\/main:\n {2}issues\/1\.md: .*set `deleted: true` in its front matter/,
    );
    expect(del.runs.map((x) => [x.hook, x.outcome])).toEqual([
      ["keep-comments", "refuse"],
    ]);
    const edit = await judge(
      input(
        r,
        {
          refs: [
            {
              ref: "refs/heads/main",
              changes: [change("issues/1.md", "M", [kc])],
            },
          ],
        },
        { env: c.env },
      ),
    );
    expect(edit.refused.size).toBe(0);
    const moved = keepComments(
      [change("issues/b/1.md", "R", [kc], { from: "issues/a/1.md" })],
      kc,
      false,
    );
    expect(moved).toBeNull();
    expect(c.calls()).toBe(0);
  });

  it("runs matched hooks in one Loader call: refuse, observe next, and a hook can't pass a built-in's refusal", async () => {
    const r = await registered(`
      export function register(on) {
        on("push", { paths: ["issues/**"] }, async function reword($, e, next) {
          const v = await next(e);
          $.log("beneath:", v === null ? "pass" : v.by);
          return undefined; // tries to pass whatever came from beneath
        });
        on("push", { paths: ["notes/**"], content: true }, function noteDated($, e) {
          for (const c of e.changes)
            if (c.new !== undefined && !c.new.startsWith("*(")) return { refuse: c.path + ": start a note with *(author, date)*" };
        });
      }`);
    const c = counting();
    const kc = r.reg.hooks.length;
    const got = await judge(
      input(
        r,
        {
          refs: [
            {
              ref: "refs/heads/main",
              changes: [change("issues/1.md", "D", [0, kc])],
            },
            {
              ref: "refs/heads/notes",
              changes: [
                change("notes/a.md", "M", [1], {
                  old: "*(x, 2026)*",
                  new: "undated",
                }),
              ],
            },
          ],
        },
        {
          env: c.env,
          updates: [
            { ref: "refs/heads/main", old: A, new: B },
            { ref: "refs/heads/notes", old: A, new: B },
          ],
        },
      ),
    );
    expect(c.calls()).toBe(1);
    expect(got.refused.get("refs/heads/main")).toBe("refused by keep-comments");
    expect(got.refused.get("refs/heads/notes")).toBe(
      "refused by hook noteDated",
    );
    expect(got.lines).toContain("register.ts: reword: beneath: keep-comments");
    expect(got.lines).toContain(
      "register.ts's hook noteDated refused refs/heads/notes:\n  notes/a.md: start a note with *(author, date)*",
    );
    expect(
      got.runs.map((x) => [
        x.ref.slice(11),
        x.hook,
        x.outcome,
        x.bundle !== null,
      ]),
    ).toEqual(
      [
        ["main", "keep-comments", "refuse", false],
        ["notes", "noteDated", "refuse", true],
        ["main", "reword", "pass", true],
      ].sort((p, q) => (p[0] === q[0] ? 0 : p[0] === "main" ? -1 : 1)),
    );
  });

  it("a content hook sees old and new text; one without content sees none", async () => {
    const r = await registered(
      `
      export function register(on) {
        on("push", { paths: ["notes/**"], content: true }, function sees($, e) {
          const c = e.changes[0];
          return { refuse: JSON.stringify([c.status, c.old, c.new, Object.isFrozen(e)]) };
        });
        on("push", { paths: ["notes/**"] }, function blind($, e, next) {
          const c = e.changes[0];
          $.log(JSON.stringify([c.old ?? null, c.new ?? null]));
          return next(e);
        });
      }`,
      false,
    );
    const got = await judge(
      input(r, {
        refs: [
          {
            ref: "refs/heads/main",
            changes: [
              change("notes/a.md", "M", [0, 1], {
                old: "before\n",
                new: "after\n",
              }),
            ],
          },
        ],
      }),
    );
    expect(got.lines).toContain("register.ts: blind: [null,null]");
    expect(got.lines.join("\n")).toContain(
      JSON.stringify(["M", "before\n", "after\n", true]),
    );
  });

  it("a throwing hook refuses naming itself; .catch decides instead; a hook skipped by one above is recorded", async () => {
    const thrown = await registered(
      `
      export function register(on) {
        on("push", function thrower() { throw new Error("boom"); });
      }`,
      false,
    );
    const got = await judge(input(thrown, {}));
    expect(got.refused.get("refs/heads/main")).toBe("refused by hook thrower");
    expect(got.lines[0]).toBe(
      "register.ts's hook thrower refused refs/heads/main:\n  threw: boom",
    );
    expect(got.runs.map((x) => [x.hook, x.outcome])).toEqual([
      ["thrower", "threw"],
    ]);
    const caught = await registered(
      `
      export function register(on) {
        on("push", function lower() { return { refuse: "never reached" }; });
        on("push", function caught() { throw new Error("handled"); }).catch(() => undefined);
      }`,
      false,
    );
    const passed = await judge(input(caught, {}));
    expect(passed.refused.size).toBe(0);
    expect(passed.runs.map((x) => [x.hook, x.outcome])).toEqual([
      ["caught", "pass"],
      ["lower", "not-reached"],
    ]);
  });

  it("fails closed on what a hook asked for and couldn't see, unless partial", async () => {
    const r = await registered(
      `
      export function register(on) {
        on("push", { paths: ["big/**"], content: true }, function strict() {});
        on("push", { paths: ["big/**"], content: true, partial: true }, function lenient($, e) { $.log(String(e.changes[0].omitted)); });
      }`,
      false,
    );
    const c = counting();
    const omitted = await judge(
      input(
        r,
        {
          refs: [
            {
              ref: "refs/heads/main",
              changes: [change("big/x.bin", "M", [0, 1], { omitted: "size" })],
            },
          ],
        },
        { env: c.env },
      ),
    );
    expect(omitted.refused.get("refs/heads/main")).toBe(
      "refused by hook strict",
    );
    expect(omitted.lines[0]).toMatch(
      /big\/x\.bin is over 64 KiB\. Push in smaller pieces, or, if the hook can judge part of a push, set partial: true in its matcher\./,
    );
    expect(c.calls()).toBe(0);
    const binary = await judge(
      input(r, {
        refs: [
          {
            ref: "refs/heads/main",
            changes: [change("big/x.bin", "M", [0, 1], { binary: true })],
          },
        ],
      }),
    );
    expect(binary.refused.size).toBe(0);
    const cut = await judge(
      input(r, { refs: [{ ref: "refs/heads/main", changes: [], cut: [0] }] }),
    );
    expect(cut.refused.get("refs/heads/main")).toBe("refused by hook strict");
    expect(cut.runs[0]?.outcome).toBe("cut");
  });

  it("an admin's .githost/-only push and -o githost.hooks=skip skip the program's hooks, recorded as skipped", async () => {
    const r = await registered(
      `export function register(on) { on("push", function no() { return { refuse: "no" }; }); }`,
    );
    const c = counting();
    const g = {
      ref: "refs/heads/main",
      tree: "d".repeat(40),
      outside: false,
      register: {
        oid: "e".repeat(40),
        source: `export function register(on) {}`,
      },
    };
    const recovery = await judge(
      input(r, { githost: g }, { env: c.env, admin: true }),
    );
    expect(recovery.refused.size).toBe(0);
    expect(recovery.runs.map((x) => x.outcome)).toEqual(["skipped"]);
    expect(recovery.registration?.registration?.hooks).toEqual([]);
    expect(c.calls()).toBe(1); // registering the new register.ts only
    const nonAdmin = await judge(input(r, { githost: g }));
    expect(nonAdmin.refused.get("refs/heads/main")).toBe(
      "refused: only an admin can change the hooks",
    );
    expect(nonAdmin.lines[0]).toMatch(
      /^githost refused refs\/heads\/main:\n {2}only a repository admin, or a grant naming \.githost\/, can change the hooks/,
    );
    // A writer whose path grant names .githost/ (the route checked its paths): theirs to change.
    const granted = await judge(
      input(r, { githost: g }, { env: c.env, hooksGranted: true }),
    );
    // Registered, and then judged by today's hook like any writer's push (it refuses everything).
    expect(granted.refused.get("refs/heads/main")).toBe("refused by hook no");
    expect(granted.registration?.registration?.hooks).toEqual([]);
    expect(c.calls()).toBe(3); // registering it, and today's hook
    // A route that checks no path grants says why under the refusal (pushhooks/write.ts adminOnly).
    const why = "this route checks no path grants: push it instead";
    const viaRoute = await judgeWrite(
      {
        env: c.env,
        repoKey: r.key,
        reg: r.reg,
        packs: [],
        update: { ref: "refs/heads/main", old: A, new: B },
        head: { ref: "refs/heads/main", oid: A },
        pusher: { name: "builder-1", kind: "agent" },
        admin: false,
        hooksGranted: false,
        adminOnly: why,
        bundleCode: async () => r.code,
        registering: async () => ({
          ok: true,
          count: 1,
          limit: 100,
          resets: 0,
        }),
      },
      { githost: g },
    );
    expect(viaRoute.refused?.endsWith(`\n  ${why}`)).toBe(true);
    expect(viaRoute.refused).toMatch(/^githost refused refs\/heads\/main:/);
    // A writer's change to the record's places alone (register.ts and built-ins as they are): theirs.
    const places = await judge(
      input(
        r,
        {
          githost: {
            ...g,
            register: { oid: r.reg.bundle ?? "", source: r.code },
            config: {
              keys: { status: "STATUS.md" },
              builtins: { "keep-comments": ["**/issues/**"] },
            },
          },
        },
        { env: c.env },
      ),
    );
    // Not githost's refusal: today's hook judges the push, as any writer's (it refuses everything).
    expect(places.refused.get("refs/heads/main")).toBe("refused by hook no");
    expect(places.registration?.code).toBeNull();
    expect(places.registration?.registration?.hooks).toEqual(r.reg.hooks);
    // One more Loader call: today's hook ran; none to register the unchanged register.ts.
    expect(c.calls()).toBe(4);
    const skipped = await judge(input(r, {}, { admin: true, skip: true }));
    expect(skipped.refused.size).toBe(0);
    expect(skipped.runs[0]?.outcome).toBe("skipped");
  });

  it("on an instance that turned hooks off, registered hooks are skipped with the reason, built-ins still judge, and a new register.ts is refused", async () => {
    const r = await registered(
      `export function register(on) { on("push", function no() { return { refuse: "no" }; }); }`,
    );
    // The instance turns hooks off: its config leaves the Worker Loader unbound.
    const off = { ...env, HookLoader: undefined };
    const kc = r.reg.hooks.length;
    const pushed = await judge(
      input(
        r,
        {
          refs: [
            { ref: "refs/heads/main", changes: [change("a.txt", "M", [0])] },
          ],
        },
        { env: off },
      ),
    );
    // The push goes through: the hook that refuses everything didn't run, and says why.
    expect(pushed.refused.size).toBe(0);
    expect(pushed.runs.map((x) => [x.outcome, x.message])).toEqual([
      ["skipped", HOOKS_OFF],
    ]);
    expect(pushed.lines).toContain(
      `hooks skipped for refs/heads/main: ${HOOKS_OFF}`,
    );
    // A built-in is the gateway's own: keep-comments still refuses deleting an issue.
    const deleting = await judge(
      input(
        r,
        {
          refs: [
            {
              ref: "refs/heads/main",
              changes: [change("issues/1.md", "D", [0, kc])],
            },
          ],
        },
        { env: off },
      ),
    );
    expect(deleting.refused.get("refs/heads/main")).toBe(
      "refused by keep-comments",
    );
    // A new register.ts can't be registered: refused, naming why and the way to turn hooks on.
    const made = await register(off, "r-test-off", {
      ref: "refs/heads/main",
      tree: "c".repeat(40),
      outside: false,
      register: {
        oid: "f".repeat(40),
        source: `export function register(on) {}`,
      },
      config: { keys: {}, builtins: {} },
    });
    expect(typeof made === "string" && made.startsWith(HOOKS_OFF)).toBe(true);
  });

  it("matches refs by name and glob", () => {
    expect(refMatches("refs/heads/main", "refs/heads/main")).toBe(true);
    expect(refMatches("refs/heads/*", "refs/heads/a/b")).toBe(false);
    expect(refMatches("refs/heads/**", "refs/heads/a/b")).toBe(true);
    expect(refMatches("refs/heads/release-*", "refs/heads/release-1.2")).toBe(
      true,
    );
  });
});

describe("write routes", () => {
  it("judge a commit only when something could judge it", async () => {
    const main = "refs/heads/main";
    // No registration: only a commit that could register hooks (.githost/ on the default branch).
    expect(writeJudged(null, main, main, ["src/a.ts"])).toBe(false);
    expect(writeJudged(null, main, main, [".githost/register.ts"])).toBe(true);
    expect(writeJudged(null, main, undefined, [".githost/config"])).toBe(true);
    expect(writeJudged(null, "refs/heads/x", main, [".githost/config"])).toBe(
      false,
    );
    // A hook on one branch: that branch only; never the merge queue's or a tag.
    const { reg } = await registered(
      `export function register(on) { on("push", { ref: ["refs/heads/release-*"] }, () => null); }`,
      false,
    );
    expect(writeJudged(reg, "refs/heads/release-1", main, ["a"])).toBe(true);
    expect(writeJudged(reg, main, main, ["a"])).toBe(false);
    expect(writeJudged(reg, "refs/tags/release-1", main, ["a"])).toBe(false);
    // A built-in covers every branch.
    const kc = await registered(KEEP_ONLY);
    expect(writeJudged(kc.reg, "refs/heads/any", main, ["a"])).toBe(true);
    expect(
      writeJudged(kc.reg, "refs/heads/gh-readonly-queue/main/pr-1", main, [
        "a",
      ]),
    ).toBe(false);
  });
});

describe("register.ts's strip", () => {
  it("strips the TypeScript a register.ts uses, and names the line of what it can't", async () => {
    const { strip } = await import("../src/pushhooks/strip");
    const got = strip(`import type { Hook } from "githost:hooks";
import { type X } from "nowhere";
enum Kind { Note = "note", Issue = "issue" }
interface E { changes: { path: string }[] }
const limits = { max: 3 } satisfies Record<string, number>;
export function register(on: (ev: "push", h: Hook) => void): void {
  on("push", ((_$: unknown, e: E) => (e.changes.length > limits.max ? { refuse: Kind.Note as string } : undefined)) as Hook);
}
let y = <X,>(v: X): X => v!;
`);
    if (!("code" in got)) throw new Error(got.error);
    expect(got.code).not.toMatch(/import|interface|satisfies|: unknown/);
    expect(got.code).toMatch(/export function register\(on\)/);
    expect(got.code).toMatch(/Kind\[?.*"note"/);
    const bad = strip(`export function register(on {\n}`);
    expect("error" in bad && bad.error).toMatch(
      /^register\.ts:1:\d+: Unexpected token/,
    );
  });
});
