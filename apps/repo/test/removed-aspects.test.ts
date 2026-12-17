// Every aspect a Repo has ever had is in MIGRATIONS or in REMOVED_ASPECTS (src/repo/removed-aspects.ts).
// An object that applied an aspect's migrations records them for good, so an aspect removed without
// its tombstone leaves every such repository's export naming a migration no githost knows, and no
// restore takes it (as answers/1 did, for most repositories, before the list existed).
//
// EVER is the ledger: an aspect added to MIGRATIONS is added here too, and never taken out.
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";
import { REMOVED_ASPECTS } from "../src/repo/removed-aspects.ts";

const EVER = [
  "actor",
  "answers",
  "audit",
  "ci",
  "decisions",
  "events",
  "export",
  "forks",
  "imports",
  "issues",
  "merge",
  "merge-queue",
  "mirror",
  "objects",
  "overlap",
  "packs",
  "project-items",
  "protection",
  "pulls",
  "pushhooks",
  "record",
  "refs",
  "releases",
  "replication",
  "repo",
  "repo-retention",
  "said",
  "search",
  "spend",
  "stored",
  "watches",
  "webhooks",
];

describe("a Repo's aspects", () => {
  const current = new Set(MIGRATIONS.map((x) => x.aspect));
  const removed = new Set(REMOVED_ASPECTS.map((r) => r.aspect));

  it("are each in the ledger of every aspect there has been", () => {
    expect([...current].filter((a) => !EVER.includes(a))).toEqual([]);
  });

  it("are each, of those there have been, current or removed with a tombstone", () => {
    expect(EVER.filter((a) => !current.has(a) && !removed.has(a))).toEqual([]);
  });

  it("removed are no longer current, and their tables were dropped by a current migration", () => {
    const known = new Set(
      MIGRATIONS.map((x) => x.aspect + "/" + String(x.version)),
    );
    for (const r of REMOVED_ASPECTS) {
      expect(current.has(r.aspect)).toBe(false);
      expect(known.has(r.droppedBy)).toBe(true);
    }
  });
});
