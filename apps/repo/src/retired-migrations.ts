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
import decisions0001 from "../migrations/decisions-repo/0001-decisions.sql";
import decisions0002 from "../migrations/decisions-repo/0002-feed.sql";
import decisions0003 from "../migrations/decisions-repo/0003-dropped.sql";
import inboxDecisions0001 from "../migrations/decisions/0001-decisions.sql";
import inboxDecisions0002 from "../migrations/decisions/0002-held-only.sql";
import inboxDecisions0003 from "../migrations/decisions/0003-dropped.sql";

/**
 * The Repo Domain's retired aspects. answers (who was told of a decision's answer, and what they said
 * back): removed 2026-12-16. decisions (questions asked, handed on and decided): removed 2026-12-18.
 */
const REPO_RETIRED: readonly Migration[] = [
  { aspect: "answers", version: 1, name: "answers", sql: answers0001 },
  { aspect: "answers", version: 2, name: "dropped", sql: answers0002 },
  { aspect: "decisions", version: 1, name: "decisions", sql: decisions0001 },
  { aspect: "decisions", version: 2, name: "feed", sql: decisions0002 },
  { aspect: "decisions", version: 3, name: "dropped", sql: decisions0003 },
];

/** The Inbox Domain's decisions aspect (the decisions asked of its principal): removed 2026-12-18. */
const INBOX_RETIRED: readonly Migration[] = [
  {
    aspect: "decisions",
    version: 1,
    name: "decisions",
    sql: inboxDecisions0001,
  },
  {
    aspect: "decisions",
    version: 2,
    name: "held-only",
    sql: inboxDecisions0002,
  },
  {
    aspect: "decisions",
    version: 3,
    name: "dropped",
    sql: inboxDecisions0003,
  },
];

export { INBOX_RETIRED, REPO_RETIRED };
