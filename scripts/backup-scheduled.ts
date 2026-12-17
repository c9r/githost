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
//   BACKUP_BUCKET_URL  where the bucket is: `http://githost.internal/bucket`, BackupEgress again, which
//                   holds the engine's binding to it, so it holds no bucket credential either
//                   (backup-upload.ts's bindingTarget). Without it, BACKUP_R2_* name an S3 bucket
//                   and a token for it alone (targetFromEnv), as `pnpm backup upload` takes them
//   BACKUP_MIN_FREE_BYTES  free disk below which the run stops (default 1 GiB)
//
// What it says: its log has counts, sizes and seconds, never a repository's name or an error that
// carries one, since a Container's output goes to Cloudflare's logs whatever its logging is set to.
// The names and the errors go in its report, POSTed to githost.internal/report however the run ends
// (sendReport), which BackupDomain keeps with the run for a site administrator to read (api's
// GET /api/admin/backup).
//
// The known limit: the whole instance is exported to the Container's disk before any of it is
// uploaded, so the disk (20 GB on standard-4, image included, the largest Cloudflare
// offers) bounds the instance this can back up. githost.ai is about 3 GB today. Rather than fail at
// the end, after hours of export, the run watches its disk and stops as soon as free space falls
// below BACKUP_MIN_FREE_BYTES, saying how much it had exported: that number is the instance's size
// at which it bites. The plan past it: upload each repository as soon as it's exported and verified,
// then delete it here, with index.json still written last, so the disk bounds the largest
// repository instead (projects/selfhost/notebooks/restore-plan.md).
import { mkdirSync, rmSync, statfsSync } from "node:fs";
import type {
  BackupFailure,
  BackupReadBack,
  BackupReportBody,
} from "../packages/lib/src/backup-run.ts";
import { join } from "node:path";
import {
  backupAll,
  client,
  dropExportsOnSignal,
  dropOpenExports,
  logPublished,
  redact,
  verifyExport,
  type Failure,
} from "./backup.ts";
import { readBack, targetFromEnv, upload } from "./backup-upload.ts";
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

/** What failed, as the report names it: a repository, the accounts, a team, an account. */
const failureOf = (f: Failure): BackupFailure => ({
  what:
    f.repo ??
    (f.accounts === true ? "accounts" : (f.team ?? f.account ?? "backup")),
  error: f.error,
});

/**
 * The report, to BackupDomain through the egress: once, however the run ends. A report that doesn't
 * arrive is said (without names) and the run goes on to its exit: the bucket's copy is what counts.
 */
