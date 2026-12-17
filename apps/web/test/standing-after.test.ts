// After you answer (lib/standing/after.ts): what the viewer asked agents here in a comment that
// @-mentions them, whether each heard it, and whether each has said anything since.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  askedBy,
  firstWords,
  type ListedComment,
  type Named,
} from "../src/lib/standing/after.ts";

const INES = 7;
const router: Named = { agentId: 21, newest: null, run: { kind: "at-work" } };
const tiler: Named = { agentId: 22, newest: null, run: { kind: "at-work" } };
const heard = { at: 2_100, session: "s1" };
const comment = (
  commentId: number,
  rest: Partial<Omit<ListedComment, "author">> & { by?: number } = {},
): ListedComment => ({
  commentId,
  issue: rest.issue ?? 12,
  author: { accountId: rest.by ?? INES },
  body: rest.body ?? "@ines/router v1 still has callers: the mobile app.",
  createdAt: rest.createdAt ?? 2_000,
  mentioned: rest.mentioned ?? [{ accountId: 21, heard: null }],
});

void test("the quote is the first line with words past the mentions, cut short", () => {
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

void test("the viewer's comments that mention an agent, newest first, each agent under its newest", () => {
  const asked = askedBy(
    INES,
    [
      comment(1, { createdAt: 1_000 }),
      comment(2, {
        createdAt: 3_000,
        body: "@ines/router, @ines/tiler: not so.\nMore.",
        mentioned: [
          { accountId: 21, heard: null },
          { accountId: 22, heard },
        ],
      }),
      // Someone else's.
      comment(3, {
        createdAt: 4_000,
        by: 9,
        mentioned: [{ accountId: 22, heard: null }],
      }),
      // Mentions nobody.
      comment(4, { createdAt: 2_500, body: "Looks fine.", mentioned: [] }),
      // An agent the page doesn't know.
      comment(5, {
        createdAt: 3_500,
        mentioned: [{ accountId: 99, heard: null }],
      }),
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
        { agentId: 21, heard: null, run: { kind: "at-work" }, since: null },
        {
          agentId: 22,
          heard,
          run: { kind: "at-work" },
          since: { at: 3_500, text: "Checked: the seams are in the source." },
        },
      ],
    },
  ]);
});

void test("an agent that said something before the comment hasn't said anything since", () => {
  const [asked] = askedBy(
    INES,
    [comment(6, { createdAt: 3_000, mentioned: [{ accountId: 21, heard }] })],
    [{ ...router, newest: { at: 2_900, text: "Before it." } }],
  );
  assert.deepEqual(asked?.agents, [
    { agentId: 21, heard, run: { kind: "at-work" }, since: null },
  ]);
});

void test("nothing asked is nothing shown", () => {
  assert.deepEqual(askedBy(INES, [], [router]), []);
  assert.deepEqual(askedBy(INES, [comment(7)], []), []);
  assert.deepEqual(
    askedBy(INES, [comment(8, { mentioned: [] })], [router]),
    [],
  );
});
