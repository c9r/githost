// Check-run annotations: a line of a file a check run has something to say about (GitHub's
// checks API, `output.annotations`). Two writers, one table:
// - the runner, from a job's `::error`, `::warning` and `::notice` workflow commands (crates/runner
//   job.rs), sent with the job's status (POST /internal/ci/jobs/...), already masked;
// - an agent's own check run, through `output.annotations` on POST/PATCH check-runs (≤ 50 per
//   request, appended across updates, as on GitHub).
//
// At most MAX_PER_CHECK are stored per check run; more are counted (ci_checks.ann_dropped), not
// stored, so `output.annotations_count` stays the number the check run reported.
//
// Reads (one Repo DO call each; no subrequest grows with the annotations):
//   GET /repos/{o}/{r}/check-runs/{id}/annotations                    paged, GitHub's shape
//   GET /repos/{o}/{r}/commits/{sha}/check-annotations?path=          ours: a commit's newest
//     check run per name, their annotations together (the PR's Files tab), capped at MAX_FOR_SHA

import type { SqlStorage } from "@cloudflare/workers-types";
import type { CiError } from "./store";

/** Annotations stored per check run; beyond it they are counted, not stored. */
export const MAX_PER_CHECK = 1000;
/** Annotations one request may add (GitHub: 50 per request). */
export const MAX_PER_REQUEST = 50;
/** A commit's annotations answered at most at once (the Files tab). */
export const MAX_FOR_SHA = 500;
const LEVELS = ["notice", "warning", "failure"] as const;
export type Level = (typeof LEVELS)[number];

export type Annotation = {
  path: string;
  start_line: number;
  end_line: number;
  start_column: number | undefined;
  end_column: number | undefined;
  annotation_level: Level;
  title: string | undefined;
  message: string;
  raw_details: string | undefined;
};

export const ANNOTATIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ci_annotations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, check_id INTEGER NOT NULL, path TEXT NOT NULL,
    start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, start_column INTEGER, end_column INTEGER,
    level TEXT NOT NULL, title TEXT, message TEXT NOT NULL, raw_details TEXT);
  CREATE INDEX IF NOT EXISTS ci_annotations_check ON ci_annotations(check_id, id);
