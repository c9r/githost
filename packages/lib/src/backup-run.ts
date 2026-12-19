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
    | {
        readonly at: number;
        readonly ok: boolean;
        readonly why: string;
        /** Its Container never came up, so nothing ran: the tries in a row that didn't, and why the first didn't. */
        readonly unstarted?:
          | { readonly tries: number; readonly first: string }
          | undefined;
      }
    | undefined;
}

/** A failure the backup met: what (a repository's name, `accounts`, a team), and its error, cut. */
interface BackupFailure {
  readonly what: string;
  readonly error: string;
}

/**
 * The copy read back out of the bucket once it was uploaded (backup-upload.ts readBack): how many
 * repositories verified against their own checksums, of how many, and what didn't, by name.
 */
interface BackupReadBack {
  readonly verified: number;
  readonly repositories: number;
  readonly problems: readonly BackupFailure[];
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
  /**
   * Repositories the run listed that were deleted before their export started (its start answered
   * 404), by name: neither saved nor failed, and out of the run's N of M. Absent from a Container
   * older than this, read as none.
   */
  readonly gone: readonly string[];
  /**
   * Stored pack copies the upload found weren't what their key names (their sha256 differs), by key,
   * passed over for the pack's next key: each is a copy stored damaged, wanting a look. Absent from a
   * Container older than this, read as none.
   */
  readonly damaged: readonly string[];
  /**
   * Git packs this githost itself holds damaged: they fail git's own checksum as it serves them, so
   * the repository is at risk, not only its copy. Each by its repository, with the packs. `damaged`
   * above is about the bucket's copies. Absent from a Container older than this, read as none.
   */
  readonly storeDamaged: readonly BackupFailure[];
  /** Its folder in the bucket (`backups/<stamp>-<sha12>`), or null when nothing was uploaded. */
  readonly uploaded: string | null;
  /** Why the run stopped short of an upload (the disk, a failed verify), or null. */
  readonly stopped: string | null;
  /** The copy read back from the bucket, or null when nothing was uploaded or the read failed whole. */
  readonly readback: BackupReadBack | null;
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

/** The newest run whose copy read back whole from the bucket: what the instance could be restored from now. Times in epoch ms. */
interface InstanceBackup {
  /** When its report came, at the end of its upload. */
  readonly at: number;
  /** Repositories saved whole. */
  readonly repositories: number;
  /** Repositories and the rest it tried: `repositories` and its failures, as the bucket's index counts them. */
  readonly of: number;
  /** What it couldn't save, by count; the report names them (GET /api/admin/backup). */
  readonly failed: number;
}

/** How a deploy ended, as the deploying tool tells the instance (POST /api/admin/instance/deploy). */
type DeployOutcome = "held" | "rolled_back";

/** Whether a report's copy was uploaded, read back out of the bucket and found whole, with nothing that stopped it after. */
function readBackWhole(report: BackupReportBody): boolean {
  return (
    report.uploaded !== null &&
    report.stopped === null &&
    report.readback !== null &&
    report.readback.problems.length === 0
  );
}

/**
 * The run as its report tells it, for one whose end nobody saw: a deploy restarts the object that was
 * watching, and a run that ended meanwhile would else count as failed, and be made again 2 hours on.
 * The report is the last thing a run sends before it exits, so it says what its exit would have: that
 * it succeeded only when every repository exported and the copy read back whole. A run whose end was
 * seen, or with no report of its own, is answered as it is.
 */
function endedByReport(run: BackupRun, report: BackupReport | null): BackupRun {
  if (run.ended !== undefined || report === null || report.at < run.startedAt)
    return run;
  const ok = readBackWhole(report) && report.failed.length === 0;
  return {
    ...run,
    ended: {
      at: report.at,
      ok,
      why: `its end went unseen; by its report it ${ok ? "succeeded" : "failed"}`,
    },
  };
}

/**
 * The newest verified run after a report comes `at`: the report's run when its copy was uploaded,
 * read back out of the bucket and found whole (`readback` with no problems, and nothing that
 * stopped it after: scripts/backup-scheduled.ts writes the index entry as verified only then), else
 * the one kept before, unchanged, so a run that fails never hides the last good one. A report with
 * no read-back (a Container on an image older than this) never counts: an upload alone isn't proof
 * the copy reads back. Pure, so it's tested without a Container (BackupDomain.report keeps what this
 * answers).
 */
function verifiedAfter(
  kept: InstanceBackup | null,
  report: BackupReportBody,
  at: number,
): InstanceBackup | null {
  if (!readBackWhole(report)) return kept;
  return {
    at,
    repositories: report.done.length,
    of: report.done.length + report.failed.length,
    failed: report.failed.length,
  };
}

/** A deploy as the deploying tool sends it. */
interface InstanceDeployBody {
  /** The commit, or the tag, it deployed. */
  readonly version: string;
  readonly outcome: DeployOutcome;
  /** Why it rolled back, in a sentence; null when it held. */
  readonly why: string | null;
}

/** A deploy as kept: the body, and when it came. */
interface InstanceDeploy extends InstanceDeployBody {
  readonly at: number;
}

/**
 * GET /api/admin/instance: the instance's line on Home for a site administrator (program#393, J10),
 * in one read. Snake case and epoch ms, as Home's Time takes them.
 */
interface InstanceStatus {
  /** The engine's deployed commit (its version tag, or GITHOST_COMMIT); null where none is bound (development). */
  readonly version: string | null;
  /** When that version was uploaded; null where none is bound. */
  readonly deployed_at: number | null;
  /** The newest verified run, or null when none has verified since BackupDomain began keeping it. */
  readonly backup: InstanceBackup | null;
  /** A run is going now. */
  readonly backup_running: boolean;
  /** The last deploy the deploying tool recorded, or null when none has. */
  readonly deploy: InstanceDeploy | null;
}

/** The longest `why` kept, and the longest `version`. */
const WHY_MAX_CHARS = 300;
const VERSION_MAX_CHARS = 64;

/** A deploy's body as sent, checked, its `why` scrubbed and cut; undefined for anything else. */
function parseDeploy(v: unknown): InstanceDeployBody | undefined {
  if (!isRecord(v)) return undefined;
  const { version, outcome, why } = v;
  if (
    typeof version !== "string" ||
    !/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version) ||
    version.length > VERSION_MAX_CHARS
  )
    return undefined;
  if (outcome !== "held" && outcome !== "rolled_back") return undefined;
  if (why !== null && typeof why !== "string") return undefined;
  const said = why === null ? null : cut(why).slice(0, WHY_MAX_CHARS);
  if (outcome === "rolled_back" && (said === null || said.trim() === ""))
    return undefined;
  return { version, outcome, why: outcome === "held" ? null : said };
}

