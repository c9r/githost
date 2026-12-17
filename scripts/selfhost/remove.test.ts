import assert from "node:assert/strict";
import { test } from "node:test";
import type { CfResult } from "./cf.ts";
import { instanceNames, removeInstance } from "./remove.ts";

void test("an instance's names are its prefix's, one of each, and never another prefix's", () => {
  const n = instanceNames("walk");
  assert.ok(n.Worker.includes("walk-web") && n.Worker.includes("walk-engine"));
  assert.equal(n.Worker.length, 8);
  assert.ok(n.bucket.includes("walk-packs"));
  assert.ok(n.queue.includes("walk-dead"));
  assert.deepEqual(n["API token"], ["walk-packs-s3"]);
  for (const names of Object.values(n))
    for (const name of names as string[])
      assert.match(name, /^walk-[a-z]+(-[a-z0-9]+)*$/);
});

/** A pretend account: lists answer from `have`, deletes take from it. */
function account(have: Record<string, string[]>) {
  const calls: string[][] = [];
  const ok = (stdout: unknown): CfResult => ({
    code: 0,
    stdout: JSON.stringify(stdout),
    stderr: "",
  });
  const run = (args: string[]): Promise<CfResult> => {
    calls.push(args);
    const key = args.slice(0, 2).join(" ");
    const rows = (k: string, name: string, id = name) =>
      (have[k] ?? []).map((x) => ({ [name]: x, [id]: x }));
    if (args.includes("list"))
      switch (key) {
        case "workers list":
          return Promise.resolve(ok(rows("Worker", "name")));
        case "containers applications":
          return Promise.resolve(ok(rows("container", "name", "id")));
        case "queues list":
          return Promise.resolve(ok(rows("queue", "queue_name", "queue_id")));
        case "queues consumers":
          return Promise.resolve(ok([]));
        case "d1 list":
          return Promise.resolve(ok(rows("database", "name", "uuid")));
        case "kv namespaces":
          return Promise.resolve(ok(rows("kv", "title", "id")));
        case "r2 buckets":
          return Promise.resolve(ok({ buckets: rows("bucket", "name") }));
        case "r2 objects":
          return Promise.resolve(ok([]));
        case "accounts tokens":
          return Promise.resolve(ok(rows("token", "name", "id")));
      }
    if (args.includes("delete")) {
      const id = args.at(-1)!;
      for (const k of Object.keys(have))
        have[k] = have[k]!.filter((x) => x !== id);
      return Promise.resolve(ok(null));
    }
    return Promise.resolve({ code: 1, stdout: "", stderr: `no ${key}` });
  };
  return { run, calls };
}

void test("listing deletes nothing", async () => {
  const a = account({ Worker: ["walk-web", "walk-api"] });
  const out: string[] = [];
  const r = await removeInstance("walk", false, {
    run: a.run,
    say: (l) => out.push(l),
  });
  assert.deepEqual(r.left.sort(), ["walk-api", "walk-web"]);
  assert.ok(!a.calls.some((c) => c.includes("delete")));
  assert.ok(out.some((l) => l.includes("Worker: walk-api, walk-web")));
});

void test("removing deletes this release's names and leaves a longer prefix's alone", async () => {
  const a = account({
    Worker: ["walk-web", "walk-api", "walk-test-web", "walk-signin", "gh-web"],
    queue: ["walk-events", "walk-test-dead"],
    bucket: ["walk-packs", "walk-test-packs"],
    token: ["walk-packs-s3", "gh-packs-s3"],
    database: ["walk-signin"],
  });
  const r = await removeInstance("walk", true, {
    run: a.run,
    say: () => {},
  });
  assert.deepEqual(r.left, []);
  assert.deepEqual(r.others.sort(), [
    "Worker walk-test-web",
    "bucket walk-test-packs",
    "queue walk-test-dead",
  ]);
  const deleted = a.calls
    .filter((c) => c.includes("delete"))
    .map((c) => c.at(-1));
  assert.ok(!deleted.includes("walk-test-web"));
  assert.ok(!deleted.includes("gh-web"));
  assert.ok(!deleted.includes("gh-packs-s3"));
  assert.ok(deleted.includes("walk-packs") && deleted.includes("walk-signin"));
  // An older release's names go too: no longer prefix owns them.
  assert.ok(deleted.includes("walk-events"));
  assert.ok(!deleted.includes("walk-test-dead"));
});

void test("removing an instance never touches the account's backups, even under the prefix `githost`", async () => {
  assert.ok(!instanceNames("githost").bucket.includes("githost-backups"));
  assert.ok(!instanceNames("walk").bucket.includes("walk-backups"));
  const a = account({
    bucket: ["githost-packs", "githost-backups", "gh-packs"],
  });
  const r = await removeInstance("githost", true, {
    run: a.run,
    say: () => {},
  });
  assert.deepEqual(r.left, []);
  const touched = a.calls
    .filter((c) => c.includes("githost-backups"))
    .map((c) => c.join(" "));
  assert.deepEqual(touched, []);
  assert.ok(
    a.calls.some((c) => c.includes("delete") && c.includes("githost-packs")),
  );
});

void test("a token that may not list API tokens removes the rest and says the tokens went unread", async () => {
  const a = account({ Worker: ["walk-web"], bucket: ["walk-packs"] });
  const run = (args: string[]): Promise<CfResult> =>
    args.slice(0, 3).join(" ") === "accounts tokens list"
      ? Promise.resolve({
          code: 1,
          stdout: "",
          stderr: "[403] isn't for GET /accounts/x/tokens",
        })
      : a.run(args);
  const r = await removeInstance("walk", true, { run, say: () => undefined });
  assert.deepEqual(r.left, []);
  assert.deepEqual(r.unread, ["API tokens (the token may not list them)"]);
  assert.ok(
    a.calls.some((c) => c.includes("delete") && c.includes("walk-web")),
  );
});
