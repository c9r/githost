// What followed a guess (lib/standing/after.ts): the comment that named the agent on its issue since,
// and whether the agent has said anything after it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  afterGuess,
  firstWords,
  mentions,
  type GuessAt,
  type ListedComment,
} from "../src/lib/standing/after.ts";

const INES = 7;
const guess: GuessAt = {
  agent: "ines/router",
  ownerId: INES,
  issue: 12,
  at: 1_000,
};
const comment = (
  commentId: number,
  rest: Partial<Omit<ListedComment, "author">> & { by?: number } = {},
): ListedComment => ({
  commentId,
  issue: rest.issue ?? 12,
  author: { accountId: rest.by ?? INES },
  body: rest.body ?? "@ines/router v1 still has callers: the mobile app.",
  createdAt: rest.createdAt ?? 2_000,
});

test("a mention is the agent's full login, or its bare name from its owner", () => {
  assert.equal(mentions("@ines/router look", "ines/router", false), true);
  assert.equal(mentions("cc @INES/Router.", "ines/router", false), true);
  assert.equal(mentions("@router look", "ines/router", false), false);
  assert.equal(mentions("@router look", "ines/router", true), true);
  // Not another agent whose name starts the same, nor an address.
  assert.equal(mentions("@ines/router-2 look", "ines/router", true), false);
  assert.equal(mentions("@routers look", "ines/router", true), false);
  assert.equal(mentions("mail ines@router.io", "ines/router", true), false);
  assert.equal(mentions("see geo/@router", "ines/router", true), false);
});

test("the quote is the first line with words, cut short", () => {
  assert.equal(firstWords("\n\n  Not so.  \nMore."), "Not so.");
  assert.equal(
    firstWords("@ines/router, @ines/tiler: v1 has callers"),
    "v1 has callers",
  );
  assert.equal(firstWords("Ask @ines/router."), "Ask @ines/router.");
  const long = firstWords("x".repeat(400));
  assert.equal(long.length, 160);
  assert.equal(long.endsWith("…"), true);
});

test("the newest comment naming the agent on the guess's issue since it said it", () => {
  const after = afterGuess(
    guess,
    [
      comment(1, { createdAt: 500 }), // before the guess
      comment(2, { issue: 13 }), // another issue
      comment(3, { body: "Looks fine to me." }), // names nobody
      comment(4, {
        createdAt: 3_000,
        body: "@ines/router\n\nNot so: mobile calls v1.",
      }),
      comment(5, { createdAt: 2_500 }),
    ],
    null,
  );
  assert.deepEqual(after, {
    asked: {
      commentId: 4,
      issue: 12,
      authorId: INES,
      at: 3_000,
      words: "Not so: mobile calls v1.",
    },
    since: null,
  });
});

test("whether the agent has said anything since the comment", () => {
  const asked = [comment(4, { createdAt: 3_000 })];
  assert.equal(
    afterGuess(guess, asked, { at: 2_900, text: "Before it." })?.since,
    null,
  );
  assert.deepEqual(
    afterGuess(guess, asked, { at: 3_100, text: "On #14 now." })?.since,
    { at: 3_100, text: "On #14 now." },
  );
});

test("nothing found is nothing shown", () => {
  assert.equal(afterGuess(guess, [], null), null);
  assert.equal(afterGuess({ ...guess, issue: null }, [comment(4)], null), null);
  // Someone else naming the agent bare isn't taken for a mention.
  assert.equal(
    afterGuess(guess, [comment(4, { by: 9, body: "@router no" })], null),
    null,
  );
});
