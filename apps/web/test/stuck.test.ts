// Stuck agents (lib/account/stuck.ts), the one rule Home's and /agents' Ready for you read: auth's
// state first (its person left, a spent budget, nothing hearing it), then the newest moment (a failed
// turn, a start or wake refused, a lost computer, a session ended on its budget), and nothing for a
// stop someone chose, a renewal, or waiting for a usage limit. Grouped one line per cause, the latest
// first, in words that follow the agents' names.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Tenant from "@githost/repo/tenant";
import { STUCK, stuckGroups, stuckOf } from "../src/lib/account/stuck.ts";

type Now = Tenant.Status.AgentNow;
const now = (moment: Now["moment"], why: Now["why"], at: number): Now => ({
  moment,
  why,
  at,
  until: null,
  detail: null,
  by: null,
  session: "s",
});
const facts = (n: Now | null) => ({
  creatorLeft: false,
  stopped: false,
  compact: null,
  exhaustedAt: null,
  now: n,
});

void test("a moment is stuck only where a person has to act", () => {
  const cause = (n: Now | null) => stuckOf(facts(n))?.cause ?? null;
  assert.equal(cause(now("ended", "budget", 1)), "budget");
  assert.equal(cause(now("failed", "turn", 1)), "failed");
  assert.equal(cause(now("failed", "start", 1)), "start");
  assert.equal(cause(now("failed", "wake-refused", 1)), "wake-refused");
  assert.equal(cause(now("ended", "runner-lost", 1)), "runner-lost");
  assert.equal(cause(now("ended", "stopped", 1)), null);
  assert.equal(cause(now("ended", "renewed", 1)), null);
  assert.equal(cause(now("ended", "retired", 1)), null);
  assert.equal(cause(now("waiting", null, 1)), null);
  assert.equal(cause(now("started", null, 1)), null);
  assert.equal(cause(null), null);
});

void test("auth's state comes first; a live session that's fine hides an older failed moment", () => {
  const failed = now("failed", "turn", 5);
  assert.equal(
    stuckOf({ ...facts(failed), creatorLeft: true })?.cause,
    "left",
  );
  const out = stuckOf({
    ...facts(failed),
    compact: { state: "exhausted", since: 3 },
    exhaustedAt: 4,
  });
  assert.deepEqual([out?.cause, out?.since, out?.act], ["budget", 4, "fund"]);
  assert.equal(
    stuckOf({ ...facts(null), compact: { state: "unheard", since: 2 } })
      ?.after,
    "hasn't heard you",
  );
  // A stop someone chose stands: it's meant, not stuck, whatever its last session said.
  assert.equal(stuckOf({ ...facts(failed), stopped: true }), null);
  assert.equal(
    stuckOf({ ...facts(failed), compact: { state: "running", since: 9 } }),
    null,
  );
  assert.equal(
    stuckOf({ ...facts(failed), compact: { state: "none", since: null } })
      ?.cause,
    "failed",
  );
});

void test("one line per cause, the latest first, its words agreeing with how many", () => {
  const got = stuckGroups(
    [
      ["geo/a", now("ended", "budget", 10)],
      ["geo/b", now("ended", "budget", 30)],
      ["geo/c", now("failed", "turn", 20)],
      ["geo/d", now("failed", "start", 5)],
      ["geo/e", now("ended", "stopped", 40)],
      ["geo/h", null],
    ].map(([login, n], i) => ({
      id: i,
      login: login as string,
      stuck: stuckOf(facts(n as Now | null)),
    })),
  );
  assert.deepEqual(
    got.map((g) => [g.cause, g.after, g.act, g.agents.map((a) => a.login)]),
    [
      ["budget", "are out of budget", "fund", ["geo/b", "geo/a"]],
      ["failed", "stopped: a turn failed", "transcript", ["geo/c"]],
      ["start", "couldn't start", "transcript", ["geo/d"]],
    ],
  );
});

void test("the words keep the person in charge: never needs, waiting on or asked of you", () => {
  for (const w of Object.values(STUCK))
    for (const s of [w.why, w.one, w.many])
      assert.doesNotMatch(s, /needs you|waiting on you|asked of you/i);
});
