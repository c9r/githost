// A repository's Agents page (lib/repo/at-work-words.ts): what's on it, and what an open one changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  A_DAY,
  changed,
  DONE_SHOWN,
  doneOf,
  ownersOf,
  stillHere,
} from "../src/lib/repo/at-work-words.ts";
import { agentsNamed, statusParts } from "../src/lib/status-refs.ts";

const NOW = 1_000 * A_DAY;
const AGENT = 2 ** 41;

void test("words stay with their agent's name, and go when it's retired, revoked or unknown", () => {
  const agent = (login: string, retiredAt?: number, revoked = false) => ({
    login,
    retiredAt,
    revoked,
  });
  const agents = new Map([
    [1, agent("harbor/ada")],
    [2, agent("harbor/gone", NOW)],
    [3, agent("harbor/stopped", undefined, true)],
    [5, agent("mara/bo")],
  ]);
  const said = [5, 2, 3, 4, 1].map((agentId) => ({ agentId }));
  assert.deepEqual(
    stillHere(said, agents).map((x) => [x.said.agentId, x.login]),
    [
      [5, "mara/bo"],
      [1, "harbor/ada"],
    ],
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

void test("an agent the words mention is a link only where there's one to open", () => {
  const text =
    "Thanks @harbor/Receipts, @mara and @harbor/nobody, and @harbor/receipts";
  assert.deepEqual(agentsNamed(text), ["harbor/Receipts", "harbor/nobody"]);
  const href = (login: string) =>
    login.toLowerCase() === "harbor/receipts" ? `/agents/${login}` : undefined;
  const parts = statusParts(text, null, new Map(), href);
  assert.deepEqual(
    parts.flatMap((p) => p.href ?? []),
    ["/agents/harbor/Receipts", "/mara", "/agents/harbor/receipts"],
  );
  assert.equal(parts.map((p) => p.text).join(""), text);
});
