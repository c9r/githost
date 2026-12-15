// The hooks Worker, built as it deploys (`cf build`) and run in Miniflare with a real Worker
// Loader: its three routes load register.ts beside the runtime and answer what it said; a call
// that can't run says why; with hooks off (no Loader) every call answers HOOKS_OFF.
import { execFileSync } from "node:child_process";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { Miniflare } from "miniflare";
import { workerOptions } from "../../../scripts/workers.ts";
import type { HooksAnswer } from "../src/contract.ts";

const DIR = resolve(import.meta.dirname, "..");

/** The built Worker in Miniflare, as serve runs it; without its Loader when hooks are off. */
async function worker(hooks: boolean): Promise<Miniflare> {
  const built = (await readBuildOutput(DIR)).workers.default;
  const o = workerOptions(built, {});
  const env = { ...o.config.env };
  if (!hooks) delete env.HookLoader;
  const mf = new Miniflare({
    workers: [{ ...o, config: { ...o.config, env } }],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
  return mf;
}

const ZERO = "0".repeat(40);
const ONE = "1".repeat(40);

/** A push of one ref, with hook 0 matched and no built-in verdict. */
const pushInput = {
  pusher: { name: "alice", kind: "user" },
  refs: [
    {
      ref: "refs/heads/main",
      old: ZERO,
      new: ONE,
      changes: [],
      hooks: [0],
      builtin: null,
    },
  ],
};

async function post(
  mf: Miniflare,
  path: string,
  body: unknown,
): Promise<{ status: number; answer: HooksAnswer }> {
  const res = await mf.dispatchFetch(`http://hooks.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, answer: (await res.json()) as HooksAnswer };
}

before(() => {
  execFileSync("npx", ["cf", "build", "--quiet", "--mode", "local"], {
    cwd: DIR,
    stdio: "pipe",
  });
});

void describe("with hooks on", () => {
  let mf: Miniflare;
  before(async () => {
    mf = await worker(true);
  });
  after(() => mf.dispose());

  void it("registers what register.ts registers", async () => {
    const { status, answer } = await post(mf, "/register", {
      key: "r1",
      bundle: "b1",
      code: `export function register(on) { on("push", function strict() {}); }`,
    });
    strictEqual(status, 200);
    ok(answer.ran, JSON.stringify(answer));
    const result = answer.result as { hooks: { name: string }[] };
    deepStrictEqual(
      result.hooks.map((h) => h.name),
      ["strict"],
    );
  });

  void it("judges a push: a hook's refusal comes back as its ref's verdict", async () => {
    const { answer } = await post(mf, "/push", {
      key: "r2",
      bundle: "b2",
      code: `export function register(on) { on("push", function no() { return { refuse: "not today" }; }); }`,
      input: pushInput,
    });
    ok(answer.ran, JSON.stringify(answer));
    const [main] = answer.result as {
      ref: string;
      verdict: { refuse: string } | null;
    }[];
    strictEqual(main?.ref, "refs/heads/main");
    strictEqual(main.verdict?.refuse, "not today");
  });

  void it("a register.ts that throws is the runtime's answer, not a failed call", async () => {
    const { answer } = await post(mf, "/register", {
      key: "r3",
      bundle: "b3",
      code: `throw new Error("broken");`,
    });
    ok(answer.ran, JSON.stringify(answer));
    ok("error" in (answer.result as object));
  });

  void it("refuses a request that isn't a bundle, and answers only its three routes", async () => {
    strictEqual((await post(mf, "/push", { key: "" })).status, 400);
    strictEqual((await post(mf, "/elsewhere", {})).status, 404);
    const get = await mf.dispatchFetch("http://hooks.local/push");
    strictEqual(get.status, 405);
  });
});

void describe("with hooks off", () => {
  let mf: Miniflare;
  before(async () => {
    mf = await worker(false);
  });
  after(() => mf.dispose());

  void it("answers every call with why it didn't run", async () => {
    for (const path of ["/register", "/push", "/pushed"]) {
      const { status, answer } = await post(mf, path, {
        key: "r",
        bundle: "b",
        code: "",
        input: pushInput,
      });
      strictEqual(status, 200);
      deepStrictEqual(answer, {
        ran: false,
        why: "off",
        message: "hooks are off on this instance",
        ms: 0,
      });
    }
  });
});
