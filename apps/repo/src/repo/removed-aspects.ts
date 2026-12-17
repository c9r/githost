// The aspects a Repo no longer has, beside MIGRATIONS (repo-domain.ts). Migrations are append only,
// but an aspect can go whole: its code and its migrations' files are deleted, and a migration of an
// aspect that stays drops its tables. An object that applied the aspect's migrations still records
// them in `_migrations`, and nothing ever removes the record. So an export leaves those records out,
// and a restore takes an export that names them (one written before the export knew to leave them
// out), while refusing any other migration it doesn't know: that one comes from a newer githost.
//
// Removing an aspect adds it here, in the same change. test/removed-aspects.test.ts holds every
// aspect a Repo has ever had, and fails on one that is neither in MIGRATIONS nor here.

/** An aspect removed from the Repo, and the migration (`aspect/version`) that dropped its tables. */
interface RemovedAspect {
  readonly aspect: string;
  readonly droppedBy: string;
}

const REMOVED_ASPECTS: readonly RemovedAspect[] = [
  // Decision files' answers, gone with decision files: who was told of an answer, and what they said back.
  { aspect: "answers", droppedBy: "record/15" },
];

const removed = new Set(REMOVED_ASPECTS.map((r) => r.aspect));

/** Whether `key` ("aspect/version") is a migration of a removed aspect. */
const isRemoved = (key: string): boolean =>
  removed.has(key.slice(0, key.lastIndexOf("/")));

/** The migrations recorded in `keys`, sorted, without those of removed aspects: what an export names. */
const kept = (keys: Iterable<string>): string[] =>
  [...keys].filter((k) => !isRemoved(k)).sort();

export type { RemovedAspect };
export { REMOVED_ASPECTS, isRemoved, kept };
