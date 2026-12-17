import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resumePlan, standingOf, type PastDeployment } from "./resume.ts";

const commit = "2ea46d9557e8";
const at = (hhmm: string) => `2026-12-17T${hhmm}:00Z`;
const dep = (
  hhmm: string,
  version: string | undefined,
  tag: string | undefined,
): PastDeployment => ({ createdOn: at(hhmm), version, tag });

void test("a Worker this commit is wholly live on was uploaded, and goes back to the newest version on another commit", () => {
  const s = standingOf(
    "gh-web",
    [
      dep("07:20", "v-old", "e1b4df38fbdd"),
      dep("07:47", "v-new", commit),
      dep("07:46", "v-new0", commit),
      dep("06:19", "v-older", "0a7f85ac4e58"),
    ],
    commit,
  );
  assert.deepEqual(s, {
    worker: "gh-web",
    uploaded: true,
    at: Date.parse(at("07:47")),
    previous: "v-old",
  });
});

void test("a Worker still on the earlier commit, or split across two versions, wasn't uploaded", () => {
  assert.equal(
    standingOf("gh-mcp", [dep("07:20", "v-old", "e1b4df38fbdd")], commit)
      .uploaded,
    false,
  );
  assert.equal(
    standingOf("gh-mcp", [dep("07:47", undefined, undefined)], commit).uploaded,
    false,
  );
  assert.equal(standingOf("gh-mcp", [], commit).previous, undefined);
});

void test("the guard watches the rest of the changeover after the last upload, and rolls back in upload order", () => {
  const six = 6 * 60_000;
  const standings = [
    standingOf(
      "gh-hooks",
      [dep("07:44", "h1", commit), dep("07:00", "h0", "x")],
      commit,
    ),
    standingOf(
      "gh-engine",
      [dep("07:46", "e1", commit), dep("07:00", "e0", "x")],
      commit,
    ),
    standingOf("gh-mcp", [dep("07:00", "m0", "x")], commit),
  ];
  const plan = resumePlan(standings, Date.parse(at("07:50")), six);
  assert.deepEqual(plan.missing, ["gh-mcp"]);
  assert.deepEqual(plan.uploaded, [
    { worker: "gh-hooks", version: "h0" },
    { worker: "gh-engine", version: "e0" },
  ]);
  assert.equal(plan.guardForMs, 2 * 60_000);
  assert.equal(
    resumePlan(standings, Date.parse(at("08:30")), six).guardForMs,
    0,
  );
  assert.equal(
    resumePlan([standings[2]!], Date.parse(at("07:50")), six).guardForMs,
    0,
  );
});
