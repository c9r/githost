// What the instance's backup Container is started with (backup-domain.ts), or why it can't be. Pure, so a
// test can say what a start would be.
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import { codeVersionOf, type VersionMetadata } from "@githost/lib/code-version";
import { BACKUP_EGRESS_HOST } from "./backup-egress.ts";

/** Disk for a whole copy of the instance, with room to grow: 16 GB (Cloudflare's instance types). */
const INSTANCE = "standard-3";
/** The bucket settings the script reads (scripts/backup-upload.ts targetFromEnv). */
const BUCKET_ENV = [
  "BACKUP_R2_ENDPOINT",
  "BACKUP_R2_BUCKET",
  "BACKUP_R2_ACCESS_KEY_ID",
  "BACKUP_R2_SECRET_ACCESS_KEY",
] as const;

/**
 * What a backup's Container is started with, or why it can't be: the commit deployed (the engine's
 * version tag, which a restore deploys first), the instance's name in the bucket (its public origin's
 * host), and the bucket's settings, all of them. Pure, so a test can say what a start would be.
 */
export function backupStart(
  env: {
    readonly VERSION?: VersionMetadata | undefined;
    readonly RUNNER_GATEWAY: string;
  } & Partial<Record<(typeof BUCKET_ENV)[number], string | undefined>>,
  image: string | undefined,
): { options: ContainerStartupOptions; sha: string } | { why: string } {
  const sha = codeVersionOf(env.VERSION).tag;
  if (sha === null || !/^[0-9a-f]{12,40}$/.test(sha))
    return {
      why: "this upload of the engine has no commit as its version tag (a deploy sets it): a backup has to say which githost restores it",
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
