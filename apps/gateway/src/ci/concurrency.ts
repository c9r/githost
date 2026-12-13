// `concurrency:` groups (docs/using/ci.md), enforced in the Repo DO. A group is held by at most one
// running and one pending run or job; groups are per repository and case-insensitive, shared
// by runs and jobs. The runner evaluates the group (it needs the workflow's contexts) and asks:
// a run at registration, a job before it starts. Arriving in a group:
//
//   - a pending one there is replaced: it ends cancelled ("a higher priority waiting request");
//   - with cancel-in-progress, the running one is told to cancel (a run through cancel_requested
//     and the runner's /cancel, a job through its next callback's reply);
//   - the newcomer runs if nobody holds the group, else waits (pending), asking again until the
//     holder finishes. Nothing fans out: the waiting runner's own ask promotes it.
//
// A job in a group its own run holds would wait forever: it is cancelled at once (a deadlock,
// as GitHub says). Rows of finished runs and jobs are dropped when their group is next looked
// at, and a bounded few per watchdog alarm.
//
//   POST /internal/ci/concurrency/<owner>/<name>/(runs|jobs)/<id>   {group?, cancelInProgress?}
//     → {state: running | pending | cancelled}                       Repo 1 + runner ≤ 1 (/cancel)

import type { Env } from "../env";
import { json } from "../env";
import { type DispatchScope, scopeCovers, scopedCi } from "./dispatchtoken";
import { fullName, repoDoName } from "./names";
import type { CiError, CiStore } from "./store";