/** POST /api/admin/backup: whether a run started, on which commit, and if not, why (the cron's words). */
type BackupStarted =
  | { readonly started: true; readonly sha: string }
  | { readonly started: false; readonly why: string };

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isName = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= NAME_MAX_CHARS;

/**
 * What an error string could carry that reads something, each with what it becomes. Names stay: they
 * are the report's point. Credentials go: a URL's userinfo and an absolute URL's query (a signed URL),
 * a query parameter named as a secret, an Authorization header's value and a Bearer or Basic one,
 * githost's tokens (credential.ts: `gh<kind>_…`, and GitHub's `github_pat_`), a seal or other JWS, and
 * an export's id, which names a snapshot only an administrator's seal reads but has no use in a report.
 *
 * Each runs in time linear in what it's given. A URL's scheme is at most 32 characters: unbounded, a
 * run of scheme characters with no `://` (`a.a.a…`) is rescanned from each of its positions. And a URL
 * with no query matches whole and is kept, rather than failing at its end: required, the `?` sent
 * every `://` without one back over everything after it (`a://a://…`).
 */
const SCHEME = "[a-z][a-z0-9+.-]{0,31}:\\/\\/";
const SCRUBS: readonly (readonly [
  RegExp,
  string | ((match: string, ...groups: (string | undefined)[]) => string),
])[] = [
  [new RegExp(`\\b(${SCHEME})[^/\\s@]+@`, "gi"), "$1…@"],
  [
    new RegExp(`\\b(${SCHEME}[^\\s?#"']+)(\\?[^\\s#"']*)?`, "gi"),
    (url, base, query) => (query === undefined ? url : `${base}?…`),
  ],
  [
    /\b((?:access_)?token|sig|signature|x-amz-[a-z-]+|secret|password|key|code)=[^&\s#"']+/gi,
    "$1=…",
  ],
  [/\b(authorization)(["']?\s*[:=]\s*["']?)[^"'\n]+/gi, "$1$2…"],
  [/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 …"],
  [/\b(?:gh[a-z]_|github_pat_)[A-Za-z0-9_]{8,}/g, "<token>"],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<seal>"],
  [
    /(\/export\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    "$1<id>",
  ],
];

/**
 * The error with SCRUBS applied, then cut to ERROR_MAX_CHARS. Cut first to twice that, so each
 * pattern sees a bounded string: some backtrack in proportion to the square of what they're given
 * (rev-eng: a megabyte of `a.a.a…` would pass a Worker's CPU limit and lose the report). A secret
 * across that first cut lies past what's kept anyway.
 */
function cut(s: string): string {
  const scrubbed = SCRUBS.reduce(
    (t, [re, to]) =>
      typeof to === "string" ? t.replace(re, to) : t.replace(re, to),
    s.slice(0, 2 * ERROR_MAX_CHARS),
  );
  return scrubbed.length <= ERROR_MAX_CHARS
    ? scrubbed
    : scrubbed.slice(0, ERROR_MAX_CHARS - 1) + "…";
}

/** A report's body as the Container sent it, checked, its errors scrubbed and cut; undefined for anything else. */
function parseReport(v: unknown): BackupReportBody | undefined {
  if (!isRecord(v)) return undefined;
  const {
    sha,
    accounts,
    done,
    failed,
    gone,
    damaged,
    storeDamaged,
    uploaded,
    stopped,
    readback,
  } = v;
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
  const failures = parseFailures(failed);
  if (failures === undefined) return undefined;
  if (gone !== undefined && (!Array.isArray(gone) || !gone.every(isName)))
    return undefined;
  if (
    damaged !== undefined &&
    (!Array.isArray(damaged) || !damaged.every(isName))
  )
    return undefined;
  const inStore = storeDamaged === undefined ? [] : parseFailures(storeDamaged);
  if (inStore === undefined) return undefined;
  if (uploaded !== null && !isName(uploaded)) return undefined;
  if (stopped !== null && typeof stopped !== "string") return undefined;
  // Absent from a Container on an image older than the Worker's (a Workers-only deploy): null, so its
  // report is still kept.
  let back: BackupReadBack | null = null;
  if (readback !== null && readback !== undefined) {
    if (!isRecord(readback)) return undefined;
    const { verified, repositories, problems } = readback;
    if (!isCount(verified) || !isCount(repositories)) return undefined;
    const kept = parseFailures(problems);
    if (kept === undefined) return undefined;
    back = { verified, repositories, problems: kept };
  }
  return {
    sha,
    accounts,
    done: [...done],
    failed: failures,
    gone: gone === undefined ? [] : [...gone],
    damaged: damaged === undefined ? [] : [...damaged],
    storeDamaged: inStore,
    uploaded,
    stopped: stopped === null ? null : cut(stopped),
    readback: back,
  };
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A list of failures, each a name and its error, scrubbed and cut; undefined for anything else. */
function parseFailures(v: unknown): BackupFailure[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const failures: BackupFailure[] = [];
  for (const f of v) {
    if (!isRecord(f)) return undefined;
    const { what, error } = f;
    if (!isName(what) || typeof error !== "string") return undefined;
    failures.push({ what, error: cut(error) });
  }
  return failures;
}

export type {
  BackupFailure,
  BackupReadBack,
  BackupReport,
  BackupReportBody,
  BackupRun,
  BackupStarted,
  BackupStatus,
  DeployOutcome,
  InstanceBackup,
  InstanceDeploy,
  InstanceDeployBody,
  InstanceStatus,
};
export {
  endedByReport,
  BACKUP_PURPOSE,
  REPORT_MAX_BYTES,
  parseDeploy,
  parseReport,
  cut as scrubError,
  verifiedAfter,
};
