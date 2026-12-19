// What the instance's backup Container is started with (backup-domain.ts), or why it can't be. Pure, so a
// test can say what a start would be.
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import { codeVersionOf, type VersionMetadata } from "@githost/lib/code-version";
import { BACKUP_EGRESS_HOST, BUCKET_PATH } from "./backup-egress.ts";

/** Disk for a whole copy of the instance: 20 GB, the most Cloudflare offers (backup-scheduled.ts, "The known limit"). */
const INSTANCE = "standard-4";
/**
 * What a backup's Container is started with, or why it can't be: the commit deployed (the engine's
 * version tag, which a restore deploys first; or, when a secret's change made a version without the
 * tag, the deploy's GITHOST_COMMIT, a plain variable such a version keeps), the instance's name in the bucket (its public origin's
 * host), and where the bucket is: through the egress, which holds its binding, so the Container
 * carries no credential of any kind. Pure, so a test can say what a start would be.
 */
export function backupStart(
  env: {
    readonly VERSION?: VersionMetadata | undefined;
    readonly GITHOST_COMMIT?: string | undefined;
    readonly RUNNER_GATEWAY: string;
  },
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
        BACKUP_BUCKET_URL: `http://${BACKUP_EGRESS_HOST}${BUCKET_PATH.replace(/\/$/, "")}`,
      },
    },
  };
}

/**
 * A backup every 6 hours: the cron asks hourly (resources.ts), so a deploy's first is within the hour.
 * Five and a half, not six: a run starts a few seconds past its tick, so six would fall just short
 * at the sixth tick and wait for the seventh. Why 6 (projects/selfhost/notebooks/backup-proof.md on
 * the program's project/selfhost): githost.ai carries agents' live work, and a day's pushes, issues
 * and reviews was too much to lose to one bad night, while a run takes about an hour with its
 * read-back, so hourly would export without pause.
 */
const EVERY_MS = 5.5 * 60 * 60_000;
/** After a run that failed, or whose end this object didn't see, the next is tried this much later. */
const RETRY_MS = 2 * 60 * 60_000;
/**
 * After a Container that never came up, the next start is tried this much later: nothing ran, so there
 * is nothing to repeat, and what stops a start (the platform's capacity, an image still being readied)
 * can pass in minutes.
 */
export const START_RETRY_MS = 10 * 60_000;
/** The starts in a row tried so soon: after them it's the hourly tick's, so an image that can't start isn't tried all night. */
export const START_TRIES = 4;

/** The latest run as BackupDomain keeps it: when it started, on what commit, and how it ended if that was seen. */
interface LastRun {
  readonly startedAt: number;
  readonly sha: string;
  readonly ended?:
    | { readonly ok: boolean; readonly unstarted?: object | undefined }
    | undefined;
}

/**
 * Why no backup is due at `now` on commit `sha` after `last`, or null when one is: 6 hours after one
 * that succeeded (the sixth hourly tick), 2 hours after one that failed or whose end went unseen (the object was evicted
 * meanwhile; the bucket's index.json says whether it was written), and at once when there's been
 * none. A failure on another commit is due at once too: a deploy is how a failure gets fixed, and
 * the 2 hours are to keep the same failure from repeating, not to hold back its fix. So is one whose
 * Container never came up, which BackupDomain's alarm tries again before the cron does (START_RETRY_MS).
 */
export function notDue(
  last: LastRun | null,
  now: number,
  sha: string,
): string | null {
  if (last === null || last.ended?.unstarted !== undefined) return null;
  const ok = last.ended?.ok === true;
  if (!ok && last.sha !== sha) return null;
  const wait = ok ? EVERY_MS : RETRY_MS;
  if (now - last.startedAt >= wait) return null;
  return ok
    ? "the last backup succeeded less than 6 hours ago"
    : "the last backup failed, or its end went unseen, less than 2 hours ago";
}
