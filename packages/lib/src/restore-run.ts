// A site administrator's restore of the instance from a backup in its bucket (docs/selfhost/backup.md,
// "Restoring"; githost#300): the engine's RestoreDomain keeps the run, its counts, and where each
// repository stands, and its Container (scripts/restore-run.ts) tells it as it goes, through
// RestoreEgress. api's GET and POST /api/admin/restore ask the engine on S(api, restore). Shared so the
// engine, which checks what the Container says as it arrives, api and the script agree on its shape. Pure.
//
// What names a repository or an account (each repository's state, the failures) is read only through
// the administrator's route; the Container logs counts.
import { scrubError } from "./backup-run.ts";

/** The purpose of api's claim to the engine for an administrator's restore calls; no other caller mints it. */
const RESTORE_PURPOSE = "restore";
/** The purpose of the engine's claim on each of the restore Container's calls to api, naming the run and who started it. */
const INSTANCE_RESTORE = "instance-restore";

/** The most one message from the Container may be. */
const RESTORE_BODY_MAX_BYTES = 256 * 1024;
const NAME_MAX_CHARS = 200;
/** The failures kept: past it they're counted, not named. */
const FAILURES_MAX = 500;

/** The steps of a restore, in the order they run. */
const RESTORE_STEPS = [
  "accounts",
  "retired",
  "repositories",
  "grants",
  "done",
] as const;
type RestoreStep = (typeof RESTORE_STEPS)[number];

/** The backup a restore reads: the host it was taken of, and its folder in the bucket under that host. */
interface RestoreSource {
  readonly host: string;
  /** `backups/<stamp>-<sha12>`, as the host's index.json names it. */
  readonly dir: string;
}

/** Counts, as the Container reports them. */
interface RestoreCounts {
  /** Accounts made, already there, and left out (the acceptance interface's own). */
  readonly accounts: {
    readonly made: number;
    readonly existing: number;
    readonly leftOut: number;
  };
  /** Retired agents named again for history, and those that can't be (they show as the ghost). */
  readonly retired: { readonly named: number; readonly unnamed: number };
  /** Repositories (wikis among them): in the backup, back, failed, and left out. */
  readonly repositories: {
    readonly of: number;
    readonly done: number;
    readonly failed: number;
    readonly leftOut: number;
  };
  /** Projects: in the backup, back, failed. */
  readonly projects: {
    readonly of: number;
    readonly done: number;
    readonly failed: number;
  };
  /** Bytes brought out of the bucket. */
  readonly bytes: number;
}

const NO_COUNTS: RestoreCounts = {
  accounts: { made: 0, existing: 0, leftOut: 0 },
  retired: { named: 0, unnamed: 0 },
  repositories: { of: 0, done: 0, failed: 0, leftOut: 0 },
  projects: { of: 0, done: 0, failed: 0 },
  bytes: 0,
};

/** A failure: what (a repository's name, an account's login and step), and its error, scrubbed and cut. */
interface RestoreFailure {
  readonly what: string;
  readonly error: string;
}

/** Where one repository stands: begun (with the restore id its object gave), back, or failed. */
type RestoreRepoState =
  | { readonly state: "begun"; readonly id: string | null }
  | { readonly state: "done" }
  | { readonly state: "failed"; readonly error: string };

/** One run, as RestoreDomain keeps it. */
interface RestoreRun {
  /** The run's id: what the engine's claim on each of its calls names, and api checks is running. */
  readonly id: string;
  /** The site administrator who started it, whom each of its writes acts as, and who's told when it ends. */
  readonly by: { readonly id: number; readonly login: string };
  readonly source: RestoreSource;
  readonly startedAt: number;
  /** The step it's on: where a Container started again goes on from. */
  readonly step: RestoreStep;
  readonly counts: RestoreCounts;
  /** The Container's starts: 1 for a run never stopped. */
  readonly starts: number;
  readonly ended?:
    | { readonly at: number; readonly ok: boolean; readonly why: string }
    | undefined;
}

