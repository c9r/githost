// Which repositories an /agents page asks for the titles of the issues its agents named
// (lib/standing/titles-ask.ts): those named newest, of those the viewer reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { titlesToAsk } from "../src/lib/standing/titles-ask.ts";

const names = new Map([
  [1, "ada/maps"],
  [2, "ada/site"],
  [3, "ada/docs"],
]);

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
