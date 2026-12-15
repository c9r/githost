// Test switches stay out of shipped code (switches.ts): what counts as shipped, which
// names are switches, and that the list of remaining ones may only shrink.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  checkSwitches,
  OPERATOR_SETTINGS,
  ships,
  switchesIn,
  switchRefusals,
  testSide,
} from "./switches.ts";

void test("ships: an app's source and its wrangler config, not its tests or scripts", () => {
  assert.equal(ships("apps/gateway/src/hooks/target.ts"), true);
  assert.equal(ships("apps/gateway/wrangler.jsonc"), true);
  assert.equal(ships("apps/gateway/wrangler.production.jsonc"), true);
  assert.equal(ships("apps/gateway/test/hooks.test.ts"), false);
  assert.equal(ships("tests/api/run.ts"), false);
  assert.equal(ships("scripts/serve.ts"), false);
});

void test("switchesIn: DEV_*, *_PRIVATE_TARGETS, *_ALLOW_LOOPBACK, and nothing else", () => {
  const D = "DEV" + "_CLOCK";
  const W = "WEBHOOK" + "_PRIVATE_TARGETS";
  const L = "OAUTH_CIMD" + "_ALLOW_LOOPBACK";
  assert.deepEqual(
    switchesIn(`env.${W} === "allow" || env.${D} || env.${L} || env.${D}`),
    [D, L, W].sort(),
  );
  assert.deepEqual(
    switchesIn("env.REPACK_MAX_BYTES; env.DEVICE; PRIVATE_TARGET"),
    [],
  );
});

void test("switchRefusals: an unlisted read fails, and so does a listed one that's gone", () => {
  const D = "DEV" + "_CLOCK";
  const W = "WEBHOOK" + "_PRIVATE_TARGETS";
  const remaining = { "apps/a/src/x.ts": [D, W] };
  assert.deepEqual(
    switchRefusals(new Map([["apps/a/src/x.ts", [D, W]]]), remaining),
    [],
  );
  const added = switchRefusals(
    new Map([
      ["apps/a/src/x.ts", [D, W]],
      ["apps/a/src/y.ts", [D]],
    ]),
    remaining,
  );
  assert.equal(added.length, 1);
  assert.match(added[0] ?? "", /apps\/a\/src\/y\.ts: DEV_CLOCK, a test switch/);
  const gone = switchRefusals(new Map([["apps/a/src/x.ts", [D]]]), remaining);
  assert.equal(gone.length, 1);
  assert.match(
    gone[0] ?? "",
    /no longer uses WEBHOOK.*remove it from REMAINING/,
  );
});

void test("testSide: tests, tools and Vitest configs, not this check itself", () => {
  assert.equal(testSide("tests/api/run.ts"), true);
  assert.equal(testSide("scripts/serve.ts"), true);
  assert.equal(testSide("apps/gateway/test/events.test.ts"), true);
  assert.equal(testSide("apps/gateway/vitest.config.ts"), true);
  assert.equal(testSide("apps/gateway/src/hooks/target.ts"), false);
  assert.equal(testSide("tests/paths/switches.ts"), false);
});

void test("no operator setting turns a guard off; a test turning a guard's switch on is listed or refused", () => {
  // WEBHOOK_PRIVATE_TARGETS was the last: tests reach their receivers through serve's routing.
  assert.deepEqual(OPERATOR_SETTINGS, {});
  const W = "WEBHOOK" + "_PRIVATE_TARGETS";
  const tests = new Map([["tests/api/new.ts", [W]]]);
  const refused = switchRefusals(
    tests,
    {},
    {
      why: "an operator setting turned on by a test",
      list: "TESTS_REMAINING",
    },
  );
  assert.deepEqual(refused, [
    `tests/api/new.ts: ${W}, an operator setting turned on by a test`,
  ]);
});

void test("the tree is clean: shipped code reads only the switches still listed", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  assert.deepEqual(checkSwitches(root), []);
});
