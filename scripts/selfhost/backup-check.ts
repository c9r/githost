// A deploy goes ahead only with a way back: a whole, verified backup no more than a day old
// (docs/selfhost/deploy.md, "Before a deploy: a recent backup"). The backups are sh-sysdog's:
// `githost-backups/<host>/index.json` lists each one with the commit that wrote it. Any commit will
// do, because the way back from a bad deploy is to redeploy the backup's commit and restore onto it.
// The deploy only reads that index (one GET), so it never holds what taking a backup needs; and an
// override, with its reason, is said loudly so it stays a moment's gap and never the normal way.

/** The bucket the backups are in, one per account. */
export const BACKUP_BUCKET = "githost-backups";

/** The oldest a backup may be for a deploy to stand on it. */
export const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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
 * The newest backup a deploy at `now` can stand on: verified, nothing failed, on a commit (its 12-hex version tag, or more),
 * and taken no more than a day before `now`. Undefined when there's none.
 */
export function recentBackup(
  index: unknown,
  now: number,
): BackupEntry | undefined {
  const backups: unknown = Reflect.get(Object(index), "backups");
  if (!Array.isArray(backups)) return undefined;
  let best: { entry: BackupEntry; at: number } | undefined;
  for (const b of backups as unknown[]) {
    const e = Object(b) as Partial<BackupEntry>;
    if (
      typeof e.sha !== "string" ||
      !/^[0-9a-f]{12,40}$/i.test(e.sha) ||
      e.verified !== true ||
      e.failed !== 0 ||
      typeof e.at !== "string"
    )
      continue;
    const at = Date.parse(e.at);
    if (Number.isNaN(at) || at > now || now - at > BACKUP_MAX_AGE_MS) continue;
    if (best === undefined || at > best.at)
      best = { entry: e as BackupEntry, at };
  }
  return best?.entry;
}

/** How long before `now` a backup was taken, as "5h 12m". */
export function ageOf(entry: { readonly at: string }, now: number): string {
  const minutes = Math.max(
    0,
    Math.floor((now - Date.parse(entry.at)) / 60_000),
  );
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** What `pnpm backup backup <dir>` writes to `<dir>/backup.json` (scripts/backup.ts). */
export interface LocalBackupSummary {
  readonly at: string;
  readonly base: string;
  readonly accounts: unknown;
  readonly done: readonly string[];
  readonly failed: readonly unknown[];
}

/**
 * Why a local backup (`pnpm backup backup <dir>`) of `host` can't be stood on at `now`, or [] when
 * it can: taken from this instance, within the day, with the accounts and nothing failed. Whether
 * each repository's files are still whole is checked apart (verifyExport).
 */
export function localBackupProblems(
  summary: unknown,
  host: string,
  now: number,
): string[] {
  const s = Object(summary) as Partial<LocalBackupSummary>;
  const problems: string[] = [];
  const at = typeof s.at === "string" ? Date.parse(s.at) : Number.NaN;
  if (Number.isNaN(at)) problems.push("backup.json has no time it was taken");
  else if (at > now || now - at > BACKUP_MAX_AGE_MS)
    problems.push(`it was taken at ${s.at}, more than 24 hours ago`);
  let from: string | undefined;
  try {
    from = typeof s.base === "string" ? new URL(s.base).hostname : undefined;
  } catch {
    from = undefined;
  }
  if (from !== host && from !== `api.${host}`)
    problems.push(
      `it was taken from ${s.base ?? "nowhere it says"}, not ${host}`,
    );
  if (s.accounts === undefined || s.accounts === null)
    problems.push("it has no accounts (take it with an administrator's token)");
  if (!Array.isArray(s.done))
    problems.push("backup.json lists no repositories");
  if (!Array.isArray(s.failed) || s.failed.length > 0)
    problems.push(
      `${Array.isArray(s.failed) ? s.failed.length : "some"} repositories failed`,
    );
  return problems;
}
