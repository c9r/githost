// The rollback floor: the oldest code githost.ai may run again. Once a release has applied a migration
// that drops or renames a table or column, rebuilds one, or deletes rows, code from before it reads
// tables that aren't there any more (docs/selfhost/deploy.md, "The way back stops at the newest
// destructive migration"). `pnpm selfhost` refuses to deploy a commit that doesn't contain this one, by
// git ancestry, whether it's main's tip or `--ref <branch|sha>`.
//
// This is the floor no deploy can see for itself. Every deploy also works out a floor from what's live
// (scripts/selfhost/ref.ts `oneWayMigrations`): each live Worker's commit, and every migration in its
// tree that does more than add, which the commit being deployed must hold too. That covers a migration that
// is live now. What it can't see is one that was applied and then rolled back: its tables changed, and
// the Workers went back to a commit without it. So whoever deploys a destructive migration to
// githost.ai moves this floor to the commit that carried it, once it has held, in a commit of its own
// on main. A self-hosted instance's floor is its own: one that deploys only main never goes below it.
//
// It's Node-loaded data (scripts/selfhost-system.ts reads it), so it stays plain: no imports.

/** githost.ai's floor: a commit every deployed commit must contain, and why it's there. */
export const ROLLBACK_FLOOR = {
  /** The newest commit carrying a migration that githost.ai has applied and older code can't live with. */
  commit: "9fc2c64a57c2e87151b775136aa97d92a5b31cb2",
  /** The migrations that made it the floor. */
  migrations: [
    "packages/lib/migrations/actor/0003-coalesced.sql",
    "packages/directory/migrations/directory/0015-agent-ids-int.sql",
  ],
  /** Who moved it here, and when. */
  moved:
    "floor-queue, 2026-12-18: live on githost.ai since about 11:00 PM PT on 2026-12-18 (85d5f77732); it rebuilds every object's actor queue (one row per message, no claimedAt), and code before it reads claimedAt on every signed-in request: tried on test data, going back answered every write 503 and signed nobody in",
  /**
   * What code from after the floor shows wrongly on data newer code has changed, with nothing lost: no
   * reason to refuse a deploy, but worth knowing before going back.
   */
  shownWrongly: [
    {
      path: "apps/repo/migrations/projects/0007-no-issue-text.sql",
      why: "a Project no longer keeps a copy of an issue's text, so code from before 130724550f shows those items' text as empty; the text is still in the issue",
    },
  ],
  /**
   * Migrations that do more than add but that earlier code still reads as before (a rebuild with the
   * same columns, say), by path, each with who judged it and why. A code migration (a `run` entry) is
   * named `<file>#<aspect>/<version>-<name>`, as scripts/selfhost/ref.ts codeMigrationsIn says it. A deploy going below one isn't refused
   * for it, and a rollback goes past it. For a refusal that's wrong; never to hurry past one that's right.
   */
  readable: [
    {
      path: "apps/auth/migrations/agents/0016-ask-goals.sql",
      why: "live-ops and outside-watch, 2026-12-19: it only sets AgentsRetell's row back to the start (after = 0), so the owner retells its agents once more; AgentsRetell is from agents/0013, below the floor, and earlier code resumes the retell from that row the same way, where asking again is harmless",
    },
    {
      path: "apps/auth/migrations/agents-machine/0001-ask-machine.sql",
      why: "live-ops, 2026-12-19: the same reset as agents/0016: AgentsRetell's row back to the start, so the owner retells its agents once more, which earlier code resumes and repeats harmlessly",
    },
    {
      path: "apps/auth/migrations/runner/0004-revoked-by.sql",
      why: "live-ops, 2026-12-19: it adds Runner.revokedBy and an index, and fills only that new column for runners already revoked; earlier code never reads revokedBy and reads every other column as before",
    },
    {
      path: "apps/repo/migrations/protection/0003-numbers.sql",
      why: "live-ops, 2026-12-19: it adds protection.number, a unique index on it and the protection_numbers table, and fills only the new column; earlier code reads and writes the rules' other columns as before, and its inserts leave number null, which the unique index allows",
    },
    {
      path: "apps/repo/migrations/project-items/0005-linked-pulls.sql",
      why: "live-ops, 2026-12-19: it queues project-items/facts messages and sets pending on the items they're for, as project-items 0001 defines; earlier code takes those messages and clears pending the same way",
    },
  ] as readonly { path: string; why: string }[],
};