`;

// Frozen: version 1 of the Repo DO's "ci" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
/** The columns ci_checks gained for annotations (store.ts ensureSchema adds them once). */
export function migrateAnnotations(sql: SqlStorage): void {
  sql.exec(ANNOTATIONS_SCHEMA);
  try {
    sql.exec(
      "ALTER TABLE ci_checks ADD COLUMN ann_stored INTEGER NOT NULL DEFAULT 0; ALTER TABLE ci_checks ADD COLUMN ann_dropped INTEGER NOT NULL DEFAULT 0;",
    );
  } catch {
    // already there
  }
}

const err = (status: number, message: string): CiError => ({
  $error: status,
  message,
});

/** The end of a runner annotation's message cut at GitHub's 64 KB. */
const CUT_MARK = "… (cut at 65,535 characters)";

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" ? (v.length > max ? v.slice(0, max) : v) : undefined;
const pos = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/**
 * One annotation as GitHub's API takes it, or why not. `strict` (the v3 API) refuses what's
 * wrong; the runner's are clipped instead (a workflow can print anything).
 */
export function annotation(v: unknown, strict: boolean): Annotation | string {
  if (typeof v !== "object" || v === null)
    return "each annotation must be an object";
  const a = v as Record<string, unknown>;
  const path = typeof a.path === "string" ? a.path.replace(/^\.?\/+/, "") : "";
  if (path === "" || path.length > 1024)
    return "annotation path is required (a file in the repository)";
  const start = pos(a.start_line);
  if (start === undefined)
    return "annotation start_line must be a positive integer";
  const end = a.end_line === undefined && !strict ? start : pos(a.end_line);
  if (end === undefined || end < start)
    return "annotation end_line must be an integer at least start_line";
  const level = a.annotation_level;
  if (!(LEVELS as readonly unknown[]).includes(level))
    return `annotation_level must be one of ${LEVELS.join(", ")}`;
  const message =
    typeof a.message === "string" && a.message.length > 0
      ? a.message
      : undefined;
  if (message === undefined) return "annotation message is required";
  if (strict && message.length > 65_535)
    return "annotation message must be at most 64 KB";
  // Columns only on one line (GitHub ignores them otherwise).
  let sc = start === end ? pos(a.start_column) : undefined;
  let ec = start === end ? pos(a.end_column) : undefined;
  if (sc !== undefined && ec !== undefined && ec < sc) [sc, ec] = [ec, sc];
  if (
    strict &&
    ((a.title !== undefined &&
      a.title !== null &&
      typeof a.title !== "string") ||
      (typeof a.title === "string" && a.title.length > 255))
  )
    return "annotation title must be a string of at most 255 characters";
  return {
    path,
    start_line: start,
    end_line: end,
    start_column: sc,
    end_column: ec,
    annotation_level: level as Level,
    title: str(a.title, 255),
    // The runner's (a workflow prints what it likes): cut, and says so; the API's refused above.
    message:
      message.length > 65_535
        ? `${message.slice(0, 65_535 - CUT_MARK.length)}${CUT_MARK}`
        : message,
    raw_details: str(a.raw_details, 65_535),
  };
}

/** The v3 API's `output.annotations`: ≤ MAX_PER_REQUEST, each valid, or a message for 422. */
export function apiAnnotations(v: unknown): Annotation[] | string {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return "output.annotations must be an array";
  if (v.length > MAX_PER_REQUEST)
    return `at most ${MAX_PER_REQUEST} annotations per request; add more with further updates`;
  const out: Annotation[] = [];
  for (const a of v) {
    const one = annotation(a, true);
    if (typeof one === "string") return one;
    out.push(one);
  }
  return out;
}

/** Append to check run `checkId` (inside the caller's transaction): stored up to the cap, the rest counted. */
export function appendAnnotations(
  sql: SqlStorage,
  checkId: number,
  list: Annotation[],
  dropped = 0,
): void {
  if (list.length === 0 && dropped === 0) return;
  const row = sql
    .exec<{ s: number }>(
      "SELECT ann_stored AS s FROM ci_checks WHERE id = ?",
      checkId,
    )
    .toArray()[0];
  if (row === undefined) return;
  const room = Math.max(0, MAX_PER_CHECK - row.s);
  const keep = list.slice(0, room);
  for (const a of keep)
    sql.exec(
      "INSERT INTO ci_annotations (check_id, path, start_line, end_line, start_column, end_column, level, title, message, raw_details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      checkId,
      a.path,
      a.start_line,
      a.end_line,
      a.start_column ?? null,
      a.end_column ?? null,
      a.annotation_level,
      a.title ?? null,
      a.message,
      a.raw_details ?? null,
    );
  const over = list.length - keep.length + Math.max(0, Math.floor(dropped));
  sql.exec(
    "UPDATE ci_checks SET ann_stored = ann_stored + ?, ann_dropped = ann_dropped + ? WHERE id = ?",
    keep.length,
    over,
    checkId,
  );
}

/** The runner's annotations from a job update: clipped, the malformed ones counted as dropped. */
export function runnerAnnotations(v: unknown): {
  list: Annotation[];
  bad: number;
} {
  if (!Array.isArray(v)) return { list: [], bad: 0 };
  const list: Annotation[] = [];
  let bad = 0;
  for (const a of v.slice(0, MAX_PER_REQUEST * 4)) {
    const one = annotation(a, false);
    if (typeof one === "string") bad++;
    else list.push(one);
  }
  return { list, bad: bad + Math.max(0, v.length - MAX_PER_REQUEST * 4) };
}

type Row = {
  id: number;
  check_id: number;
  path: string;
  start_line: number;
  end_line: number;
  start_column: number | null;
  end_column: number | null;
  level: Level;
  title: string | null;
  message: string;
  raw_details: string | null;
};

/** GitHub's annotation object. `blob_href` links the file at the check run's commit. */
export function annotationShape(html: string, sha: string, r: Row) {
  return {
    path: r.path,
    blob_href: `${html}/blob/${sha}/${r.path.split("/").map(encodeURIComponent).join("/")}`,
    start_line: r.start_line,
    start_column: r.start_column,
    end_line: r.end_line,
    end_column: r.end_column,
    annotation_level: r.level,
    title: r.title,
    message: r.message,
    raw_details: r.raw_details,
  };
}

/** A check run's stored annotations, in the order they were made. */
export function listAnnotations(
  sql: SqlStorage,
  html: string,
  checkId: number,
  limit: number,
  offset: number,
) {
  const c = sql
    .exec<{
      head_sha: string;
      ann_stored: number;
      ann_dropped: number;
      expired_at: number | null;
    }>(
      "SELECT head_sha, ann_stored, ann_dropped, expired_at FROM ci_checks WHERE id = ?",
      checkId,
    )
    .toArray()[0];
  if (c === undefined) return err(404, "check run not found");
  // Gone with the log (ci/retention.ts): say so, rather than answer an empty list.
  if (c.expired_at !== null && c.ann_stored + c.ann_dropped > 0)
    return err(
      410,
      `This check run's ${c.ann_stored + c.ann_dropped} annotations expired with its log on ${new Date(c.expired_at).toISOString()}.`,
    );
  const rows = sql
    .exec<Row>(
      "SELECT * FROM ci_annotations WHERE check_id = ? ORDER BY id LIMIT ? OFFSET ?",
      checkId,
      limit,
      offset,
    )
    .toArray();
  return {
    total_count: c.ann_stored,
    annotations: rows.map((r) => annotationShape(html, c.head_sha, r)),
  };
}

