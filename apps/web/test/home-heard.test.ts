// Home's agents' words where the Tenant doesn't answer them to the viewer (lib/home/heard.ts,
// lib/home/agents.ts orgReads): which Tenants are read as whom, which repositories are heard, and
// how a repository's words fill in only agents that acted and the Tenant left without words.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Said from "@githost/repo/said";
import { heardRepos, orgReads, withHeard } from "../src/lib/home/whose.ts";

const AGENT = 2 ** 40;
const a = (n: number) => AGENT + n;

void test("a person reads the orgs they own whole, first, and the agents they made at the rest", () => {
  assert.deepEqual(
    orgReads(
      [
        { sourceId: 5, role: "member" },
        { sourceId: 7, role: "owner" },
        { sourceId: 9, role: null },
        { sourceId: 1, role: "owner" },
      ],
      1,
    ),
    [
      { tenantId: 7, creatorId: null, entitled: true },
      { tenantId: 5, creatorId: 1, entitled: true },
      { tenantId: 9, creatorId: 1, entitled: false },
    ],
  );
});

void test("the repositories heard are where agents acted most, people's events not counted", () => {
  const ev = (repoId: number, actorId: number) => ({ repoId, actorId });
  assert.deepEqual(
    heardRepos([
      ev(3, a(1)),
      ev(4, a(1)),
      ev(4, a(2)),
      ev(5, 12),
      ev(5, 12),
      ev(5, 12),
      ev(6, a(3)),
    ]),
    [4, 3],
  );
});

const said = (
  agentId: number,
  at: number,
  text: string,
  number = 1,
): Said.Val => ({
  agentId,
  at,
  text,
  issue: { number },
  assuming: [],
  removed: null,
  statusId: at,
  homeId: 1,
});
const list = (...statuses: Said.Val[]): Said.List => ({ statuses, next: null });

void test("an agent the Tenant didn't answer, that acted, gets its newest words from the repositories", () => {
  const tenant = [
    { agentId: a(1), said: { text: "mine", at: 50, issue: null }, now: null },
    { agentId: a(2), said: null, now: null },
  ];
  const got = withHeard(
    tenant,
    new Set([a(1), a(2), a(3)]),
    [
      {
        repoId: 3,
        list: list(said(a(1), 90, "repo words"), said(a(2), 10, "older")),
      },
      {
        repoId: 4,
        list: list(said(a(2), 20, "newer", 8), said(a(4), 30, "not acting")),
      },
      { repoId: 5, list: null },
    ],
    (id) => (id === 5 ? undefined : `geo/r${String(id)}`),
  );
  const by = new Map(got.map((x) => [x.agentId, x.said]));
  // The Tenant's words stand; the repositories fill only what it left empty, newest of them.
  assert.equal(by.get(a(1))?.text, "mine");
  assert.deepEqual(by.get(a(2)), {
    text: "newer",
    at: 20,
    issue: { repoId: 4, repo: "geo/r4", number: 8 },
  });
  assert.equal(by.has(a(4)), false);
  assert.equal(by.has(a(3)), false);
});
