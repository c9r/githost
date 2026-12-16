// The hooks Worker, built as it deploys (`cf build`) and run in Miniflare with a real Worker
// Loader: its three routes load register.ts beside the runtime and answer what it said; a call
// that can't run says why.
import { execFileSync } from "node:child_process";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { Miniflare } from "miniflare";
import { workerOptions } from "../../../scripts/workers.ts";
import type { HooksAnswer } from "../src/contract.ts";

const DIR = resolve(import.meta.dirname, "..");

/** The built Worker in Miniflare, as serve runs it. */
async function worker(): Promise<Miniflare> {
  const built = (await readBuildOutput(DIR)).workers.default;
  const o = workerOptions(built, {});
  const mf = new Miniflare({
    workers: [o],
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
      cut: [],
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
    mf = await worker();
  });
  after(() => mf.dispose());

  void it("registers what register.ts registers", async () => {
    const { status, answer } = await post(mf, "/register", {
      key: "r1",
      bundle: "b1",
      code: `export function register(on) { on("pre-receive", function strict() {}); }`,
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
    const { answer } = await post(mf, "/pre-receive", {
      key: "r2",
      bundle: "b2",
      code: `export function register(on) { on("pre-receive", function no() { return { refuse: "not today" }; }); }`,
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

  void it("reacts to an issue: what the hook asks for comes back, and nothing of the others'", async () => {
    const { status, answer } = await post(mf, "/event", {
      key: "r4",
      bundle: "b4",
      code: `export function register(on) {
        on("issues.labeled", function triage($, e) {
          $.comment({ issue: e.issue.number }, e.event + " " + e.label.name);
        });
        on("issues", function unasked() { throw new Error("not matched"); });
      }`,
      input: {
        event: "issues.labeled",
        key: "#7",
        payload: {
          action: "labeled",
          issue: { number: 7 },
          label: { name: "bug" },
        },
        hooks: [0],
      },
    });
    strictEqual(status, 200);
    ok(answer.ran, JSON.stringify(answer));
    const { runs } = answer.result as { runs: { hook: string }[] };
    deepStrictEqual(
      runs.map((r) => r.hook),
      ["triage"],
    );
    ok(JSON.stringify(runs).includes("issues.labeled bug"));
  });

  void it("gives a push its changes by each hook's paths, and says where a refusal belongs", async () => {
    const { answer } = await post(mf, "/event", {
      key: "r5",
      bundle: "b5",
      code: `export function register(on) {
        on("push", { paths: ["docs/**"] }, function docs($, e) {
          $.log(e.event, e.ref, e.truncated, ...e.changes.map((c) => c.path));
        });
        on("push", function late() { return { refuse: "no" }; });
      }`,
      input: {
        event: "push",
        key: "refs/heads/main",
        payload: { ref: "refs/heads/main" },
        hooks: [0, 1],
        changes: [
          { path: "docs/a.md", status: "M", m: [0, 1] },
          { path: "src/a.ts", status: "M", m: [1] },
        ],
        cut: [0],
      },
    });
    ok(answer.ran, JSON.stringify(answer));
    const { runs, logs } = answer.result as {
      runs: { outcome: string; message: string | null }[];
      logs: string[];
    };
    deepStrictEqual(logs, ["docs: push refs/heads/main true docs/a.md"]);
    deepStrictEqual(
      runs.map((r) => r.outcome),
      ["pass", "threw"],
    );
    ok(runs[1]?.message?.includes('on("pre-receive"') === true);
  });

  void it("names an event's actions when the action is wrong, and every event when there's none such", async () => {
    const said = async (event: string): Promise<string> => {
      const { answer } = await post(mf, "/register", {
        key: "r6",
        bundle: event,
        code: `export function register(on) { on("${event}", () => {}); }`,
      });
      ok(answer.ran, JSON.stringify(answer));
      return (answer.result as { error: string }).error;
    };
    const action = await said("release.made");
    ok(action.includes('"release.published"') && !action.includes("issues"));
    const none = await said("pushed");
    ok(none.includes('"push"') && none.includes('"workflow_run"'));
    ok(!none.includes('"release.published"'));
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

  void it("refuses a request that isn't a bundle, and answers only its own routes", async () => {
    strictEqual((await post(mf, "/pre-receive", { key: "" })).status, 400);
    strictEqual((await post(mf, "/elsewhere", {})).status, 404);
    const get = await mf.dispatchFetch("http://hooks.local/pre-receive");
    strictEqual(get.status, 405);
  });
});
