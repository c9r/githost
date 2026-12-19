// An agent's state as its page says it (lib/account/agent-state.ts): working, and whether it gets its
// messages; done for now between turns, and why it stopped, with the one next act, where something is
// against it.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentState,
  stateWords,
  UNHEARD,
} from "../src/lib/account/agent-state.ts";
import type { AgentSession, AsleepWhy } from "../src/lib/sessions.ts";

const RESET = Date.UTC(2026, 11, 18, 12);

// Only what agentState reads of a live session: its id and what's against it.
const session = (asleepWhy: AsleepWhy | null, runner = "r1") =>
  ({ id: "s1", runner, asleepWhy }) as AgentSession;

const asleep = (why: AsleepWhy | null) =>
  agentState({
    compact: { state: "asleep", since: 5, session: "s1" },
    newest: session(why),
    budget: null,
    gone: null,
  });

void test("asleep with nothing against it is done for now", () => {
  const s = asleep(null);
  assert.equal(s.state, "done");
  assert.equal(s.why, null);
  assert.equal(s.next, "none");
});

void test("asleep on a person's own machine, it says githost can't start it there", () => {
  const s = agentState({
    compact: { state: "asleep", since: 5, session: "s1" },
    newest: session(null, "machine:0b5e2a4c"),
    budget: null,
    gone: null,
  });
  assert.equal(s.state, "done");
  assert.match(s.why ?? "", /^Claude Code isn't open on its machine/);
  assert.equal(s.next, "none");
});

void test("asleep after a refused turn has failed, says why, and can be started again", () => {
  const s = asleep({
    why: "Claude refused its last turn",
    until: null,
    next: "restart",
  });
  assert.equal(s.state, "failed");
  assert.equal(s.label, "Failed");
  assert.equal(s.why, "Claude refused its last turn");
  assert.equal(s.next, "restart");
  assert.equal(s.live, true);
});

void test("asleep on its owner's Claude limit says so, and when it starts again by itself", () => {
  const s = asleep({
    why: "out of Claude usage",
    until: RESET,
    next: "wait",
  });
  assert.equal(s.label, "Out of Claude usage");
  assert.equal(s.until, RESET);
  assert.equal(s.next, "wait");
});

void test("asleep for want of funds, it's out of budget", () => {
  const s = asleep({
    why: "ran out of budget",
    until: null,
    next: "fund",
  });
  assert.equal(s.state, "exhausted");
  assert.equal(s.label, undefined);
  assert.equal(s.next, "fund");
});

void test("what's against another session of its isn't said of this one", () => {
  const s = agentState({
    compact: { state: "asleep", since: 5, session: "s2" },
    newest: session({
      why: "Claude refused its last turn",
      until: null,
      next: "restart",
    }),
    budget: null,
    gone: null,
  });
  assert.equal(s.state, "done");
});

void test("nothing taking its messages is said beside Working, not instead of it", () => {
  const s = agentState({
    compact: { state: "unheard", since: 5, session: "s1" },
    newest: undefined,
    budget: null,
    gone: null,
  });
  assert.equal(s.state, "running");
  assert.equal(s.label, "Working");
  assert.equal(s.unheard, 5);
  const row = stateWords("unheard", {
    exhausted: false,
    stopped: false,
    hadWork: true,
  });
  assert.equal(row.label, UNHEARD);
});

void test("a working agent that gets its messages says only that", () => {
  const s = agentState({
    compact: { state: "running", since: 5, session: "s1" },
    newest: undefined,
    budget: null,
    gone: null,
  });
  assert.equal(s.label, "Working");
  assert.equal(s.unheard, undefined);
});
