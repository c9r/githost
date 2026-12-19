// What the instance's restore Container is started with (restore-domain.ts), or why it can't be. Pure, so
// a test can say what a start would be.
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import type { RestoreSource } from "@githost/lib/restore-run";
import { BACKUP_EGRESS_HOST, BUCKET_PATH } from "./backup-egress.ts";

/** Disk for one repository at a time, the largest of which is under 2 GB on githost.ai: the backup's image and instance. */
const INSTANCE = "standard-4";

/**
 * The restore's start: the backup image (restore-run.ts is in it), the backup to read, and where githost
 * and the bucket are, both through RestoreEgress, so the Container carries no credential of any kind.
 * Its run's id isn't given: it asks (GET /resume), so a Container started again goes on from there.
 */
export function restoreStart(
  env: { readonly RUNNER_GATEWAY: string },
  image: string | undefined,
  source: RestoreSource,
): { options: ContainerStartupOptions } | { why: string } {
  try {
    new URL(env.RUNNER_GATEWAY);
  } catch {
    return { why: `RUNNER_GATEWAY isn't an origin: ${env.RUNNER_GATEWAY}` };
  }
  return {
    options: {
      ...(image !== undefined ? { image } : {}),
      instance: INSTANCE,
      // The backup image runs the backup by default (its CMD): this one runs the restore.
      entrypoint: ["/usr/bin/tini", "--", "node", "scripts/restore-run.ts"],
      env: {
        GITHOST_URL: `http://${BACKUP_EGRESS_HOST}`,
        RESTORE_HOST: source.host,
        RESTORE_DIR: source.dir,
        RESTORE_SCRATCH: "/backup/restore",
        BACKUP_BUCKET_URL: `http://${BACKUP_EGRESS_HOST}${BUCKET_PATH.replace(/\/$/, "")}`,
      },
    },
  };
}
