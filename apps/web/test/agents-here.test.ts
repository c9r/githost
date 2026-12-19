// Which agents a repository's Agents tab lists (lib/repo/agents-here.ts).
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type * as Tenant from "@githost/repo/tenant";
import { whoIsHere } from "../src/lib/repo/agents-here.ts";

const HERE = 7;
const THERE = 8;
const NOW = Date.UTC(2026, 11, 18);
const DAY = 24 * 3600_000;

const said = (
  agentId: number,
  repoId: number | null,
  removed = false,
): Tenant.Status.Val => ({
  id: agentId,
  at: NOW - DAY,
  agentId,
  session: null,
  removed: removed ? { by: 1, at: NOW } : null,
  sessionNow: null,
  agentNow: null,
  text: removed ? "" : "Measuring the repack.",
  issue: repoId === null ? null : { repo: "harbor/host", repoId, number: 4 },
});
const latest = (
  agentId: number,
  status: Tenant.Status.Val | null,
  actedAt: number | null,
): Tenant.Status.Latest => ({ agentId, status, actedAt });
const ids = (page: Tenant.Status.Latest[]): number[] =>
  whoIsHere(page, HERE, NOW).map((a) => a.id);

void test("lists those whose newest words name it, and those who acted in it this week, in the page's order", () => {
  deepStrictEqual(
    ids([
      latest(3, said(3, null), NOW - 2 * DAY),
      latest(1, said(1, HERE), null),
      latest(2, null, NOW - DAY),
    ]),
    [3, 1, 2],
  );
});

void test("leaves out those who are elsewhere, or were here longer ago", () => {
  deepStrictEqual(
    ids([
      latest(1, said(1, THERE), null),
      latest(2, said(2, null), NOW - 8 * DAY),
      latest(3, null, null),
    ]),
    [],
  );
});

void test("says when one who acted here has moved on to another repository", () => {
  const [a] = whoIsHere([latest(1, said(1, THERE), NOW - DAY)], HERE, NOW);
  strictEqual(a?.elsewhere, true);
});

void test("takes removed words as none", () => {
  deepStrictEqual(ids([latest(1, said(1, HERE, true), null)]), []);
  const [a] = whoIsHere([latest(1, said(1, HERE, true), NOW)], HERE, NOW);
  strictEqual(a?.said, null);
});
