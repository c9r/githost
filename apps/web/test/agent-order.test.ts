// The groups of /agents (lib/account/agent-order.ts): out of budget or a review asked is ready for you; a live session is
// working, newest word first; asleep and not running are apart; revoked agents are out and counted;
// a review asked of the person puts its row under ready for you.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FRESH_MS, groupRows } from "../src/lib/account/agent-order.ts";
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
      ? [
          {
            agent: `githost/${name}`,
            kind: "review",
            title: "A pull",
            href: "/p",
            at: NOW - 30 * 24 * HOUR,
          },
        ]
      : [],
});

type State = Pick<ShownCompact, "state">;
const names = (rows: readonly WorkRow[]) =>
  rows.map((r) => r.agent.name.slice("githost/".length));

void test("each agent in its group, the most recently heard first", () => {
  const sessions = new Map<string, State>([
    ["githost/spent", { state: "exhausted" }],
    ["githost/running-older", { state: "running" }],
    ["githost/running-newer", { state: "running" }],
    ["githost/starting", { state: "starting" }],
    ["githost/sleeper", { state: "asleep" }],
    ["githost/stopped", { state: "none" }],
  ]);
  const g = groupRows(
    [
      row("stopped", NOW - HOUR),
      row("running-older", NOW - 3 * HOUR),
      row("sleeper", NOW - 2 * HOUR),
      row("spent", NOW - 5 * HOUR),
      row("starting", undefined),
      row("running-newer", NOW - HOUR),
    ],
    (n) => sessions.get(n),
    () => undefined,
    NOW,
  );
  assert.deepEqual(names(g.ready), ["spent"]);
  assert.deepEqual(names(g.working), [
    "running-newer",
    "running-older",
    "starting",
  ]);
  assert.deepEqual(names(g.asleep), ["sleeper"]);
  assert.deepEqual(names(g.idle), ["stopped"]);
  assert.equal(g.revoked, 0);
});

void test("another owner's agent, with no session read, works while its words are fresh", () => {
  const g = groupRows(
    [row("fresh", NOW - HOUR), row("stale", NOW - FRESH_MS - HOUR)],
    () => undefined,
    () => undefined,
    NOW,
  );
  assert.deepEqual(names(g.working), ["fresh"]);
  assert.deepEqual(names(g.idle), ["stale"]);
});

void test("a review asked of the person is ready for them; revoked agents are out and counted", () => {
  const g = groupRows(
    [
      row("trial", undefined, { open: true }),
      row("quiet", undefined),
      row("gone", NOW - HOUR, { revoked: true }),
    ],
    () => ({ state: "none" }),
    () => undefined,
    NOW,
  );
  assert.deepEqual(names(g.ready), ["trial"]);
  assert.deepEqual(names(g.idle), ["quiet"]);
  assert.equal(g.revoked, 1);
});

void test("a push lately counts as heard from, for the order", () => {
  const g = groupRows(
    [row("quiet", NOW - 5 * HOUR), row("pusher", NOW - 9 * HOUR)],
    () => ({ state: "running" }),
    (n) => (n === "githost/pusher" ? NOW - HOUR : undefined),
    NOW,
  );
  assert.deepEqual(names(g.working), ["pusher", "quiet"]);
});
