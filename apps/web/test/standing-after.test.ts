// After you answer (lib/standing/after.ts): what the viewer asked agents here in a comment that
// @-mentions them, and whether each has said anything since.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  askedBy,
  firstWords,
  mentions,
  type ListedComment,
  type Named,
} from "../src/lib/standing/after.ts";

const INES = 7;
const router: Named = {
  agentId: 21,
  login: "ines/router",
  ownerId: INES,
  newest: null,
  run: { kind: "at-work" },
};
const tiler: Named = {
  agentId: 22,
  login: "ines/tiler",
  ownerId: INES,
  newest: null,
  run: { kind: "at-work" },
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

test("the viewer's comments that name an agent, newest first, each agent under its newest", () => {
  const asked = askedBy(
    INES,
    [
      comment(1, { createdAt: 1_000, body: "@ines/router first try" }),
      comment(2, {
        createdAt: 3_000,
        body: "@ines/router, @tiler: not so.\nMore.",
      }),
      comment(3, {
        createdAt: 4_000,
        by: 9,
        body: "@ines/tiler from someone else",
      }),
      comment(4, { createdAt: 2_500, body: "Looks fine." }),
    ],
    [
      router,
      {
        ...tiler,
        newest: { at: 3_500, text: "Checked: the seams are in the source." },
      },
    ],
  );
  assert.deepEqual(asked, [
    {
      commentId: 2,
      issue: 12,
      at: 3_000,
      words: "not so.",
      agents: [
        { agentId: 21, since: null, run: { kind: "at-work" } },
        {
          agentId: 22,
          since: { at: 3_500, text: "Checked: the seams are in the source." },
          run: { kind: "at-work" },
        },
      ],
    },
  ]);
});

test("an agent that said something before the comment hasn't said anything since", () => {
  const [asked] = askedBy(
    INES,
    [comment(5, { createdAt: 3_000 })],
    [{ ...router, newest: { at: 2_900, text: "Before it." } }],
  );
  assert.deepEqual(asked?.agents, [
    { agentId: 21, since: null, run: { kind: "at-work" } },
  ]);
});

test("nothing asked is nothing shown", () => {
  assert.deepEqual(askedBy(INES, [], [router]), []);
  assert.deepEqual(askedBy(INES, [comment(6)], []), []);
  // Another owner's agent is named in full, never bare.
  assert.deepEqual(
    askedBy(9, [comment(7, { by: 9, body: "@router no" })], [router]),
    [],
  );
});
