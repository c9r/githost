// scripts/gate-reach.ts: which suites a change reaches, from the files it touches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EVERY, reachOf, reached } from "../../scripts/gate-reach.ts";

const sorted = (s: Iterable<string>): string[] => [...s].sort();

void test("a stylesheet reaches the web UI's suites, not git, the API or cargo", () => {
  const r = reached(["apps/web/src/styles/global.css"]);
  assert.deepEqual(sorted(r), ["signin", "ui", "unit", "web"]);
  for (const s of ["api", "battery", "cargo", "upgrade", "gh"] as const)
    assert.equal(r.has(s), false, s);
});

void test("the web UI's Worker config also reaches the selfhost dry run", () => {
  assert.equal(reached(["apps/web/wrangler.jsonc"]).has("selfhost"), true);
});

void test("prose and CI files reach no suite (tsc, fmt and lint still run)", () => {
  assert.equal(
    reached(["README.md", "CHANGELOG.md", ".github/workflows/gate.yml"]).size,
    0,
  );
});

void test("the engine reaches cargo and everything served, not the plugin", () => {
  const r = reached(["crates/engine/src/lib.rs"]);
  assert.equal(r.has("cargo"), true);
  assert.equal(r.has("battery"), true);
  assert.equal(r.has("plugin"), false);
});

void test("the gateway reaches everything served, but not cargo", () => {
  const r = reached(["apps/gateway/src/index.ts"]);
  assert.equal(r.has("api"), true);
  assert.equal(r.has("cargo"), false);
});

void test("shared machinery and unknown files reach every suite", () => {
  assert.deepEqual(sorted(reached(["scripts/serve.ts"])), sorted(EVERY));
  assert.deepEqual(sorted(reached(["pnpm-lock.yaml"])), sorted(EVERY));
  assert.deepEqual(sorted(reachOf("somewhere/new.ts")), sorted(EVERY));
});

void test("a suite's own tests reach only it", () => {
  assert.deepEqual(sorted(reached(["tests/battery/run.ts"])), ["battery"]);
  assert.deepEqual(
    sorted(reached(["tests/selfhost/run.ts", "scripts/selfhost/preflight.ts"])),
    ["selfhost"],
  );
});

void test("the brand kit reaches its own test; the icons it serves reach the web UI's suites too", () => {
  assert.deepEqual(sorted(reached(["brand/mark/g-critter.ts"])), ["brand"]);
  assert.deepEqual(sorted(reached(["apps/web/public/favicon.svg"])), [
    "brand",
    "signin",
    "ui",
    "unit",
    "web",
  ]);
});

void test("files add up", () => {
  assert.deepEqual(
    sorted(reached(["plugins/githost/src/x.ts", "tests/gh/run.ts"])),
    // tests/gh's catalog is also unit's (apps/gateway/test/graphql-catalog.test.ts).
    ["gh", "plugin", "unit"],
  );
});
