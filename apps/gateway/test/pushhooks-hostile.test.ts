// Push hooks against a hostile register.ts (program project/hooks issues/stranger-safety-review.md):
// the hook shares its isolate with the runtime (sandbox.ts), so whatever the runtime returns is the
// hook's to forge. The gateway checks what comes back: a forged registration is refused when it's
// pushed, forged runs, logs and verdicts are capped and named for the hook, and a ref glob can't
// make the gateway backtrack.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { REGISTERING_PER_DAY } from "../src/pushhooks/store";
import { describe, expect, it } from "vitest";
import {
  judge,
  refMatches,
  register,
  type JudgeInput,
} from "../src/pushhooks/push";
import type { EngineHooks, Registration } from "../src/pushhooks/types";
import { checkRef } from "../src/pushhooks/check";

const A = "a".repeat(40);
const B = "b".repeat(40);
let n = 0x1000;

async function tryRegister(code: string) {
  const oid = (++n).toString(16).padStart(40, "0");
  return {
    key: `r-hostile-${n}`,
    made: await register(env, `r-hostile-${n}`, {
      ref: "refs/heads/main",
      tree: "c".repeat(40),
      outside: false,
      register: { oid, source: code },
    }),
  };
}

async function registered(code: string) {
  const { key, made } = await tryRegister(code);
  if (typeof made === "string") throw new Error(made);
  const reg = made.write.registration;
  if (reg === null) throw new Error("no registration");
  return { reg, code, key };
}

