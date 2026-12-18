// The org audit log as an owner reads it (src/lib/account/audit.ts): everyone and every team it names
// by name, and what stood before and after in words, never a number or raw JSON (as GitHub's does).
import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type * as Audit from "@githost/lib/audit";
import { rowOf } from "../src/lib/account/audit.ts";

const AGENT = 2 ** 40 + 10;
const listed = (
  entry: Partial<Audit.Entry>,
  l: Partial<Audit.Listed> = {},
): Audit.Listed => ({
  seq: 7,
  origin: null,
  names: [
    { id: 101, name: "mona" },
    { id: AGENT, name: "geo/atlas" },
  ],
  teams: [{ id: 8_000_001, name: "core" }],
  repository: null,
  ...l,
  entry: {
    v: 1,
    act: "a",
    at: 1_000,
    by: { kind: "user", id: 101, owner: null, chain: [] },
    admin: false,
    through: { kind: "signed-in", id: null, session: null },
    from: null,
    what: "role",
    who: null,
    on: { kind: "organization", id: 104 },
    before: null,
    after: null,
    ...entry,
  },
});

void test("names an agent by its login and a team by its slug", () => {
  const agent = rowOf(
    "routing",
    listed({ who: { kind: "account", id: AGENT } }),
  );
  strictEqual(agent.who, "geo/atlas");
  const team = rowOf(
    "routing",
    listed({ who: { kind: "team", id: 8_000_001 } }),
  );
  strictEqual(team.who, "team core");
  const on = rowOf("routing", listed({ on: { kind: "agent", id: AGENT } }));
  strictEqual(on.on, "geo/atlas");
});

void test("says what stood in words, leaving out what was unset", () => {
  const r = rowOf(
    "routing",
    listed({
      before: { role: "read", refs: null, paths: null },
      after: { role: "write", refs: ["main", "release/*"], paths: [] },
    }),
  );
  strictEqual(r.before, "role read");
  strictEqual(r.after, "role write · branches main, release/* · folders none");
});

void test("names who gave what stood, and reads a flag as yes or no", () => {
  const r = rowOf(
    "routing",
    listed({ after: { givenBy: AGENT, shutOut: true } }),
  );
  strictEqual(r.after, "given by geo/atlas · shut out yes");
});
