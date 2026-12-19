// test/mock/repo.ts as a Worker beside web, for ui.test and the review serve (review-serve.ts):
// its types stripped and named like repo, so web's RepoService and Repo objects reach it. With it,
// the directory web reads names the repository: seedDirectory migrates web's local D1 as a deploy
// does and adds acceptance/atlas, the stand-in's one repository, grace, who writes to ada's Inbox,
// and the acceptance org's people (ada, its owner; grace; hopper, invited; the agent
// acceptance/scout).
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { applyD1Migrations } from "../../../../scripts/d1-migrations.ts";
import type { startWorkers } from "../../../../scripts/workers.ts";

type WorkerOptions = Exclude<
  Parameters<typeof startWorkers>[0]["workers"][number],
  { dir: string }
>;

const DO = { type: "durable-object", storage: "sqlite" } as const;

/** The stand-in repo Worker. */
export function mockRepo(): WorkerOptions {
  return {
    config: {
      name: "githost-repo",
      compatibilityDate: "2026-12-01",
      env: {},
      exports: {
        RepoDomain: DO,
        TenantDomain: DO,
        InboxDomain: DO,
        RunnerQueueDomain: DO,
        ProjectDomain: DO,
        KeysDomain: DO,
      },
      manifest: {
        mainModule: "repo.ts",
        modules: {
          "repo.ts": {
            type: "esm",
            contents: stripTypeScriptTypes(
              readFileSync(join(import.meta.dirname, "repo.ts"), "utf8"),
            ),
          },
        },
      },
    },
  };
}

const MIGRATIONS = join(
  import.meta.dirname,
  "../../../../packages/directory/migrations/directory",
);

/** Migrate web's directory D1 and name acceptance/atlas in it (the org 1, the repository 7). */
export async function seedDirectory(mf: Miniflare): Promise<void> {
  const db = await mf.getD1Database("directory", "githost-web");
  await applyD1Migrations(db, MIGRATIONS);
  await db.batch([
    db.prepare(
      "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (1, 'acceptance', 'acceptance', 'Organization', 1767571200000), (101, 'ada', 'ada', 'User', 1767571200000), (102, 'grace', 'grace', 'User', 1767571200000), (103, 'hopper', 'hopper', 'User', 1767571200000)",
    ),
    // orchard's only owner, ines, is revoked, so nobody runs it; acceptance is built in, so it isn't asked after.
    db.prepare(
      "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at, revoked) VALUES (120, 'ines', 'ines', 'User', 1767571200000, 1), (121, 'orchard', 'orchard', 'Organization', 1767571200000, 0)",
    ),
    // quarry, which grace owns alone: revoking her would leave it with nobody to run it.
    db.prepare(
      "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at, revoked) VALUES (122, 'quarry', 'quarry', 'Organization', 1767571200000, 0)",
    ),
    db.prepare(
      "INSERT OR IGNORE INTO org_owners (account_id, org_id) VALUES (120, 121), (102, 122)",
    ),
    db.prepare("UPDATE org_owners_told SET at = 1 WHERE org_id IN (121, 122)"),
    // ada and hopper are site administrators: every Users list says so (directory site_admin).
    db.prepare("UPDATE accounts SET site_admin = 1 WHERE id IN (101, 103)"),
    // The acceptance org's agent, acceptance/scout (test/mock/repo.ts SCOUT), two it made, and
    // triage, whose grant holds it to Read below its direct Write (TRIAGE).
    db.prepare(
      "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc) VALUES (1099511627778, 1, 'scout', 'scout'), (1099511627790, 1, 'lookout', 'lookout'), (1099511627791, 1, 'courier', 'courier'), (1099511627792, 1, 'triage', 'triage')",
    ),
    // hopper's private diary (9), which ada can't see: its Repo object refuses her; ada's notes (10).
    db.prepare(
      "INSERT OR IGNORE INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (7, 1, 'atlas', 'atlas', 1, 'ready', 1), (8, 1, 'empty-repo', 'empty-repo', 1, 'ready', 1), (9, 103, 'diary', 'diary', 1, 'ready', 1), (10, 101, 'notes', 'notes', 1, 'ready', 1), (13, 1, 'legacy', 'legacy', 1, 'ready', 1), (14, 102, 'notes', 'notes', 1, 'ready', 1)",
    ),
    // Old names that still redirect: atlas was acceptance/old-atlas, and hopper's private diary was
    // hopper/secret-diary (which must not say so to anyone diary refuses).
    db.prepare(
      "INSERT OR IGNORE INTO repo_redirects (owner_id, name_lc, repo_id, at) VALUES (1, 'old-atlas', 7, 1), (103, 'secret-diary', 9, 1)",
    ),
    // Deleted, in their restore window: ada's old-notes (11), two days ago, and the acceptance
    // org's retired (12), a day ago, whose delete is still settling.
    db
      .prepare(
        "INSERT OR IGNORE INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (11, 101, 'old-notes', 'old-notes', 1, 'deleted', ?), (12, 1, 'retired', 'retired', 1, 'deleted', ?)",
      )
      .bind(Date.now() - 2 * 86_400_000, Date.now() - 86_400_000),
    // ada's agent builder-1, who opens pull requests in the repo stand-in's collab answers.
    db.prepare(
      // old-bot is revoked, as auth's mock lists it: the directory's copy says so too. ledger-bot,
      // which builder-1 made, for the part of the tree below it.
      "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc, revoked, created_at) VALUES (1099511627777, 101, 'builder-1', 'builder-1', 0, 1793664000000), (1099511627779, 101, 'old-bot', 'old-bot', 1, NULL), (1099511627785, 101, 'x-sync', 'x-sync', 0, 1793664000000), (1099511627781, 101, 'ledger-bot', 'ledger-bot', 0, 1793664000000)",
    ),
    // Retired: old-scribe, which builder-1 made (auth's mock tree says who retired it).
    db
      .prepare(
        "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc, revoked, created_at, retired_at) VALUES (1099511627816, 101, 'old-scribe', 'old-scribe', 0, 1793664000000, ?)",
      )
      .bind(Date.now() - 30 * 3_600_000),
    // builder-1 reaches 2 repositories as its home counted them (repo's agent_reach); old-bot
    // isn't counted yet.
    db.prepare(
      "INSERT OR IGNORE INTO agent_reach (id, owner_id, repos) VALUES (1099511627777, 101, 2)",
    ),
  ]);
}
