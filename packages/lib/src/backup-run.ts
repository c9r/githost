// The instance's scheduled backup as a site administrator reads and starts it (docs/selfhost/backup.md,
// "Scheduled backups"): the engine's BackupDomain keeps the latest run and the report its Container sent
// at the end (scripts/backup-scheduled.ts, through BackupEgress's POST /report), and api's
// GET and POST /api/admin/backup ask the engine for them on S(api, backup). Shared so the engine, which
// checks a report as it arrives, and api, which reads one back, agree on its shape. Pure.
//
// A report names repositories and carries their errors, so it's read only through the administrator's
// route, and the Container logs counts, never names (runner-cloud: a Container's output is published
// to Cloudflare's logs whatever its logging is set to).

/** The purpose of api's claim to the engine for an administrator's backup calls; no other caller mints it. */
const BACKUP_PURPOSE = "backup";

/** The most a report's body may be. A repository's name and a failure's error fit thousands to it. */
const REPORT_MAX_BYTES = 1024 * 1024;
/** The longest error kept for one failure: git's or the api's words, cut. */
const ERROR_MAX_CHARS = 2000;
/** The longest name kept: a repository's `owner/name`, a team's, `accounts`. */
const NAME_MAX_CHARS = 200;

/** One run, from its start: how it ended once it has (absent while it runs or when its end went unseen). */
interface BackupRun {
  readonly startedAt: number;
  /** The commit the engine ran when it started the run, which a restore deploys first. */
  readonly sha: string;
  readonly ended?:
    | { readonly at: number; readonly ok: boolean; readonly why: string }
    | undefined;
}

/** A failure the backup met: what (a repository's name, `accounts`, a team), and its error, cut. */
interface BackupFailure {
  readonly what: string;
  readonly error: string;
}

/** What the run's Container says it did, as it sends it. */
interface BackupReportBody {
  /** BACKUP_SHA: the commit it was told it backs up. */
  readonly sha: string;
  /** Accounts exported; null when there were none to export (not an administrator's run). */
  readonly accounts: number | null;
  /** The repositories exported whole, by name. */
  readonly done: readonly string[];
  readonly failed: readonly BackupFailure[];
  /** Its folder in the bucket (`backups/<stamp>-<sha12>`), or null when nothing was uploaded. */
  readonly uploaded: string | null;
  /** Why the run stopped short of an upload (the disk, a failed verify), or null. */
  readonly stopped: string | null;
}

/** A report as kept: the body, and when it came. */
interface BackupReport extends BackupReportBody {
  readonly at: number;
}

/** GET /api/admin/backup: whether a run is going, the latest run, and its report if it sent one. */
interface BackupStatus {
  readonly running: boolean;
  readonly last: BackupRun | null;
  readonly report: BackupReport | null;
}

/** POST /api/admin/backup: whether a run started, on which commit, and if not, why (the cron's words). */
type BackupStarted =
  | { readonly started: true; readonly sha: string }
  | { readonly started: false; readonly why: string };

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isName = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= NAME_MAX_CHARS;

/** The error, cut to ERROR_MAX_CHARS. */
const cut = (s: string): string =>
  s.length <= ERROR_MAX_CHARS ? s : s.slice(0, ERROR_MAX_CHARS - 1) + "…";

/** A report's body as the Container sent it, checked, its errors cut; undefined for anything else. */
function parseReport(v: unknown): BackupReportBody | undefined {
  if (!isRecord(v)) return undefined;
  const { sha, accounts, done, failed, uploaded, stopped } = v;
  if (typeof sha !== "string" || !/^[0-9a-f]{12,40}$/.test(sha))
    return undefined;
  if (
    accounts !== null &&
    (typeof accounts !== "number" ||
      !Number.isSafeInteger(accounts) ||
      accounts < 0)
  )
    return undefined;
  if (!Array.isArray(done) || !done.every(isName)) return undefined;
  if (!Array.isArray(failed)) return undefined;
  const failures: BackupFailure[] = [];
  for (const f of failed) {
    if (!isRecord(f)) return undefined;
    const { what, error } = f;
    if (!isName(what) || typeof error !== "string") return undefined;
    failures.push({ what, error: cut(error) });
  }
  if (uploaded !== null && !isName(uploaded)) return undefined;
  if (stopped !== null && typeof stopped !== "string") return undefined;
  return {
    sha,
    accounts,
    done: [...done],
    failed: failures,
    uploaded,
    stopped: stopped === null ? null : cut(stopped),
  };
}

export type {
  BackupFailure,
  BackupReport,
  BackupReportBody,
  BackupRun,
  BackupStarted,
  BackupStatus,
};
export { BACKUP_PURPOSE, REPORT_MAX_BYTES, parseReport };
