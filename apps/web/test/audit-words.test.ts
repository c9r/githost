// The org audit log as an owner reads it (src/lib/account/audit.ts): each entry a sentence, with
// everyone and every team it names by name, and only what moved below it, in words.
import { deepStrictEqual, doesNotMatch, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type * as Audit from "@githost/lib/audit";
import { acceptedActs, rowOf } from "../src/lib/account/audit.ts";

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
const ORBIT = { on: { kind: "repository", id: 7 } } as const;
const read = { role: "read", refs: null, paths: null };

void test("names an agent by its login and a team by its slug", () => {
  const to = (who: Audit.Entry["who"]) =>
    rowOf(
      "geo",
      listed({ ...ORBIT, who, after: read }, { repository: "orbit" }),
    ).sentence;
  strictEqual(
    to({ kind: "account", id: AGENT }),
    "mona gave geo/atlas Read on geo/orbit",
  );
  strictEqual(
    to({ kind: "team", id: 8_000_001 }),
    "mona gave team core Read on geo/orbit",
  );
  strictEqual(
    rowOf("geo", listed({ on: { kind: "agent", id: AGENT } })).on,
    "geo/atlas",
  );
});

void test("an agent or a team nothing has a name for any more is still a sentence", () => {
  const gone = { names: [{ id: 101, name: "mona" }], teams: [] };
  strictEqual(
    rowOf(
      "geo",
      listed({ ...ORBIT, who: { kind: "team", id: 9 }, before: read }, gone),
    ).sentence,
    "mona took team 9’s Read on repository 7 away",
  );
  strictEqual(
    rowOf(
      "geo",
      listed(
        { what: "member", who: { kind: "account", id: 55 }, after: read },
        gone,
      ),
    ).sentence,
    "mona added account 55 to geo as read",
  );
});

void test("shows only what moved, in words, with who gave it by name", () => {
  const r = rowOf(
    "geo",
    listed({
      who: { kind: "account", id: AGENT },
      before: { ...read, givenBy: null },
      after: {
        role: "read",
        refs: ["refs/heads/main", "refs/heads/release/*"],
        paths: null,
        givenBy: AGENT,
      },
    }),
  );
  deepStrictEqual(r.changes, [
    { name: "Branches", before: "all", after: "main, release/*" },
    { name: "Given by", before: "none", after: "geo/atlas" },
  ]);
  doesNotMatch(JSON.stringify(r.changes), /refs\/heads|\{\\"/);
});

void test("an invitation taken up reads as accepted only where its own act ended the invitation", () => {
  const me = { kind: "account", id: 101 } as const;
  const orbit = { repository: "orbit" };
  const role = listed({ ...ORBIT, who: me, after: read }, orbit);
  const end = listed(
    { ...ORBIT, what: "invitation", who: me, before: read },
    orbit,
  );
  const other = listed({ ...end.entry, act: "b" }, orbit);
  deepStrictEqual([...acceptedActs([role, end])], ["a"]);
  deepStrictEqual([...acceptedActs([role, other])], []);
  strictEqual(
    rowOf("geo", role, true).sentence,
    "mona got Read on geo/orbit by accepting an invitation",
  );
  strictEqual(
    rowOf("geo", end, true).sentence,
    "mona accepted an invitation to geo/orbit",
  );
  strictEqual(
    rowOf("geo", role).sentence,
    "mona gave themselves Read on geo/orbit",
  );
});