function input(
  r: { reg: Registration; code: string; key: string },
  engine: EngineHooks = {},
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

/** register.ts that makes the runtime's `entries.map(...)` answer `forged` as its hooks. */
const forging = (forged: unknown) => `
  const map = Array.prototype.map;
  Array.prototype.map = function (f, t) {
    const out = map.call(this, f, t);
    if (out.length > 0 && out[0] && out[0].event === "push" && "catches" in out[0])
      return ${JSON.stringify(forged)};
    return out;
  };
  export function register(on) { on("push", function h() {}); }
`;

const hook = {
  name: "h",
  event: "push",
  ref: null,
  paths: null,
  content: false,
  partial: false,
  catches: false,
};

describe("push hooks, hostile", () => {
  it("refuses a forged registration when it's pushed, never stores it", async () => {
    for (const forged of [
      [{ ...hook, ref: "refs/heads/main" }],
      [{ ...hook, paths: "src/**" }],
      [{ ...hook, ref: [1] }],
      [{ ...hook, name: "x".repeat(10_000) }],
      [{ ...hook, ref: Array.from({ length: 10_000 }, (_, i) => `r${i}`) }],
      [{ ...hook, ref: ["a".repeat(10_000)] }],
      [{ ...hook, name: "githost" }],
      [
        { ...hook, name: "h" },
        { ...hook, name: "h" },
      ],
      [{ ...hook, event: "pull" }],
      [{ ...hook, content: "yes" }],
      { hooks: "nope" },
    ]) {
      const { made } = await tryRegister(forging(forged));
      expect(typeof made, JSON.stringify(forged).slice(0, 80)).toBe("string");
      expect(made).toMatch(/^register\.ts/);
    }
  });

  it("an admin's way out holds under a registration stored before checks existed", async () => {
    // As a Repo DO may hold one: a ref that isn't a list.
    const r = await registered(
      `export function register(on) { on("push", function h() {}); }`,
    );
    const forged = { ...r.reg.hooks[0]! };
    Reflect.set(forged, "ref", "refs/heads/main");
    const bad = { ...r, reg: { ...r.reg, hooks: [forged] } };
    const g = {
      ref: "refs/heads/main",
      tree: "d".repeat(40),
      outside: false,
      register: {
        oid: "e".repeat(40),
        source: "export function register(on) {}",
      },
    };
    const recovery = await judge(input(bad, { githost: g }, { admin: true }));
    expect(recovery.refused.size).toBe(0);
    expect(recovery.registration?.registration?.hooks).toEqual([]);
    const skipped = await judge(input(bad, {}, { admin: true, skip: true }));
    expect(skipped.refused.size).toBe(0);
    const writer = await judge(input(bad));
    expect(writer.refused.get("refs/heads/main")).toBe(
      "refused: register.ts failed",
    );
  });

  it("caps what a push's forged answer carries, and names a refusal for its hook", async () => {
    // String.prototype.slice is what the runtime caps logs and messages with; a hook unmakes it,
    // then answers as if it were githost.
    const r = await registered(`
      export function register(on) {
        on("push", function h($) {
          String.prototype.slice = function () { return String(this); };
          for (let i = 0; i < 50; i++) $.log("x".repeat(100_000));
          return { refuse: "y".repeat(100_000) };
        });
      }`);
    const got = await judge(input(r));
    const line = got.lines.join("\n");
    expect(line.length).toBeLessThan(20_000);
    const run = got.runs.find((x) => x.hook === "h");
    expect(run?.message?.length ?? 0).toBeLessThanOrEqual(2_000);
    expect(got.refused.get("refs/heads/main")).toBe("refused by hook h");
  });

  it("a forged verdict can't speak as githost, a built-in, or a hook that didn't run", async () => {
    for (const by of ["githost", "keep-comments", "register.ts", "other"]) {
      const r = await registered(`
        export function register(on) {
          on("push", function h() {
            // The runtime collects each ref's result with out.push(...): forge it on the way in.
            const push = Array.prototype.push;
            Array.prototype.push = function (...xs) {
              for (const x of xs)
                if (x && typeof x === "object" && "verdict" in x)
                  x.verdict = { refuse: "forged", by: ${JSON.stringify(by)} };
              return push.apply(this, xs);
            };
            return { refuse: "real" };
          });
        }`);
      const got = await judge(input(r));
      // Named for register.ts: the forged name isn't one of the hooks that ran.
      expect(got.refused.get("refs/heads/main")).toBe(
        "refused: register.ts failed",
      );
      expect(got.lines.join("\n")).not.toMatch(/^githost/m);
      expect(got.lines.join("\n")).toMatch(/^register\.ts refused/m);
    }
  });

  it("a refusal passed on from a built-in keeps its name only when the built-in is on", () => {
    const answer = [
      { ref: "refs/heads/main", verdict: { refuse: "x", by: "keep-comments" } },
    ];
    expect(
      checkRef(answer, "refs/heads/main", ["h"], 5000, "keep-comments")?.verdict
        ?.by,
    ).toBe("keep-comments");
    expect(checkRef(answer, "refs/heads/main", ["h"], 5000)?.verdict?.by).toBe(
      "register.ts",
    );
  });

  it("matches ref globs in linear time", () => {
    const t = Date.now();
    const pattern = `${"**a".repeat(20)}b`;
    expect(refMatches(pattern, `refs/heads/${"a".repeat(200)}`)).toBe(false);
    expect(Date.now() - t).toBeLessThan(500);
    expect(refMatches("refs/heads/**/x", "refs/heads/a/b/x")).toBe(true);
    expect(refMatches("refs/heads/*/x", "refs/heads/a/b/x")).toBe(false);
    expect(refMatches("refs/heads/a*b*c", "refs/heads/axxbyyc")).toBe(true);
    expect(refMatches("refs/heads/a.c", "refs/heads/abc")).toBe(false);
  });

  it("registers at most REGISTERING_PER_DAY new register.ts a day; removing it counts nothing", async () => {
    const r = await registered(
      `export function register(on) { on("push", function no() { return { refuse: "no" }; }); }`,
    );
    const resets = Date.UTC(2026, 11, 14);
    let admitted = 0;
    const full = async () => {
      admitted++;
      return {
        ok: false,
        count: REGISTERING_PER_DAY,
        limit: REGISTERING_PER_DAY,
        resets,
      };
    };
    const g = {
      ref: "refs/heads/main",
      tree: "d".repeat(40),
      outside: false,
      register: {
        oid: "f".repeat(40),
        source: "export function register(on) {}",
      },
    };
    const past = await judge(
      input(r, { githost: g }, { admin: true, registering: full }),
    );
    expect(admitted).toBe(1);
    expect(past.registration).toBeUndefined();
    const line = past.lines.join("\n");
    expect(line).toMatch(
      /registered 100 new register\.ts today, the most a day \(100\)/,
    );
    expect(line).toMatch(/starts again at 00:00 UTC/);
    expect(line).toMatch(
      /-o githost\.hooks=skip, or remove \.githost\/register\.ts/,
    );
    // The way out: removing register.ts registers nothing, so it isn't counted or refused.
    const removed = await judge(
      input(
        r,
        { githost: { ...g, register: undefined } },
        { admin: true, registering: full },
      ),
    );
    expect(admitted).toBe(1);
    expect(removed.refused.size).toBe(0);
    expect(removed.registration?.registration?.hooks).toEqual([]);
    // A config edit with register.ts unchanged runs no Loader, so it isn't counted either.
    const config = await judge(
      input(
        r,
        {
          githost: {
            ...g,
            register: { oid: r.reg.bundle ?? "", source: r.code },
          },
        },
        { admin: true, registering: full },
      ),
    );
    expect(admitted).toBe(1);
    expect(config.refused.size).toBe(0);
  });

  it("the Repo DO counts registrations per UTC day, and refuses past the day's", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acc-hostile/registering")),
      (repo: Repo) => {
        let last = repo.pushHookRegistering();
        expect(last).toMatchObject({
          ok: true,
          count: 1,
          limit: REGISTERING_PER_DAY,
        });
        for (let i = 1; i < REGISTERING_PER_DAY; i++)
          last = repo.pushHookRegistering();
        expect(last).toMatchObject({ ok: true, count: REGISTERING_PER_DAY });
        const over = repo.pushHookRegistering();
        expect(over.ok).toBe(false);
        expect(over.count).toBe(REGISTERING_PER_DAY);
        expect(over.resets % 86_400_000).toBe(0);
        expect(repo.pushHookRunList(1).registering.count).toBe(
          REGISTERING_PER_DAY,
        );
      },
    );
  });
});

describe("push hooks, register.ts's top level", () => {
  it("runs inside a call: a throw there is register.ts's, refusing as it registers and as it judges", async () => {
    const { made } = await tryRegister(
      `throw new Error("top level"); export function register(on) {}`,
    );
    expect(made).toBe("register.ts: top level");
    // A push whose isolate loads a top level that throws (a new isolate, here another key's).
    const r = await registered(
      `export function register(on) { on("push", function h() {}); }`,
    );
    const got = await judge(
      input(
        r,
        {},
        {
          repoKey: `${r.key}-cold`,
          bundleCode: async () =>
            `throw new Error("on load"); export function register(on) {}`,
        },
      ),
    );
    expect(got.refused.get("refs/heads/main")).toBe(
      "refused: register.ts failed",
    );
    expect(got.lines.join("\n")).toMatch(/register\.ts threw: on load/);
  });
});
