// A repository's Agents page (lib/repo/at-work-words.ts): what's on it, and what an open one changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  A_DAY,
  changed,
  DONE_SHOWN,
  doneOf,
  nowOf,
  ownersOf,
} from "../src/lib/repo/at-work-words.ts";
import { statusParts } from "../src/lib/status-refs.ts";

const NOW = 1_000 * A_DAY;
const AGENT = 2 ** 41;
const said = (agentId: number, ago: number, text = "On it.") => ({
  agentId,
  at: NOW - ago,
  text,
  removed: null as unknown,
});

void test("each agent's newest words from the last day, newest first", () => {
  const rows = [said(1, 50), said(2, 10), said(1, 20), said(3, A_DAY)];
  assert.deepEqual(
    nowOf(rows, NOW).map((x) => [x.agentId, NOW - x.at]),
    [
      [2, 10],
      [1, 20],
      [3, A_DAY],
    ],
  );
});

void test("words from before the last day, taken back or empty aren't on it", () => {
  const rows = [
    said(1, A_DAY + 1),
    { ...said(2, 5), removed: { by: 9, at: NOW } },
    said(3, 5, "  "),
  ];
  assert.deepEqual(nowOf(rows, NOW), []);
});

void test("words taken back leave the ones before them", () => {
  const rows = [{ ...said(1, 5), removed: { by: 9 } }, said(1, 60, "Before.")];
  assert.deepEqual(
    nowOf(rows, NOW).map((x) => x.text),
    ["Before."],
  );
});

const pull = (authorId: number, ago: number) => ({ authorId, at: NOW - ago });

void test("what agents got merged today, without what people did", () => {
  const r = doneOf([pull(7, 1), pull(AGENT, 90), pull(AGENT, 30)], NOW);
  assert.equal(r.today, true);
  assert.deepEqual(
    r.done.map((p) => NOW - p.at),
    [30, 90],
  );
});

void test("the latest they got merged, where nothing was today", () => {
  const old = Array.from({ length: DONE_SHOWN + 3 }, (_, i) =>
    pull(AGENT, A_DAY * (i + 2)),
  );
  const r = doneOf(old, NOW);
  assert.equal(r.today, false);
  assert.equal(r.done.length, DONE_SHOWN);
  assert.deepEqual(doneOf([pull(7, 1)], NOW), { done: [], today: false });
});

void test("each owner once, whatever the case of its name", () => {
  assert.deepEqual(ownersOf(["harbor/a", "mara/b", "Harbor/c"]), [
    "Harbor",
    "mara",
  ]);
});

void test("an open page: new words wait, words taken back go at once", () => {
  const shown = [
    { agent: "a", at: 30 },
    { agent: "b", at: 20 },
    { agent: "c", at: 10 },
  ];
  assert.deepEqual(changed(shown, shown), { gone: [], back: [], fresh: [] });
  assert.deepEqual(
    changed(shown, [
      { agent: "c", at: 50 },
      { agent: "d", at: 60 },
      { agent: "a", at: 5 },
    ]),
    { gone: ["b"], back: ["a"], fresh: ["d", "c"] },
  );
});

void test("an agent it names leads where the page says", () => {
  const href = (login: string) => `/pulls/${login}`;
  assert.deepEqual(
    statusParts("Thanks @harbor/receipts and @mara", null, new Map(), href)
      .map((p) => p.href)
      .filter(Boolean),
    ["/pulls/harbor/receipts", "/mara"],
  );
});
