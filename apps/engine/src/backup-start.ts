// What the instance's backup Container is started with (backup-domain.ts), or why it can't be. Pure, so a
// test can say what a start would be.
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import { codeVersionOf, type VersionMetadata } from "@githost/lib/code-version";
import { BACKUP_EGRESS_HOST } from "./backup-egress.ts";

/** Disk for a whole copy of the instance: 20 GB, the most Cloudflare offers (backup-scheduled.ts, "The known limit"). */
const INSTANCE = "standard-4";
/** The bucket settings the script reads (scripts/backup-upload.ts targetFromEnv). */
const BUCKET_ENV = [
  "BACKUP_R2_ENDPOINT",
  "BACKUP_R2_BUCKET",
  "BACKUP_R2_ACCESS_KEY_ID",
  "BACKUP_R2_SECRET_ACCESS_KEY",
] as const;

/**
 * What a backup's Container is started with, or why it can't be: the commit deployed (the engine's
 * version tag, which a restore deploys first; or, when a secret's change made a version without the
 * tag, the deploy's GITHOST_COMMIT, a plain variable such a version keeps), the instance's name in the bucket (its public origin's
 * host), and the bucket's settings, all of them. Pure, so a test can say what a start would be.
 */
export function backupStart(
  env: {
    readonly VERSION?: VersionMetadata | undefined;
    readonly GITHOST_COMMIT?: string | undefined;
    readonly RUNNER_GATEWAY: string;
  } & Partial<Record<(typeof BUCKET_ENV)[number], string | undefined>>,
  image: string | undefined,
): { options: ContainerStartupOptions; sha: string } | { why: string } {
  const hex = (v: string | null | undefined): v is string =>
    typeof v === "string" && /^[0-9a-f]{12,40}$/.test(v);
  const sha = codeVersionOf(env.VERSION, env.GITHOST_COMMIT).tag;
  if (!hex(sha))
    return {
      why: "this upload of the engine has no commit as its version tag or GITHOST_COMMIT (a deploy sets both): a backup has to say which githost restores it",
    };
  let host: string;
  try {
    host = new URL(env.RUNNER_GATEWAY).host;
  } catch {
    return { why: `RUNNER_GATEWAY isn't an origin: ${env.RUNNER_GATEWAY}` };
  }
  const missing = BUCKET_ENV.filter((n) => (env[n] ?? "").trim() === "");
  if (missing.length > 0)
    return {
      why: `the backup bucket isn't configured: ${missing.join(", ")} not set`,
    };
  const bucket = Object.fromEntries(BUCKET_ENV.map((n) => [n, env[n] ?? ""]));
  return {
    sha,
    options: {
      ...(image !== undefined ? { image } : {}),
      instance: INSTANCE,
      env: {
        GITHOST_URL: `http://${BACKUP_EGRESS_HOST}`,
        BACKUP_HOST: host,
        BACKUP_SHA: sha,
        BACKUP_DIR: "/backup",
        ...bucket,
      },
    },
  };
}

/** A backup a day: the cron asks hourly (resources.ts), so a deploy's first is within the hour. */
const EVERY_MS = 23 * 60 * 60_000;
/** After a run that failed, or whose end this object didn't see, the next is tried this much later. */
const RETRY_MS = 3 * 60 * 60_000;

/** The latest run as BackupDomain keeps it: when it started, on what commit, and how it ended if that was seen. */
interface LastRun {
  readonly startedAt: number;
  readonly sha: string;
  readonly ended?: { readonly ok: boolean } | undefined;
}

/**
 * Why no backup is due at `now` on commit `sha` after `last`, or null when one is: a day after one
 * that succeeded, three hours after one that failed or whose end went unseen (the object was evicted
 * meanwhile; the bucket's index.json says whether it was written), and at once when there's been
 * none. A failure on another commit is due at once too: a deploy is how a failure gets fixed, and
 * the 3 hours were to keep the same failure from repeating, not to hold back its fix.
 */
export function notDue(
  last: LastRun | null,
  now: number,
  sha: string,
): string | null {
  if (last === null) return null;
  const ok = last.ended?.ok === true;
  if (!ok && last.sha !== sha) return null;
  const wait = ok ? EVERY_MS : RETRY_MS;
  if (now - last.startedAt >= wait) return null;
  return ok
    ? "the last backup succeeded less than a day ago"
    : "the last backup failed, or its end went unseen, less than 3 hours ago";
}
