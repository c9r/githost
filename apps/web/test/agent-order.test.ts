// The order of /agents (lib/account/agent-order.ts): what's happening first, idle agents folded,
// revoked ones out, and something open for the viewer never the reason a row comes first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FRESH_MS, IDLE_MS, orderRows } from "../src/lib/account/agent-order.ts";
import type { WorkRow } from "../src/lib/account/at-work.ts";
import type { ShownCompact } from "../src/lib/account/people-index.ts";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const row = (
  name: string,
  saidAt: number | undefined,
  more: { revoked?: boolean; open?: boolean } = {},
): WorkRow => ({
  agent: {
    name: `githost/${name}`,
    kind: "agent",
    createdAt: null,
    ...(more.revoked === true ? { revoked: true } : {}),
  },
  said:
    saidAt === undefined
      ? null
      : {
          text: `${name} is on it`,
          at: saidAt,
          issue: null,
          guesses: [],
          moreGuesses: 0,
          assumedAt: null,
          standing: null,
        },
  silent: saidAt === undefined,
  open:
    more.open === true
      ? [{ agent: `githost/${name}`, kind: "review", title: "A pull", href: "/p", at: NOW - 30 * 24 * HOUR }]
      : [],
});

const running = { state: "running" } as const satisfies Pick<ShownCompact, "state">;

void test("fresh words first, newest first; then live sessions; then lately heard; idle folded", () => {
  const rows = [
    row("old", NOW - 5 * 24 * HOUR),
    row("fresh-older", NOW - 3 * HOUR),
    row("never", undefined),
    row("live-quiet", NOW - 3 * 24 * HOUR),
    row("yesterday", NOW - FRESH_MS - HOUR),
    row("fresh-newer", NOW - HOUR),
  ];
  const sessions = new Map<string, Pick<ShownCompact, "state">>([["githost/live-quiet", running]]);
  const o = orderRows(rows, (n) => sessions.get(n), () => undefined, NOW);
  assert.deepEqual(
    o.live.map((r) => r.agent.name),
    ["githost/fresh-newer", "githost/fresh-older", "githost/live-quiet", "githost/yesterday"],
  );
  assert.deepEqual(o.idle.map((r) => r.agent.name), ["githost/old", "githost/never"]);
  assert.equal(o.idleSince, NOW - 5 * 24 * HOUR);
  assert.equal(o.revoked, 0);
});

void test("something open doesn't lift a row; revoked agents are out and counted", () => {
  const o = orderRows(
    [row("trial", undefined, { open: true }), row("worker", NOW - HOUR), row("gone", NOW - HOUR, { revoked: true })],
    () => undefined,
    () => undefined,
    NOW,
  );
  assert.deepEqual(o.live.map((r) => r.agent.name), ["githost/worker"]);
  assert.deepEqual(o.idle.map((r) => r.agent.name), ["githost/trial"]);
  assert.equal(o.idleSince, undefined);
  assert.equal(o.revoked, 1);
});

void test("a push lately keeps an agent out of the fold", () => {
  const o = orderRows(
    [row("pusher", undefined)],
    () => undefined,
    () => NOW - IDLE_MS + HOUR,
    NOW,
  );
  assert.equal(o.live.length, 1);
});