// Frozen: version 1 of the Repo DO's "ci" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export const CONCURRENCY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ci_concurrency (
    kind TEXT NOT NULL, id INTEGER NOT NULL, run_id INTEGER NOT NULL, grp TEXT NOT NULL, label TEXT NOT NULL,
    state TEXT NOT NULL, cancel INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (kind, id));
  CREATE INDEX IF NOT EXISTS ci_concurrency_grp ON ci_concurrency(grp, state);`;

export const MAX_GROUP = 400;
const SWEEP_BATCH = 200;

type Kind = "run" | "job";
type Row = {
  kind: Kind;
  id: number;
  run_id: number;
  grp: string;
  label: string;
  state: "running" | "pending";
  cancel: number;
};
/** A run the runner should be told to cancel (cancel-in-progress replaced it). */
export type Notify = {
  dispatchId: string;
  runId: number;
};
export type Held = {
  state: "running" | "pending" | "cancelled";
  cancelRuns: Notify[];
};

const err = (status: number, message: string): CiError => ({
  $error: status,
  message,
});

function rowOf(s: CiStore, kind: Kind, id: number): Row | undefined {
  return s.sql
    .exec<Row>(
      "SELECT * FROM ci_concurrency WHERE kind = ? AND id = ?",
      kind,
      id,
    )
    .toArray()[0];
}

/** Has this row's run or job finished (or gone)? */
function finished(s: CiStore, r: Row): boolean {
  const run = s.runRow(r.run_id);
  if (run === undefined || run.status === "completed") return true;
  if (r.kind === "run") return false;
  const j = s.checkRow(r.id);
  return (
    j === undefined || j.status === "completed" || j.attempt !== run.attempt
  );
}

/** The group's live rows, dropping those whose run or job finished. */
function live(s: CiStore, grp: string): Row[] {
  const rows = s.sql
    .exec<Row>("SELECT * FROM ci_concurrency WHERE grp = ?", grp)
    .toArray();
  return rows.filter((r) => {
    if (!finished(s, r)) return true;
    s.sql.exec(
      "DELETE FROM ci_concurrency WHERE kind = ? AND id = ?",
      r.kind,
      r.id,
    );
    return false;
  });
}

const replacedWhy = (label: string) => ({
  title: "Canceled",
  summary: `Canceling since a higher priority waiting request for '${label}' exists`,
});

/** Take a place in `group` for a run (at registration) or a job (before it starts). */
export function acquire(
  s: CiStore,
  kind: Kind,
  id: number,
  runId: number,
  group: string,
  cancelInProgress: boolean,
  now: number,
): Held {
  const label = group.trim();
  const grp = label.toLowerCase();
  if (rowOf(s, kind, id) !== undefined) return poll(s, kind, id, now);
  const rows = live(s, grp);
  if (
    kind === "job" &&
    rows.some((r) => r.kind === "run" && r.run_id === runId)
  ) {
    s.cancelQueued(
      runId,
      id,
      {
        title: "Canceled",
        summary: `Canceling since a deadlock for concurrency group '${label}' was detected between 'top level workflow' and '${s.checkRow(id)?.name ?? "job"}'`,
      },
      now,
    );
    return { state: "cancelled", cancelRuns: [] };
  }
  for (const p of rows.filter((r) => r.state === "pending")) {
    s.sql.exec(
      "DELETE FROM ci_concurrency WHERE kind = ? AND id = ?",
      p.kind,
      p.id,
    );
    s.cancelQueued(
      p.run_id,
      p.kind === "job" ? p.id : undefined,
      replacedWhy(p.label),
      now,
    );
  }
  const holder = rows.find((r) => r.state === "running");
  const cancelRuns: Notify[] = [];
  if (holder !== undefined && cancelInProgress && holder.cancel === 0) {
    s.sql.exec(
      "UPDATE ci_concurrency SET cancel = 1 WHERE kind = ? AND id = ?",
      holder.kind,
      holder.id,
    );
    if (holder.kind === "run") {
      const r = s.runRow(holder.run_id)!;
      s.sql.exec(
        "UPDATE ci_runs SET cancel_requested = 1, updated_at = ? WHERE id = ?",
        now,
        r.id,
      );
      cancelRuns.push({ dispatchId: r.dispatch_id, runId: r.id });
    }
  }
  const state = holder !== undefined ? "pending" : "running";
  s.sql.exec(
    "INSERT INTO ci_concurrency (kind, id, run_id, grp, label, state, cancel, at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
    kind,
    id,
    runId,
    grp,
    label,
    state,
    now,
  );
  return { state, cancelRuns };
}

/** Ask again: still pending, running now (the holder finished), or cancelled. */
export function poll(s: CiStore, kind: Kind, id: number, now: number): Held {
  const row = rowOf(s, kind, id);
  if (row === undefined) return { state: "cancelled", cancelRuns: [] };
  const run = s.runRow(row.run_id);
  if (run === undefined) return { state: "cancelled", cancelRuns: [] };
  s.sql.exec("UPDATE ci_runs SET last_seen = ? WHERE id = ?", now, run.id);
  if (run.cancel_requested === 1 && row.state === "pending") {
    // Cancelled while waiting: nothing ran; end what was queued.
    s.sql.exec(
      "DELETE FROM ci_concurrency WHERE kind = ? AND id = ?",
      kind,
      id,
    );
    s.cancelQueued(run.id, kind === "job" ? id : undefined, undefined, now);
    return { state: "cancelled", cancelRuns: [] };
  }
  if (finished(s, row)) {
    s.sql.exec(
      "DELETE FROM ci_concurrency WHERE kind = ? AND id = ?",
      kind,
      id,
    );
    return { state: "cancelled", cancelRuns: [] };
  }
  if (row.state === "running") return { state: "running", cancelRuns: [] };
  if (live(s, row.grp).some((r) => r.state === "running"))
    return { state: "pending", cancelRuns: [] };
  s.sql.exec(
    "UPDATE ci_concurrency SET state = 'running', at = ? WHERE kind = ? AND id = ?",
    now,
    kind,
    id,
  );
  return { state: "running", cancelRuns: [] };
}

/** A running job a newer one with cancel-in-progress replaced: its callbacks answer cancel. */
export function jobCancelled(s: CiStore, id: number): boolean {
  return (
    s.sql
      .exec(
        "SELECT 1 FROM ci_concurrency WHERE kind = 'job' AND id = ? AND cancel = 1",
        id,
      )
      .toArray().length > 0
  );
}

/** The watchdog's bounded sweep: rows whose run or job finished. */
export function sweepConcurrency(s: CiStore): void {
  s.sql.exec(
    `DELETE FROM ci_concurrency WHERE rowid IN (SELECT g.rowid FROM ci_concurrency g
       LEFT JOIN ci_runs r ON r.id = g.run_id LEFT JOIN ci_checks c ON g.kind = 'job' AND c.id = g.id
       WHERE r.id IS NULL OR r.status = 'completed' OR (g.kind = 'job' AND (c.id IS NULL OR c.status = 'completed'))
       LIMIT ?)`,
    SWEEP_BATCH,
  );
}

/** A run's registration asked for `concurrency`: a new attempt takes a fresh place. */
export function acquireForRun(
  s: CiStore,
  runId: number,
  c: { group: string; cancelInProgress: boolean },
  now: number,
): Held {
  s.sql.exec("DELETE FROM ci_concurrency WHERE kind = 'run' AND id = ?", runId);
  return acquire(s, "run", runId, runId, c.group, c.cancelInProgress, now);
}

/** A repeated registration (a runner retry) asks again rather than taking a second place. */
export function registeredAgain(
  s: CiStore,
  runId: number,
  now: number,
): { concurrency: Held["state"]; cancelRuns: Notify[] } {
  if (rowOf(s, "run", runId) !== undefined)
    return { concurrency: poll(s, "run", runId, now).state, cancelRuns: [] };
  return {
    concurrency:
      s.runRow(runId)?.status === "completed" ? "cancelled" : "running",
    cancelRuns: [],
  };
}

/** The DO op behind the internal route. */
export function concurrencyOp(
  s: CiStore,
  args: Record<string, unknown>,
): Held | CiError {
  const now = Date.now();
  const id = Number(args.id);
  if (args.kind === "runs") {
    if (s.runRow(id) === undefined) return err(404, "workflow run not found");
    return s.storage.transactionSync(() => poll(s, "run", id, now));
  }
  const j = s.checkRow(id);
  if (j === undefined || j.kind !== "job") return err(404, "job not found");
  const run = s.runRow(j.run_id!)!;
  if (j.attempt !== run.attempt) return { state: "cancelled", cancelRuns: [] };
  return s.storage.transactionSync(() =>
    typeof args.group === "string" && rowOf(s, "job", id) === undefined
      ? acquire(
          s,
          "job",
          id,
          run.id,
          args.group,
          args.cancelInProgress === true,
          now,
        )
      : poll(s, "job", id, now),
  );
}

/** Validate a `{group, cancelInProgress}` from the runner; undefined if absent, a string if bad. */
export function parseGroup(
  v: unknown,
): { group: string; cancelInProgress: boolean } | undefined | string {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v))
    return "concurrency must be {group, cancelInProgress}";
  const c = v as Record<string, unknown>;
  if (
    typeof c.group !== "string" ||
    c.group.trim() === "" ||
    c.group.length > MAX_GROUP
  )
    return `concurrency.group must be a string of 1..${MAX_GROUP} characters`;
  if (
    c.cancelInProgress !== undefined &&
    typeof c.cancelInProgress !== "boolean"
  )
    return "concurrency.cancelInProgress must be a boolean";
  return { group: c.group, cancelInProgress: c.cancelInProgress === true };
}

/** Tell the runner about runs cancel-in-progress replaced (best effort; ≤ 1 per group). */
export async function notifyCancels(env: Env, v: unknown): Promise<void> {
  const runs =
    (v as { cancelRuns?: Notify[] | undefined } | null)?.cancelRuns ?? [];
  if (runs.length === 0) return;
  const { cancelRun } = await import("./runner");
  for (const r of runs.slice(0, 1)) await cancelRun(env, r.dispatchId, r.runId);
}

const bad = (status: number, error: string) => json({ error }, status);

/** `POST /internal/ci/concurrency/<owner>/<name>/(runs|jobs)/<id>` (behind x-githost-secret). */
export async function concurrencyInternal(
  req: Request,
  env: Env,
  url: URL,
  scope: DispatchScope,
): Promise<Response> {
  const m =
    /^\/internal\/ci\/concurrency\/([^/]+)\/([^/]+)\/(runs|jobs)\/(\d+)$/.exec(
      url.pathname,
    );
  if (m === null || req.method !== "POST") return bad(404, "not found");
  const [, o, n] = m;
  if (o === undefined || n === undefined) return bad(404, "not found");
  const owner = decodeURIComponent(o);
  const name = decodeURIComponent(n);
  const doName = repoDoName(owner, name);
  if (doName === undefined || !scopeCovers(scope, doName))
    return bad(404, "repository not found");
  const sent = await req.text();
  const text = sent === "" ? "{}" : sent;
  if (text.length > 4096) return bad(413, "body too large");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return bad(400, "body must be JSON");
  }
  const c = parseGroup(Object.keys(body).length > 0 ? body : undefined);
  if (typeof c === "string") return bad(400, c);
  const res = (await scopedCi(env, doName, scope)(
    "concurrency",
    {
      repo: fullName(owner, name),
      kind: m[3],
      id: Number(m[4]),
      ...(c ?? {}),
    },
    m[3] === "runs" ? { run: Number(m[4]) } : { job: Number(m[4]) },
  )) as Held | CiError;
  if ("$error" in res) return bad(res.$error, res.message);
  await notifyCancels(env, res);
  return json({ state: res.state });
}
