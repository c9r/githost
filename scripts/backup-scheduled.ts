// One scheduled backup of this instance, as its backup Container runs it (docs/selfhost/backup.md,
// "Scheduled backups"; the engine's BackupDomain starts it): the whole instance backed up with
// backup.ts, each repository's export verified, then the lot uploaded to the backup bucket with its
// index.json entry written last (backup-upload.ts). It exits 0 only when the entry is written, so
// a backup that isn't whole never counts as one.
//
// Configuration is its environment, so what it holds is the Worker's to give and swap:
//   GITHOST_URL     where its export requests go: `http://githost.internal`, which its Durable Object
//                   intercepts (BackupEgress) and signs on the way out, so it holds no githost credential
//   BACKUP_HOST     the instance's name in the bucket (`githost.ai`)
//   BACKUP_SHA      the githost commit deployed, which a restore deploys first
//   BACKUP_DIR      the scratch folder (default /backup)
//   and the bucket's credentials, as backup-upload.ts reads them.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backupAll, client, verifyExport } from "./backup.ts";
import { uploadBackup } from "./backup-upload.ts";
import { env } from "./env.ts";

const log = (s: string) => process.stderr.write(`[scheduled-backup] ${s}\n`);

/** The variable, or this run ends saying which is missing. */
function need(name: string): string {
  const v = env(name);
  if (v === undefined) {
    log(`${name} is not set`);
    process.exit(2);
  }
  return v;
}

const url = need("GITHOST_URL");
const host = need("BACKUP_HOST");
const sha = need("BACKUP_SHA");
if (!/^[0-9a-f]{40}$/.test(sha)) {
  log(`BACKUP_SHA is a full commit id, not ${sha}`);
  process.exit(2);
}
const dir = join(env("BACKUP_DIR") ?? "/backup", "run");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const t0 = Date.now();
// No token: the egress adds the instance-export seal to each request (BackupEgress).
const b = await backupAll(client(url, ""), dir);
const problems = b.failed.map((f) => `backup: ${JSON.stringify(f)}`);
for (const name of b.done)
  for (const p of await verifyExport(join(dir, ...name.split("/"))))
    problems.push(`${name}: ${p}`);
log(
  `${b.done.length} repositories, ${b.accounts ?? 0} accounts, ${problems.length} problems, ${Math.round((Date.now() - t0) / 1000)} s`,
);
// A backup with problems is still uploaded, so it can be looked at, but its index entry says it
// isn't verified, and the deploy's check passes only a verified one with nothing failed.
await uploadBackup({
  dir,
  host,
  sha,
  verified: problems.length === 0,
  repositories: b.done.length,
  failed: problems.length,
});
for (const p of problems) log(p);
log(`uploaded in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(problems.length === 0 ? 0 : 1);