/**
 * A commit's annotations (ours, for the PR's Files tab): those of its newest check run per name
 * (a job's current attempt), optionally of one path, by path and line, at most `limit`.
 * `total_count` counts them all (stored); `dropped` is what the check runs counted but didn't store.
 */
export function annotationsForSha(
  sql: SqlStorage,
  html: string,
  sha: string,
  path: string | undefined,
  limit: number,
  offset: number,
) {
  const latest = `c.head_sha = ? AND (
    (c.kind = 'check' AND c.id = (SELECT MAX(d.id) FROM ci_checks d WHERE d.head_sha = c.head_sha AND d.name = c.name AND d.kind = 'check'))
    OR (c.kind = 'job' AND c.attempt = (SELECT attempt FROM ci_runs WHERE id = c.run_id)))`;
  const pathCond = path === undefined ? "" : " AND a.path = ?";
  const args: unknown[] = path === undefined ? [sha] : [sha, path];
  const total = sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ci_annotations a JOIN ci_checks c ON c.id = a.check_id WHERE ${latest}${pathCond}`,
      ...args,
    )
    .one().n;
  const dropped =
    sql
      .exec<{ n: number | null }>(
        `SELECT SUM(c.ann_dropped) AS n FROM ci_checks c WHERE ${latest}`,
        sha,
      )
      .one().n ?? 0;
  const rows = sql
    .exec<
      Row & {
        name: string;
        conclusion: string | null;
        kind: string;
        run_id: number | null;
      }
    >(
      `SELECT a.*, c.name, c.conclusion, c.kind, c.run_id FROM ci_annotations a JOIN ci_checks c ON c.id = a.check_id
       WHERE ${latest}${pathCond} ORDER BY a.path, a.start_line, a.id LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset,
    )
    .toArray();
  return {
    total_count: total,
    dropped,
    annotations: rows.map((r) => ({
      ...annotationShape(html, sha, r),
      check_run: {
        id: r.check_id,
        name: r.name,
        conclusion: r.conclusion,
        html_url:
          r.kind === "job"
            ? `${html}/actions/runs/${r.run_id}/job/${r.check_id}`
            : `${html}/runs/${r.check_id}`,
      },
    })),
  };
}
