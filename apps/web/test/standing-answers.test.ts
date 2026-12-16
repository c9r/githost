// What's shown beside a guess someone answered (lib/standing/answers.ts): which repositories are asked
// for the words, and that nothing about an answer reaches a reader who can't read where it's kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answerOf,
  toAsk,
  type Known,
  type Marked,
} from "../src/lib/standing/answers.ts";

const names = new Map([
  [1, "ada/maps"],
  [2, "ada/site"],
  [3, "ada/docs"],
]);
const repo = (id: number) => names.get(id);
const known: Known = {
  repo,
  who: (id: number) => ({ login: id === 9 ? "ada" : String(id), type: "User" }),
  viewerId: 9,
};
const mark = (
  at: number,
  repoId: number | null,
  rest: Partial<Marked["mark"]> = {},
): Marked => ({
  agent: "ada/Wren",
  mark: {
    n: 1,
    belief: { status: at, n: 2 },
    at,
    repoId,
    path: "decisions/keep.md",
    byId: 9,
    ...rest,
  },
});

void test("the repositories answered newest are asked, and only those the viewer reads", () => {
  const asks = toAsk(
    [
      mark(10, 1),
      mark(40, 2),
      mark(50, 8),
      mark(60, null),
      mark(20, 3),
      mark(30, 2),
    ],
    repo,
    2,
  );
  assert.deepEqual(
    [...asks],
    [
      [2, ["ada/wren#40.2", "ada/wren#30.2"]],
      [3, ["ada/wren#20.2"]],
    ],
  );
});

void test("one repository is asked about at most 50 guesses, each once", () => {
  const many = Array.from({ length: 70 }, (_, i) => mark(i + 1, 1));
  assert.equal(toAsk([...many, ...many], repo, 1).get(1)?.length, 50);
});

void test("an answer the viewer may read links to it, and says whose it is", () => {
  assert.deepEqual(answerOf(mark(10, 1), known, "30 days."), {
    at: 10,
    by: { login: "ada", type: "User" },
    byViewer: true,
    href: "/ada/maps/decisions/assumption?agent=ada%2FWren&status=10&belief=2",
    words: "30 days.",
  });
  const stranger = answerOf(mark(10, 1, { byId: 4 }), known, null);
  assert.equal(
    stranger.by,
    null,
    "an account the page can't name isn't a number",
  );
});

void test("where the viewer can't read the answer, only that there is one", () => {
  for (const at of [mark(10, 8), mark(10, null)])
    assert.deepEqual(answerOf(at, known, null), {
      at: 10,
      by: null,
      byViewer: false,
      href: null,
      words: null,
    });
});
