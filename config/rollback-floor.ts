// The rollback floor: the oldest code githost.ai may run again. Once a release has applied a migration
// that drops or renames a table or column, rebuilds one, or deletes rows, code from before it reads
// tables that aren't there any more (docs/selfhost/deploy.md, "The way back stops at the newest
// destructive migration"). `pnpm selfhost` refuses to deploy a commit that doesn't contain this one, by
// git ancestry, whether it's main's tip or `--ref <branch|sha>`.
//
// This is the floor no deploy can see for itself. Every deploy also works out a floor from what's live
// (scripts/selfhost/ref.ts `destructiveMigrations`): each live Worker's commit, and every destructive
// migration in its tree, which the commit being deployed must hold too. That covers a migration that
// is live now. What it can't see is one that was applied and then rolled back: its tables changed, and
// the Workers went back to a commit without it. So whoever deploys a destructive migration to
// githost.ai moves this floor to the commit that carried it, once it has held, in a commit of its own
// on main. A self-hosted instance's floor is its own: one that deploys only main never goes below it.
//
// It's Node-loaded data (scripts/selfhost-system.ts reads it), so it stays plain: no imports.

/** githost.ai's floor: a commit every deployed commit must contain, and why it's there. */
export const ROLLBACK_FLOOR = {
  /** The newest commit carrying a destructive migration that githost.ai has applied. */
  commit: "ab9c958a3360ec0e5b889be74340b1d24376163e",
  /** The migrations that made it the floor. */
  migrations: ["apps/repo/migrations/reach/0021-askers-in-memory.sql"],
  /** Who moved it here, and when. */
  moved:
    "live-ops, 2026-12-17: githost.ai took it with 17c83c01a0 (about 16:00 PT); reach 0021 drops role_askers, which code before it reads",
  /**
   * Migrations the live-floor check matches but that earlier code still reads as before (a rebuild
   * with the same columns, say), by path, each with who judged it and why. A deploy going below one
   * isn't refused for it. For a refusal that's wrong; never to hurry past one that's right.
   */
  readable: [
    {
      path: "packages/directory/migrations/directory/0013-agent-ids-int.sql",
      why: "parity-land, 2026-12-17: rebuilds agents and agent_reach with the same columns and a CHECK that takes ids from 2^30; earlier code reads them as before, and the ids it makes (2^40 and up) still pass.",
    },
  ] as readonly { path: string; why: string }[],
};
