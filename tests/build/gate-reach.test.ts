// scripts/gate-reach.ts: which suites a change reaches, from the files it touches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import {
  EVERY,
  reachOf,
  reached,
  unitReach,
  workspace,
} from "../../scripts/gate-reach.ts";

const sorted = (s: Iterable<string>): string[] => [...s].sort();

void test("a stylesheet reaches the web UI's suites, not git, the API or cargo", () => {
  const r = reached(["apps/web/src/styles/global.css"]);
  assert.deepEqual(sorted(r), ["signin", "ui", "unit", "web"]);
  for (const s of ["api", "battery", "cargo", "backup", "gh"] as const)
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

void test("shared machinery and unknown files reach every suite", () => {
  assert.deepEqual(sorted(reached(["scripts/serve-system.ts"])), sorted(EVERY));
  assert.deepEqual(sorted(reached(["pnpm-lock.yaml"])), sorted(EVERY));
  assert.deepEqual(sorted(reachOf("somewhere/new.ts")), sorted(EVERY));
});

void test("a suite's own tests reach only it", () => {
  assert.deepEqual(sorted(reached(["tests/battery/run.ts"])), ["battery"]);
  assert.deepEqual(
    sorted(reached(["tests/selfhost/run.ts", "scripts/selfhost/dry-api.ts"])),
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

const packages = workspace(join(import.meta.dirname, "../.."));
const units = (...files: string[]): string[] | undefined => {
  const r = unitReach(files, packages);
  return r === undefined ? undefined : sorted(r);
};

void test("a page reaches only the web UI's own unit tests; the repository Worker, every dependent's", () => {
  assert.deepEqual(units("apps/web/src/pages/index.astro"), ["apps/web"]);
  const repo = units("apps/repo/src/service.ts") ?? [];
  for (const d of ["apps/repo", "apps/auth", "apps/api", "apps/web"])
    assert.ok(repo.includes(d), d);
  // Through apps/hooks, which apps/repo depends on.
  assert.equal(units("apps/hooks/src/service.ts")?.includes("apps/auth"), true);
  assert.equal(units("apps/auth/src/service.ts")?.includes("apps/repo"), false);
});

void test("a package's test file reaches only that package", () => {
  assert.deepEqual(reachOf("apps/repo/test/tenant-domain.test.ts"), ["unit"]);
  assert.deepEqual(units("apps/repo/test/tenant-domain.test.ts"), [
    "apps/repo",
  ]);
  // A fixture isn't a test file: other packages' tests may read it.
  assert.ok((units("apps/repo/test/fixtures/tenant.ts") ?? []).length > 1);
});

void test("outside the packages: the parity record is the web UI's, shared machinery is everyone's", () => {
  assert.deepEqual(units("tests/parity/git.ts"), ["apps/web"]);
  assert.equal(units("pnpm-lock.yaml"), undefined);
  assert.deepEqual(units("README.md"), []);
});
