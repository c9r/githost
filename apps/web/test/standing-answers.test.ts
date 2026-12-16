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

import { titlesToAsk } from "../src/lib/standing/titles-ask.ts";
import { backTo, shownFirst, toldIn } from "../src/lib/standing/told.ts";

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

const ref = (n: number, status = 7) => ({ agent: "ada/wren", status, n });

void test("the address says which guess was just answered, and nothing else is taken for one", () => {
  const page = new URL("https://githost.test/agents?org=acme&told=old/one:1.1");
  const back = backTo(page, ref(2));
  assert.equal(back, "/agents?org=acme&told=ada%2Fwren%3A7.2#told");
  assert.deepEqual(toldIn(new URL(back, page)), ref(2));
  for (const told of ["", "wren:7.2", "ada/wren:7", "ada/wren:0.1", "//x:7.1"])
    assert.equal(
      toldIn(new URL(`/agents?told=${encodeURIComponent(told)}`, page)),
      null,
      told,
    );
});

void test("a row shows the first open guess; just after one is answered, that one and the next", () => {
  const guess = (n: number, answered: boolean) => ({
    ref: ref(n),
    answered: answered ? {} : null,
  });
  const shown = (done: number[], told: number | null) =>
    shownFirst(
      [1, 2, 3].map((n) => guess(n, done.includes(n))),
      told === null ? null : ref(told),
    ).map((g) => g.ref.n);
  assert.deepEqual(shown([], null), [1]);
  assert.deepEqual(shown([1], null), [2]);
  assert.deepEqual(shown([1, 2, 3], null), [1]);
  assert.deepEqual(shown([], 1), [1, 2], "before its mark arrives");
  assert.deepEqual(shown([1], 1), [1, 2]);
  assert.deepEqual(shown([1, 2, 3], 3), [3]);
  assert.deepEqual(shownFirst([], ref(1)), []);
});

void test("titles are asked of the repositories named newest, of those the viewer reads, each issue once", () => {
  const asks = titlesToAsk(
    [
      { repoId: 8, number: 1 },
      { repoId: 2, number: 12 },
      { repoId: 1, path: "issues/a.md" },
      { repoId: 2, number: 12 },
      { repoId: 3, number: 4 },
      { repoId: 2, path: "issues/b.md" },
    ],
    (id) => names.has(id),
    2,
  );
  assert.deepEqual(
    [...asks],
    [
      [
        2,
        [
          { repoId: 2, number: 12 },
          { repoId: 2, path: "issues/b.md" },
        ],
      ],
      [1, [{ repoId: 1, path: "issues/a.md" }]],
    ],
  );
});