async function sendReport(r: Omit<BackupReportBody, "sha">): Promise<void> {
  try {
    const res = await fetch(`${url}/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sha, ...r } satisfies BackupReportBody),
      signal: AbortSignal.timeout(30_000),
    });
    await res.arrayBuffer();
    if (!res.ok) log(`the report wasn't kept: ${String(res.status)}`);
  } catch (e) {
    log(`the report wasn't sent: ${(e as Error).name}`);
  }
}

/** Free and total bytes on the disk `dir` is on. */
function disk(at: string): { free: number; total: number } {
  const s = statfsSync(at);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}
const gib = (n: number) => (n / 2 ** 30).toFixed(1) + " GiB";
const minFree = Number(env("BACKUP_MIN_FREE_BYTES") ?? 2 ** 30);
const start = disk(dir);
log(`disk: ${gib(start.free)} free of ${gib(start.total)}`);
// Checked every few seconds while it exports: the export writes nothing so large between checks
// that it could pass the margin unseen.
const watch = setInterval(() => {
  const now = disk(dir);
  if (now.free >= minFree) return;
  log(
    `stopped: the disk is nearly full (${gib(now.free)} free) after exporting ${gib(start.free - now.free)}. The instance has outgrown this Container's disk: nothing is uploaded, and the last good backup stands`,
  );
  rmSync(dir, { recursive: true, force: true });
  // An exit skips exportRepo's `finally`: the export it holds open is dropped here instead.
  void dropOpenExports()
    .then(() =>
      sendReport({
        accounts: null,
        done: [],
        failed: [],
        uploaded: null,
        readback: null,
        stopped: `the disk is nearly full after exporting ${gib(start.free - now.free)}`,
      }),
    )
    .finally(() => process.exit(3));
}, 5_000);
watch.unref();

// A stopped Container (a deploy, the run's time limit) gets SIGTERM before it's killed: the export
// open then is dropped, so its snapshot doesn't hold the repository's writes (backup.ts).
dropExportsOnSignal();
logPublished();
const t0 = Date.now();
// No token: the egress adds the instance-export seal to each request (BackupEgress).
const b = await backupAll(client(url, ""), dir);
log(
  `exported ${b.done.length} repositories and ${b.accounts ?? 0} accounts, ${b.failed.length} failed, in ${Math.round((Date.now() - t0) / 1000)} s`,
);
// Which, and why, are the report's: an error names its repository.
log(`disk: ${gib(start.free - disk(dir).free)} exported`);
// The watch is the export's: the scratch folder goes once the copy is uploaded, and statfs on it then
// would throw from the timer.
clearInterval(watch);
// upload verifies every repository's files against its export's checksums first and sends nothing
// if any differ: a copy that isn't what githost served is worse than none. A backup in which some
// repositories failed to export is still sent, as what there is, but its index entry counts them,
// and a deploy's check and a download pass over an entry with failures.
const exported = {
  accounts: b.accounts,
  done: b.done,
  failed: b.failed.map(failureOf),
};
let uploaded: string;
try {
  const u = await upload(dir, host, sha, target, verifyExport);
  uploaded = u.entry.dir;
  log(
    `uploaded ${host}/${u.entry.dir}: ${u.packsSent} packs sent, ${u.packsHeld} already there, ${u.others} other files, ${Math.round(u.bytes / 2 ** 20)} MiB, ${Math.round((Date.now() - t0) / 1000)} s in all; sending took ${u.took.seconds} s, ${u.took.calls} calls at ${u.took.meanMs} ms each, ${u.took.width} at once, the Container's peak ${u.took.peakRssMiB} MiB`,
  );
} catch (e) {
  // Its message may name a repository (a verify that failed): the report carries it, the log doesn't.
  log("not uploaded: see the report");
  await sendReport({
    ...exported,
    uploaded: null,
    stopped: `not uploaded: ${(e as Error).message}`,
    readback: null,
  });
  process.exit(1);
}
// The scratch folder holds a whole copy of the instance: it goes with the run.
rmSync(dir, { recursive: true, force: true });

// The round trip: the copy is read back out of the bucket the way it went in and every repository
// verified against its own checksums, one at a time, so the disk it takes is one repository's. What
// didn't verify goes in the report and beside the backup (readback.json), both of which name
// repositories; the log says only how many.
const t1 = Date.now();
let readback: BackupReadBack | null = null;
try {
  const r = await readBack(
    host,
    uploaded,
    target,
    verifyExport,
    `${dir}-readback`,
  );
  const bad = Object.keys(r.problems).length;
  readback = {
    verified: r.verified,
    repositories: r.repositories,
    problems: Object.entries(r.problems).map(([what, errors]) => ({
      what,
      error: errors.join("; "),
    })),
  };
  log(
    `read back ${host}/${uploaded}: ${r.verified} of ${r.repositories} repositories verify from the bucket, ${r.files} files, ${Math.round(r.bytes / 2 ** 20)} MiB, ${Math.round((Date.now() - t1) / 1000)} s${bad > 0 ? `; ${bad} didn't (the report and readback.json say which)` : ""}`,
  );
  const report = `${host}/${uploaded}/readback.json`;
  if ((await target.head(report)) === null)
    await target.putJson(report, { at: new Date().toISOString(), ...r });
} catch (e) {
  log(`not read back: ${redact((e as Error).message)}`);
}
// The report waits for the read-back: whether the copy reads back is the first thing asked of it.
await sendReport({ ...exported, uploaded, stopped: null, readback });
process.exit(
  b.failed.length === 0 && readback !== null && readback.problems.length === 0
    ? 0
    : 1,
);