/** What a site administrator reads (GET /api/admin/restore): the latest run, whether it runs, and its failures by name. */
interface RestoreStatus {
  readonly running: boolean;
  readonly last: RestoreRun | null;
  readonly failed: readonly RestoreFailure[];
  /** Repositories the backup had public, back whole: each made public again by name, once looked at. */
  readonly wasPublic: readonly string[];
}

/** An administrator's start (POST /api/admin/restore). */
interface RestoreStartBody {
  /** The backup's host; absent for this instance's own. */
  readonly host?: string | undefined;
  /** The backup's folder; absent for the newest verified one. */
  readonly dir?: string | undefined;
}

type RestoreStarted =
  | { readonly started: true; readonly id: string }
  | { readonly started: false; readonly why: string };

/** Where a Container (started again or not) goes on from: the run, and each repository it has begun. */
interface RestoreResume {
  readonly run: RestoreRun;
  readonly repos: Readonly<Record<string, RestoreRepoState>>;
  /** Accounts the run made before a stop (so their members and teams aren't passed over as there already). */
  readonly made: readonly string[];
  /** What the accounts step found to do later: agents' grants once repositories are back, and who was left out. */
  readonly later: RestoreLater | null;
}

/** What the accounts step leaves for later steps, kept so a Container started again has it. */
interface RestoreLater {
  readonly grants: readonly {
    readonly login: string;
    readonly grant: unknown;
    readonly chosen: unknown;
  }[];
  readonly leftOut: readonly string[];
}

