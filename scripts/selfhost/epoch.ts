// The storage epoch: an instance whose directory is still in the Registry Durable Object can't be
// upgraded in place to a release that keeps it in D1 (program projects/platform/notebooks/
// registry-design.md, "Crossing"). It moves instead: a backup from the release it runs, this
// release deployed as a new instance, and a restore (docs/selfhost/backup.md). `pnpm selfhost`
// asks the accounts database which it is before anything is built or applied. Node built-ins only.

/** The tables that tell the epochs apart. */
export const TABLES_QUERY =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('accounts', 'instance_meta') ORDER BY name";

/** The epoch an instance's directory was made in: 'd1' when D1 has been the directory from the start. */
export const EPOCH_QUERY =
  "SELECT v FROM instance_meta WHERE k = 'storage_epoch'";

/** The epoch this release's directory needs. */
export const CURRENT_EPOCH = "d1";

/**
 * Why this instance can't be upgraded in place, or undefined when it can: no accounts table yet (a
 * new instance's database), or a directory that has been D1's from the start.
 */
export function epochRefusal(
  tables: readonly string[],
  epoch: string | undefined,
  version: string,
): string | undefined {
  if (!tables.includes("accounts")) return undefined;
  if (tables.includes("instance_meta") && epoch === CURRENT_EPOCH)
    return undefined;
  return (
    `this instance keeps its directory (accounts, repositories, sign-in) in the Registry Durable Object, and ${version} keeps it in D1: there is no upgrade in place.\n` +
    "  Move it instead: with the release it runs now, `pnpm backup` the instance; deploy this release as a new instance (`pnpm selfhost` with new resource names); then restore the backup into it (docs/selfhost/backup.md, \"Restore a whole instance\").\n" +
    "  Nothing was built, applied or deployed."
  );
}
