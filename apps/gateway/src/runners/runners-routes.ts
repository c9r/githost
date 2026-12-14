// Registering runners (program projects/runner/notebooks/server.md): a person's under
// `/user/runners`, an org's (its owners) under `/orgs/:org/runners`. The credential is shown once,
// at registration. Each route: the caller's verify, the owner's Account DO (and for an org, its
// owner view, from ownerOf), and at most one RunnerQueue call: ≤ 4 subrequests.
import { ownerOf } from "../api/agents";
import { iso } from "../api/shapes";
import {
  ghBody,
  ghFail,
  ghJson,
  noContent,
  type Route,
  type V3Ctx,
} from "../api/v3";
import { runnerQueueStub, accountStub } from "../env";
import type { QueueSession, RunnerRow } from "./runners";
import {
  DEFAULT_CAPACITY,
  MAX_CAPACITY,
  RUNNER_KINDS,
  type RunnerKind,
} from "./runners";
import type { RunnerInfo, StoredJob } from "./runner-queue-sql";

function runnerOut(r: RunnerRow, owner: string) {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    capacity: r.capacity,
    owner,
    created_at: iso(r.createdAt),
    created_by: r.createdBy,
    last_used_at: iso(r.lastUsedAt),
  };
}

const sessionOut = (s: QueueSession) => ({
  id: s.id,
  agent: s.agent,
  state: s.state,
  since: iso(s.since),
  native_id: s.nativeId,
  ...(s.why !== null ? { why: s.why } : {}),
});

const jobOut = (j: StoredJob) => ({
  id: j.id,
  kind: j.kind,
  agent: j.agent,
  session: j.session,
  state: j.state,
  tries: j.tries,
  created_at: iso(j.createdAt),
  done_at: iso(j.doneAt),
  result: j.result,
});

function capacityOf(v: unknown): number {
  if (v === undefined) return DEFAULT_CAPACITY;
  return typeof v === "number" &&
    Number.isInteger(v) &&
    v >= 1 &&
    v <= MAX_CAPACITY
    ? v
    : ghFail(422, `capacity must be a whole number from 1 to ${MAX_CAPACITY}`);
}

/** A control character (below U+0020) anywhere in `v`. */
function hasControl(v: string): boolean {
  for (let i = 0; i < v.length; i++) if (v.charCodeAt(i) < 0x20) return true;
  return false;
}

function nameOf(v: unknown): string {
  return typeof v === "string" &&
    v.trim() !== "" &&
    v.length <= 100 &&
    !hasControl(v)
    ? v.trim()
    : ghFail(422, "name is required: 1 to 100 characters");
}

function kindOf(v: unknown): RunnerKind {
  if (v === undefined) return "local";
  return (RUNNER_KINDS as readonly unknown[]).includes(v)
    ? (v as RunnerKind)
    : ghFail(422, `kind must be one of ${RUNNER_KINDS.join(", ")}`);
}

const runnerId = (c: V3Ctx): string => {
  const id = c.params.runner_id ?? "";
  return /^[0-9a-f]{16}$/.test(id) ? id : ghFail(404, "Not Found");
};

async function register(c: V3Ctx): Promise<Response> {
  const owner = await ownerOf(c, true);
  const b = await ghBody(c.req);
  const name = nameOf(b.name);
  const kind = kindOf(b.kind);
  const capacity = capacityOf(b.capacity);
  const out = await accountStub(c.env, owner).addRunner({
    name,
    kind,
    capacity,
    by: c.subject.login,
  });
  if (out === null) return ghFail(403, "this account can't register runners");
  if (out === "full")
    return ghFail(422, "this account has as many runners as it may (100)");
  const init: Omit<RunnerInfo, "revokedAt" | "seenAt" | "diskFree"> = {
    id: out.row.id,
    owner: out.owner.login,
    ownerId: out.owner.id,
    ownerType: out.owner.type,
    name,
    kind,
    capacity,
    createdAt: out.row.createdAt,
  };
  await runnerQueueStub(c.env, out.row.id).init(init);
  return ghJson(
    { ...runnerOut(out.row, out.owner.login), token: out.token },
    201,
  );
}

async function list(c: V3Ctx): Promise<Response> {
  const owner = await ownerOf(c, false);
  const rows = await accountStub(c.env, owner).runners();
  return ghJson({
    total_count: rows.length,
    runners: rows.map((r) => runnerOut(r, owner.login)),
  });
}

/** Jobs one runner's view shows, newest first (of up to MAX_OPEN_JOBS open and the done ones kept). */
const RUNNER_JOBS_SHOWN = 20;

async function show(c: V3Ctx): Promise<Response> {
  const owner = await ownerOf(c, false);
  const id = runnerId(c);
  const r = await accountStub(c.env, owner).runner(id);
  if (r === null) return ghFail(404, "Not Found");
  // The newest RUNNER_JOBS_SHOWN, and one more that only says there are more (`jobs_truncated`).
  const v = await runnerQueueStub(c.env, id).view(RUNNER_JOBS_SHOWN + 1);
  return ghJson({
    ...runnerOut(r, owner.login),
    seen_at: iso(v?.runner.seenAt ?? null),
    disk_free: v?.runner.diskFree ?? null,
    sessions: (v?.sessions ?? []).map(sessionOut),
    folders: (v?.folders ?? []).map((f) => ({
      agent: f.agent,
      bytes: f.bytes,
      at: iso(f.at),
    })),
    jobs: (v?.jobs ?? []).slice(0, RUNNER_JOBS_SHOWN).map(jobOut),
    jobs_truncated: (v?.jobs.length ?? 0) > RUNNER_JOBS_SHOWN,
    // Done jobs at or before this may be gone (docs/selfhost/retention.md); null while none has.
    jobs_pruned_before: iso(v?.jobsPrunedBefore ?? null),
  });
}

async function update(c: V3Ctx): Promise<Response> {
  const owner = await ownerOf(c, true);
  const id = runnerId(c);
  const b = await ghBody(c.req);
  const capacity = capacityOf(b.capacity);
  if (!(await accountStub(c.env, owner).setRunnerCapacity(id, capacity)))
    return ghFail(404, "Not Found");
  await runnerQueueStub(c.env, id).setCapacity(capacity);
  const r = await accountStub(c.env, owner).runner(id);
  return r === null
    ? ghFail(404, "Not Found")
    : ghJson(runnerOut(r, owner.login));
}

async function remove(c: V3Ctx): Promise<Response> {
  const owner = await ownerOf(c, true);
  const id = runnerId(c);
  if (!(await accountStub(c.env, owner).removeRunner(id)))
    return ghFail(404, "Not Found");
  await runnerQueueStub(c.env, id).revoke();
  return noContent();
}

const both = (
  method: Route["method"],
  path: string,
  handler: (c: V3Ctx) => Promise<Response>,
): Route[] => [
  { method, pattern: `/user/runners${path}`, action: "user", handler },
  { method, pattern: `/orgs/:org/runners${path}`, action: "user", handler },
];

export const routes: Route[] = [
  ...both("GET", "", list),
  ...both("POST", "", register),
  ...both("GET", "/:runner_id", show),
  ...both("PATCH", "/:runner_id", update),
  ...both("DELETE", "/:runner_id", remove),
];
