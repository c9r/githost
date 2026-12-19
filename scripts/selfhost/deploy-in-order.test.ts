import assert from "node:assert/strict";
import { test } from "node:test";
import type { CfResult, Deploy } from "./cf.ts";
import { deployInOrder } from "./deploy-in-order.ts";

const ok: CfResult = { code: 0, stdout: "Deploy complete", stderr: "" };
// As cf 1.1.0 printed it on 2026-12-15, when the sign-in lapsed during an upload.
const refused: CfResult = {
  code: 1,
  stdout: "",
  stderr:
    "┌ APIError\n│ [10000] Authentication error [code: 10000]\n│ 401 Unauthorized\n└\n→ Try running: cf auth login",
};
const broken: CfResult = {
  code: 1,
  stdout: "",
  stderr: "[10021] Uncaught Error",
};

/** Deploys a, b and c, answering each call with the next of `answers`. */
async function trial(...answers: CfResult[]) {
  const calls: string[] = [];
  const kept: string[] = [];
  const stopped = await deployInOrder(
    ["a", "b", "c"].map((worker): Deploy => ({
      dir: ".",
      worker,
      instance: "i.json",
    })),
    {
      deploy: (d) => {
        calls.push(d.worker);
        return Promise.resolve(answers.shift() ?? ok);
      },
      say: () => undefined,
      keep: (worker) => {
        kept.push(worker);
        return `${worker}.log`;
      },
    },
  );
  return {
    calls: calls.join(""),
    kept: kept.join(""),
    message: stopped?.message ?? null,
  };
}

void test("every Worker goes up once, in order", async () => {
  assert.deepEqual(await trial(), { calls: "abc", kept: "abc", message: null });
});

void test("a sign-in refused partway is tried once more, and the rest go on", async () => {
  assert.deepEqual(await trial(ok, refused), {
    calls: "abbc",
    kept: "abbc",
    message: null,
  });
});

void test("refused twice, it stops and says which Workers are on which version", async () => {
  const { calls, message } = await trial(ok, refused, refused);
  assert.equal(calls, "abb");
  assert.match(message ?? "", /On this version: a\./);
  assert.match(message ?? "", /Not confirmed: b\. Still as before: c\./);
  assert.match(message ?? "", /tables/);
  assert.match(message ?? "", /Run the same command again/);
  assert.match(message ?? "", /b\.log/);
});

void test("any other failure isn't tried again", async () => {
  const { calls, message } = await trial(broken);
  assert.equal(calls, "a");
  assert.match(message ?? "", /On this version: none\./);
  assert.match(message ?? "", /10021/);
  assert.match(message ?? "", /Fix what's reported above first/);
});

void test("sign-in failing after an upload rolls back what went up, the last first, and stops", async () => {
  const calls: string[] = [];
  const back: string[] = [];
  const stopped = await deployInOrder(
    ["a", "b", "c"].map((worker): Deploy => ({
      dir: ".",
      worker,
      instance: "i.json",
    })),
    {
      deploy: (d) => {
        calls.push(d.worker);
        return Promise.resolve(ok);
      },
      say: () => undefined,
      keep: (worker) => `${worker}.log`,
      guard: (d) =>
        Promise.resolve(
          d.worker === "b"
            ? { name: "GET /api/v3/user", ok: false, detail: "HTTP 401" }
            : undefined,
        ),
      rollBack: (uploaded) => {
        back.push(...uploaded.map((d) => d.worker).reverse());
        return Promise.resolve({
          lines: uploaded.map((d) => `${d.worker}: back`),
          wentBack: ["b"],
          stayed: ["a"],
        });
      },
    },
  );
  assert.equal(calls.join(""), "ab");
  assert.equal(back.join(""), "ba");
  assert.ok(stopped !== undefined);
  assert.match(
    stopped.message,
    /after b's upload: GET \/api\/v3\/user, HTTP 401/,
  );
  assert.match(stopped.message, /Never uploaded: c\./);
  assert.equal(stopped.rolledBack, true);
  assert.match(
    stopped.why,
    /^NOT rolled back, still on this deploy: a\. .*after b's upload .*, so b went back\.$/,
  );
});

void test("a guard that holds says so after each upload, and none says nothing", async () => {
  const said: string[] = [];
  const deploys = ["a", "b"].map((worker): Deploy => ({
    dir: ".",
    worker,
    instance: "i.json",
  }));
  const ports = {
    deploy: () => Promise.resolve(ok),
    say: (line: string) => {
      said.push(line);
    },
    keep: (worker: string) => `${worker}.log`,
  };
  await deployInOrder(deploys, {
    ...ports,
    guard: () => Promise.resolve(undefined),
  });
  assert.deepEqual(
    said.filter((l) => l.includes("sign-in held")),
    [
      "  a: sign-in held after its upload",
      "  b: sign-in held after its upload",
    ],
  );
  said.length = 0;
  await deployInOrder(deploys, ports);
  assert.equal(said.filter((l) => l.includes("sign-in held")).length, 0);
});
