// One scheduled backup of this instance, as its backup Container runs it (docs/selfhost/backup.md,
// "Scheduled backups"; the engine's BackupDomain starts it): the whole instance backed up with
// backup.ts, each repository's export verified, then the lot uploaded to the backup bucket with its
// index.json entry written last (backup-upload.ts). It exits 0 only when every repository exported
// and the entry is written, so a backup that isn't whole never counts as one.
//
// Configuration is its environment, so what it holds is the Worker's to give and swap:
//   GITHOST_URL     where its export requests go: `http://githost.internal`, which its Durable Object
//                   intercepts (BackupEgress) and signs on the way out, so it holds no githost credential
//   BACKUP_HOST     the instance's name in the bucket (`githost.ai`)
//   BACKUP_SHA      the githost commit deployed, which a restore deploys first
//   BACKUP_DIR      the scratch folder (default /backup)
//   BACKUP_R2_*     the bucket's endpoint, name and a token for it alone (backup-upload.ts's
//                   targetFromEnv): it can write the backups and nothing of githost
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backupAll, client, verifyExport } from "./backup.ts";
import { targetFromEnv, upload } from "./backup-upload.ts";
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
if (!/^[0-9a-f]{12,40}$/.test(sha)) {
  log(
    `BACKUP_SHA is a githost commit of 12 to 40 hex (the version tag), not ${sha}`,
  );
  process.exit(2);
}
const target = targetFromEnv(env);
if (Array.isArray(target)) {
  log(`${target.join(", ")} not set`);
  process.exit(2);
}
const dir = join(env("BACKUP_DIR") ?? "/backup", "run");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const t0 = Date.now();
// No token: the egress adds the instance-export seal to each request (BackupEgress).
const b = await backupAll(client(url, ""), dir);
log(
  `exported ${b.done.length} repositories and ${b.accounts ?? 0} accounts, ${b.failed.length} failed, in ${Math.round((Date.now() - t0) / 1000)} s`,
);
for (const f of b.failed) log(`failed: ${JSON.stringify(f)}`);
// upload verifies every repository's files against its export's checksums first and sends nothing
// if any differ: a copy that isn't what githost served is worse than none. A backup in which some
// repositories failed to export is still sent, as what there is, but its index entry counts them,
// and a deploy's check and a download pass over an entry with failures.
try {
  const u = await upload(dir, host, sha, target, verifyExport);
  log(
    `uploaded ${host}/${u.entry.dir}: ${u.packsSent} packs sent, ${u.packsHeld} already there, ${u.others} other files, ${Math.round(u.bytes / 2 ** 20)} MiB, ${Math.round((Date.now() - t0) / 1000)} s in all`,
  );
} catch (e) {
  log(`not uploaded: ${(e as Error).message}`);
  process.exit(1);
}
// The scratch folder holds a whole copy of the instance: it goes with the run.
rmSync(dir, { recursive: true, force: true });
process.exit(b.failed.length === 0 ? 0 : 1);
