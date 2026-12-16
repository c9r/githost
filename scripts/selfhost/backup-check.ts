// A deploy goes over a version that has a verified backup (docs/selfhost/deploy.md, "Before a deploy:
// a backup of what's live"). The backups are sh-sysdog's: `githost-backups/<host>/index.json` lists each
// whole, verified backup newest first, by the commit it was taken on. The deploy only reads that index
// (one GET), so it never holds what taking a backup needs; and an override, with its reason, is said
// loudly so it stays a moment's gap and never the normal way.

/** The bucket the backups are in, one per account. */
export const BACKUP_BUCKET = "githost-backups";

/** One entry of `<host>/index.json`. */
export interface BackupEntry {
  readonly at: string;
  readonly sha: string;
  readonly dir: string;
  readonly verified: boolean;
  readonly repositories: number;
  readonly failed: number;
}

/** The index's key for an instance. */
export const indexKey = (host: string): string => `${host}/index.json`;

/**
 * The backup a deploy over `liveTag` (the commit the instance runs, as its version tag gives it: 12 hex
 * or more) can stand on: verified, nothing failed, taken on that commit. Undefined when there's none.
 */
export function backupOf(
  index: unknown,
  liveTag: string,
): BackupEntry | undefined {
  const tag = liveTag.toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(tag)) return undefined;
  const backups: unknown = Reflect.get(Object(index), "backups");
  if (!Array.isArray(backups)) return undefined;
  return (backups as unknown[]).find((b): b is BackupEntry => {
    const e = Object(b) as Partial<BackupEntry>;
    return (
      typeof e.sha === "string" &&
      e.sha.toLowerCase().startsWith(tag) &&
      e.verified === true &&
      e.failed === 0
    );
  });
}
