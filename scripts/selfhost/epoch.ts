// The storage epoch (apps/gateway/src/epoch.ts, the one place it's said): an instance made in an
// older epoch can't be upgraded in place to a release that needs a newer one. It moves instead: a
// backup from the release it runs, this release deployed as a new instance, and a restore
// (docs/selfhost/backup.md). `pnpm selfhost` asks the accounts database which it is before
// anything is built or applied; dogfood reuses epochRefusal. Node built-ins only, and the
// gateway's epoch.ts, which has no imports.

/** The tables that tell the epochs apart. */
export const TABLES_QUERY =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('accounts', 'instance_meta') ORDER BY name";

/** The epoch an instance's directory was made in: 'd1' when D1 has been the directory from the start. */
export const EPOCH_QUERY =
  "SELECT v FROM instance_meta WHERE k = 'storage_epoch'";

import { CURRENT_EPOCH, EPOCHS } from "../../apps/gateway/src/epoch.ts";

/**
 * Why this instance can't be upgraded in place, or undefined when it can: no accounts table yet (a
 * new instance's database), or a directory made in this release's epoch. Any accounts table
 * without the marker is refused, even an empty one: before the D1 epoch, D1's accounts was a copy
 * the Registry filled, so an empty table there doesn't prove the Registry holds no accounts.
 */
export function epochRefusal(
  tables: readonly string[],
  epoch: string | undefined,
  version: string,
): string | undefined {
  if (!tables.includes("accounts")) return undefined;
  if (tables.includes("instance_meta") && epoch === CURRENT_EPOCH)
    return undefined;
  const was =
    epoch === undefined
      ? "from before storage epochs"
      : "in storage epoch '" + epoch + "'";
  return (
    "this instance's directory was made " +
    was +
    ", and " +
    version +
    " needs epoch '" +
    CURRENT_EPOCH +
    "': it " +
    EPOCHS[CURRENT_EPOCH] +
    ". There is no upgrade in place.\n" +
    '  Move it instead: with the release it runs now, `pnpm backup` the instance; deploy this release as a new instance (`pnpm selfhost` with new resource names); then restore the backup into it (docs/selfhost/backup.md, "Restore a whole instance").\n' +
    "  Nothing was built, applied or deployed."
  );
}
