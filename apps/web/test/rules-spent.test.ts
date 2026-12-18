// "What starts agents here" (githost#114): each rule's line says what the agents it started spent,
// counting a row only when its own owner, asked once, named its agent as one the viewer may read (as
// "Spent on this", rev-auth on githost#51). A rule since removed keeps its line while it has spend
// shown; one with nothing shown doesn't.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Listing } from "@githost/repo/pushhooks";
import type * as Spend from "@githost/repo/spend";
import {
  rulesShown,
  startingHooks,
  type RuleHook,
} from "../src/lib/repo/rules-shown.ts";

const row = (
  rule: string,
  agentId: number,
  ownerId: number,
  microUsd: number,
  kind = "mod",
): Spend.RuleRow => ({
  kind,
  rule,
  agentId,
  budgetId: agentId,
  ownerId,
  microUsd,
  at: agentId * 10,
  // Half of it this week.
  weekMicroUsd: Math.floor(microUsd / 2),
});

const stale: RuleHook = {
  kind: "mod",
  rule: "staleStatus",
  name: "staleStatus",
  event: "schedule",
  schedule: { every: "day", next: 99 },
  starts: { agent: "acme/clerk" },
};
const docs: RuleHook = {
  kind: "mod",
  rule: "tryFromDocs",
  name: "tryFromDocs",
  event: "issues.labeled",
  schedule: null,
  starts: { agent: "acme/reader" },
};

void test("each registered rule gets a line, in register.ts's order, with what its readable agents spent", () => {
  const lines = rulesShown(
    [stale, docs],
    [
      row("tryFromDocs", 7, 40, 900),
      row("staleStatus", 5, 40, 300),
      row("staleStatus", 6, 40, 200),
      // The same agent's, out of another budget: still one agent.
      { ...row("staleStatus", 6, 40, 100), budgetId: 5 },
    ],
    false,
    new Map([[40, new Set([5, 6, 7])]]),
  );
  assert.deepEqual(
    lines.map((l) => [
      l.rule,
      l.spent.microUsd,
      l.spent.weekMicroUsd,
      l.spent.agents,
      l.spent.lastAt,
      l.spent.withheld,
    ]),
    [
      ["staleStatus", 600, 2, 60, false],
      ["tryFromDocs", 900, 1, 70, false],
      ["staleStatus", 500, 250, 2, 3, 5, 60, false],
      ["tryFromDocs", 900, 450, 1, 3, 7, 70, false],
    ],
  );
});

void test("an agent the viewer can't read isn't counted, and its rule's line says so", () => {
  const lines = rulesShown(
    [stale, docs],
    [
      row("staleStatus", 5, 40, 300),
      row("staleStatus", 6, 41, 200),
      row("tryFromDocs", 8, 41, 50),
    ],
    false,
    // Owner 41 wasn't asked, or named none: owner 40 can't vouch for its agents.
    new Map([[40, new Set([5, 6, 8])]]),
  );
  assert.deepEqual(
    lines.map((l) => [
      l.rule,
      l.spent.microUsd,
      l.spent.agents,
      l.spent.withheld,
    ]),
    [
      ["staleStatus", 300, 1, true],
      ["tryFromDocs", 0, 0, true],
    ],
  );
});

void test("rows past those read mark every line withheld", () => {
  const lines = rulesShown(
    [stale, docs],
    [row("staleStatus", 5, 40, 300)],
    true,
    new Map([[40, new Set([5])]]),
  );
  assert.deepEqual(
    lines.map((l) => l.spent.withheld),
    [true, true],
  );
});

void test("a rule no longer registered, and assignment, follow with what they spent, costliest first", () => {
  const lines = rulesShown(
    [docs],
    [
      row("gone", 5, 40, 100),
      row("", 6, 40, 400, "assignment"),
      row("hidden", 7, 41, 999),
    ],
    false,
    new Map([[40, new Set([5, 6])]]),
  );
  assert.deepEqual(
    lines.map((l) => [
      l.kind,
      l.label,
      l.registered === null,
      l.spent.microUsd,
    ]),
    [
      ["mod", "tryFromDocs", false, 0],
      ["assignment", "", true, 400],
      ["mod", "gone", true, 100],
    ],
  );
});

void test("only hooks with start are rules, a schedule's with when it's next due", () => {
  const listing: Pick<Listing, "registration" | "schedules"> = {
    registration: {
      tree: "t",
      bundle: "b",
      builtins: { "keep-comments": null },
      hooks: [
        {
          module: "register.ts",
          name: "noHomePaths",
          event: "pre-receive",
          ref: null,
          paths: null,
          content: true,
          partial: false,
          work: false,
          catches: false,
          from: null,
        },
        {
          module: "register.ts",
          name: "staleStatus",
          event: "schedule",
          ref: null,
          paths: null,
          content: false,
          partial: false,
          work: false,
          catches: false,
          from: null,
          start: "acme/clerk",
          schedule: { every: "day", at: "07:00" },
        },
        {
          module: "register.ts",
          name: "fix",
          event: "issues.assigned",
          ref: null,
          paths: null,
          content: false,
          partial: false,
          work: false,
          catches: false,
          from: null,
          start: { assignee: ["acme/*"] },
        },
      ],
    },
    schedules: [
      {
        hook: "staleStatus",
        every: "day",
        at: "07:00",
        next: 1234,
        last: null,
      },
    ],
  };
  assert.deepEqual(startingHooks(listing), [
    {
      kind: "mod",
      rule: "staleStatus",
      name: "staleStatus",
      event: "schedule",
      schedule: { every: "day", next: 1234 },
      starts: { agent: "acme/clerk" },
    },
    {
      kind: "mod",
      rule: "fix",
      name: "fix",
      event: "issues.assigned",
      schedule: null,
      starts: { assignee: ["acme/*"] },
    },
  ]);
  assert.deepEqual(startingHooks(null), []);
});
