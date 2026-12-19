// An agent's state as its page says it (lib/account/agent-state.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentState,
  stateWords,
  UNHEARD,
} from "../src/lib/account/agent-state.ts";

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
