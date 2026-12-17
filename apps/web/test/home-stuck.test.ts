// Home's stuck agents (lib/home/stuck.ts): one line per cause on Ready for you, the latest first,
// and nothing for a stop that was meant, a renewal, or waiting for a usage limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSaid } from "../src/lib/home/agents.ts";
import { stuckGroups } from "../src/lib/home/stuck.ts";

const now = (
  moment: string,
  why: string | null,
  at: number,
): AgentSaid["now"] =>
  ({
    moment,
    why,
    at,
    until: null,
    detail: null,
    by: null,
    session: "s",
  }) as unknown as AgentSaid["now"];

void test("stuck agents, grouped by cause, the latest first; asked-for stops aren't asks", () => {
  const got = stuckGroups([
    { login: "geo/a", now: now("ended", "budget", 10) },
    { login: "geo/b", now: now("ended", "budget", 30) },
    { login: "geo/c", now: now("failed", "turn", 20) },
    { login: "geo/d", now: now("failed", "start", 5) },
    { login: "geo/e", now: now("ended", "stopped", 40) },
    { login: "geo/f", now: now("ended", "renewed", 50) },
    { login: "geo/g", now: now("waiting", null, 60) },
    { login: "geo/h", now: null },
  ]);
  assert.deepEqual(
    got.map((g) => [g.why, g.act, g.agents.map((a) => a.login)]),
    [
      ["budget", "Fund", ["geo/b", "geo/a"]],
      ["failed", "Open", ["geo/c"]],
      ["start", "Open", ["geo/d"]],
    ],
  );
  assert.equal(got[0]?.words, "stopped: the budget ran out");
});