/** What the Container says as it goes (RestoreEgress POST /progress). Each field it sends replaces what was kept. */
interface RestoreProgressBody {
  readonly step?: RestoreStep | undefined;
  readonly counts?: RestoreCounts | undefined;
  /** Repositories whose state changed, by name. */
  readonly repos?: Readonly<Record<string, RestoreRepoState>> | undefined;
  /** Accounts just made. */
  readonly made?: readonly string[] | undefined;
  readonly later?: RestoreLater | undefined;
  /** Failures to add. */
  readonly failed?: readonly RestoreFailure[] | undefined;
  readonly wasPublic?: readonly string[] | undefined;
  /** The run's end, as the Container sees it: whether all came back, and a sentence. */
  readonly ended?: { readonly ok: boolean; readonly why: string } | undefined;
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isName = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= NAME_MAX_CHARS;
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isStep = (v: unknown): v is RestoreStep =>
  RESTORE_STEPS.some((s) => s === v);

function parseCounts(v: unknown): RestoreCounts | undefined {
  if (!isRecord(v)) return undefined;
  const { accounts: a, retired: r, repositories: p, projects: j, bytes } = v;
  if (
    !isRecord(a) ||
    !isRecord(r) ||
    !isRecord(p) ||
    !isRecord(j) ||
    !isCount(bytes)
  )
    return undefined;
  const raw = [
    a["made"],
    a["existing"],
    a["leftOut"],
    r["named"],
    r["unnamed"],
    p["of"],
    p["done"],
    p["failed"],
    p["leftOut"],
    j["of"],
    j["done"],
    j["failed"],
  ];
  const n = raw.filter(isCount);
  if (n.length !== raw.length) return undefined;
  const at = (i: number): number => n[i] ?? 0;
  return {
    accounts: { made: at(0), existing: at(1), leftOut: at(2) },
    retired: { named: at(3), unnamed: at(4) },
    repositories: { of: at(5), done: at(6), failed: at(7), leftOut: at(8) },
    projects: { of: at(9), done: at(10), failed: at(11) },
    bytes,
  };
}

function parseRepoState(v: unknown): RestoreRepoState | undefined {
  if (!isRecord(v)) return undefined;
  if (v["state"] === "done") return { state: "done" };
  if (v["state"] === "begun")
    return v["id"] === null || isName(v["id"])
      ? { state: "begun", id: v["id"] }
      : undefined;
  if (v["state"] === "failed" && typeof v["error"] === "string")
    return { state: "failed", error: scrubError(v["error"]) };
  return undefined;
}

function parseFailures(v: unknown): RestoreFailure[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: RestoreFailure[] = [];
  for (const f of v) {
    if (!isRecord(f) || !isName(f["what"]) || typeof f["error"] !== "string")
      return undefined;
    out.push({ what: f["what"], error: scrubError(f["error"]) });
  }
  return out;
}

const isNames = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(isName);

/** What the Container sent, checked, its errors scrubbed and cut; undefined for anything else. */
function parseProgress(v: unknown): RestoreProgressBody | undefined {
  if (!isRecord(v)) return undefined;
  const out: {
    -readonly [K in keyof RestoreProgressBody]: RestoreProgressBody[K];
  } = {};
  const { step, counts, repos, made, later, failed, wasPublic, ended } = v;
  if (step !== undefined) {
    if (!isStep(step)) return undefined;
    out.step = step;
  }
  if (counts !== undefined) {
    const c = parseCounts(counts);
    if (c === undefined) return undefined;
    out.counts = c;
  }
  if (repos !== undefined) {
    if (!isRecord(repos)) return undefined;
    const r: Record<string, RestoreRepoState> = {};
    for (const [name, state] of Object.entries(repos)) {
      const s = parseRepoState(state);
      if (!isName(name) || s === undefined) return undefined;
      r[name] = s;
    }
    out.repos = r;
  }
  if (made !== undefined) {
    if (!isNames(made)) return undefined;
    out.made = made;
  }
  if (later !== undefined) {
    if (
      !isRecord(later) ||
      !isNames(later["leftOut"]) ||
      !Array.isArray(later["grants"]) ||
      !later["grants"].every((g) => isRecord(g) && isName(g["login"]))
    )
      return undefined;
    out.later = {
      leftOut: later["leftOut"],
      grants: later["grants"].map((g: Readonly<Record<string, unknown>>) => ({
        login: String(g["login"]),
        grant: g["grant"] ?? null,
        chosen: g["chosen"] ?? null,
      })),
    };
  }
  if (failed !== undefined) {
    const f = parseFailures(failed);
    if (f === undefined) return undefined;
    out.failed = f;
  }
  if (wasPublic !== undefined) {
    if (!isNames(wasPublic)) return undefined;
    out.wasPublic = wasPublic;
  }
  if (ended !== undefined) {
    if (
      !isRecord(ended) ||
      typeof ended["ok"] !== "boolean" ||
      typeof ended["why"] !== "string"
    )
      return undefined;
    out.ended = { ok: ended["ok"], why: scrubError(ended["why"]) };
  }
  return out;
}

/** A host as the bucket keys it: a DNS name, with an optional port. */
const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/;
/** A backup's folder: `backups/<stamp>-<sha12>`. */
const DIR = /^backups\/[0-9A-Za-z-]{1,40}-[0-9a-f]{12}$/;

/** An administrator's start, checked; undefined for anything else. */
function parseStart(v: unknown): RestoreStartBody | undefined {
  if (!isRecord(v)) return undefined;
  const { host, dir } = v;
  if (host !== undefined && (typeof host !== "string" || !HOST.test(host)))
    return undefined;
  if (dir !== undefined && (typeof dir !== "string" || !DIR.test(dir)))
    return undefined;
  return { host, dir };
}

export type {
  RestoreCounts,
  RestoreFailure,
  RestoreLater,
  RestoreProgressBody,
  RestoreRepoState,
  RestoreResume,
  RestoreRun,
  RestoreSource,
  RestoreStartBody,
  RestoreStarted,
  RestoreStatus,
  RestoreStep,
};
export {
  FAILURES_MAX,
  INSTANCE_RESTORE,
  NO_COUNTS,
  RESTORE_BODY_MAX_BYTES,
  RESTORE_PURPOSE,
  RESTORE_STEPS,
  parseProgress,
  parseStart,
};
