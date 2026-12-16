// What an agent has open for the viewer, and what it may touch, in words (src/lib/account/open-items.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Principal } from "../src/lib/api.ts";
import { openByAgent, reachWords } from "../src/lib/account/open-items.ts";

const item = (agent: string, at: number, href = `/${agent}/${at}`) => ({
  agent,
  kind: "review" as const,
  title: href,
  href,
  at,
});

void test("whoever has waited longest first, each agent's oldest first, a pull request once, and no people", () => {
  const open = openByAgent([
    item("ines/b", 30),
    item("ines/a", 20),
    item("ines/b", 10, "/pull/1"),
    item("ines/b", 15, "/pull/1"),
    item("rhea", 1),
  ]);
  assert.deepEqual(
    [...open].map(([name, items]) => [name, items.map((i) => i.at)]),
    [
      ["ines/b", [10, 30]],
      ["ines/a", [20]],
    ],
  );
});

void test("reach is counted by what it allows, strongest first, and says when there's more", () => {
  const agent = (p: Partial<Principal>): Principal => ({
    name: "ines/a",
    kind: "agent",
    createdAt: null,
    ...p,
  });
  const repos = (admin: number, writer: number, reader: number) =>
    (["admin", "writer", "reader"] as const).flatMap((role, i) =>
      Array.from({ length: [admin, writer, reader][i] ?? 0 }, (_, n) => ({
        name: `x/${role}${n}`,
        role,
      })),
    );
  const cases: [Partial<Principal>, string | null][] = [
    [{}, null],
    [{ repos: [] }, "No repository you can see"],
    [{ repos: repos(0, 1, 0) }, "Writes to 1 repository"],
    [
      { repos: repos(3, 12, 1) },
      "Administers 3 repositories, writes to 12, reads 1",
    ],
    [
      { repos: repos(0, 10, 0), reposMore: true },
      "Writes to 10 repositories, and more",
    ],
    [
      { repos: repos(0, 2, 0), every: "reader" },
      "Reads every repository, writes to 2 more",
    ],
    [{ reposCount: 0 }, "In no repositories"],
    [{ reposCount: 1 }, "In 1 repository"],
    // In another owner's repositories, which the list can't name: counted, never called none.
    [{ repos: [], reposCount: 3 }, "In 3 repositories"],
    [{ repos: [], reposCount: 0 }, "In no repositories"],
    [
      { repos: repos(0, 2, 0), reposCount: 5 },
      "Writes to 2 repositories, and is in 3 more",
    ],
    [{ repos: repos(0, 2, 0), reposCount: 2 }, "Writes to 2 repositories"],
  ];
  for (const [p, words] of cases) assert.equal(reachWords(agent(p)), words);
});
