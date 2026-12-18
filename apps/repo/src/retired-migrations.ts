// Migrations of aspects that are gone. A shipped migration is never edited or removed
// (@githost/lib/migrate): an object that applied it records it for good, and so does every export of
// that object. So an aspect whose code is deleted keeps its list here, ending in an entry that drops
// what the rest made, and each Domain spreads its list where the aspect's used to be. Nothing reads
// these tables. A restore of an export from before the drop builds them, takes their rows, and then
// drops them with the rest of the list (export/restore-sql.ts). test/retired-aspects.test.ts fails on
// an aspect that leaves a Repo's MIGRATIONS instead of coming here.
import type { Migration } from "@githost/lib/migrate";
import answers0001 from "../migrations/answers/0001-answers.sql";
import answers0002 from "../migrations/answers/0002-dropped.sql";

/** The Repo Domain's retired aspects. answers (who was told of a decision's answer, and what they said back): removed 2026-12-16. */
const REPO_RETIRED: readonly Migration[] = [
  { aspect: "answers", version: 1, name: "answers", sql: answers0001 },
  { aspect: "answers", version: 2, name: "dropped", sql: answers0002 },
];

export { REPO_RETIRED };
