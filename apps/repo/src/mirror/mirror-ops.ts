// The mirror (program projects/keys/notebooks/mirror.md): githost's own push of a public repository's
// default branch and v* tags to a remote, from the engine's Container, with a saved key given to the
// mirror that only the key door ever holds.
//
// 1. A push is wanted (the row's due_at) when one of those refs moves (noteRefs, in the write's
//    transaction, DELAY_MS on, so a burst of pushes mirrors once), when the mirror is set up, and when
//    an admin asks.
// 2. packs/mirror starts it as a pack job ("mirror"), one at a time with the repository's others: the
//    refs as they stand, and the key as the keys object gives it to the mirror now. Two calls.
// 3. The engine pushes fast-forwards only (push.rs: a mirror never forces, nor moves a tag); its
//    report comes back by queue as every job's, and its swap records how the push ended (recordPush).
//
// A start that fails is recorded and tried again RETRY_MS on, unless nothing would change by then
// (the key not given, the repository not public).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { MirrorResult } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantFor } from "../git/git-fetch.ts";
import { JOB_DEADLINE_MS, type SwapMessage } from "../packs/jobs.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { objectsOf } from "../packs/plan.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Mirror from "./mirror.ts";
import * as MirrorSql from "./mirror-sql.ts";
import { mirrorKeyOf } from "./mirror-seams.ts";

const HEADS = "refs/heads/";
/** The tags a mirror carries: releases, by the usual name. */
const TAGS = "refs/tags/v";
/** A push's mirror waits this long, so a burst of pushes mirrors once. */
const DELAY_MS = 10_000;
/** A push that couldn't start: tried again after this. */
const RETRY_MS = 15 * 60_000;
/** The most tags one push carries (the engine's MAX_MIRROR_REFS, less the branch). */
const MAX_TAGS = 999;

const HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

/** `github.com/owner/name`, with or without `https://` and `.git`: 422 for anything else. */
function remoteOf(text: unknown): Mirror.Remote {
  const bad = (): never => {
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "remote: host/owner/name, as github.com/octo/repo",
    });
  };
  if (typeof text !== "string") return bad();
  const parts = text
    .trim()
    .replace(/^https:\/\//i, "")
    .replace(/\.git$/i, "")
    .split("/");
  const [host, owner, name] = parts;
  if (
    parts.length !== 3 ||
    host === undefined ||
    owner === undefined ||
    name === undefined ||
    !HOST.test(host.toLowerCase()) ||
    !NAME.test(owner) ||
    !NAME.test(name)
  )
    return bad();
  return { host: host.toLowerCase(), path: owner + "/" + name };
}

/** The refs a push carries, as they stand: the default branch, then v* tags. */
function mirroredRefs(
  sql: SqlStorage,
  defaultBranch: string,
): [string, string][] {
  const head = RefsSql.select(sql, HEADS + defaultBranch);
  const tags = RefsSql.selectMany(sql, {
    prefix: TAGS,
    after: "",
    limit: MAX_TAGS,
  });
  return [
    ...(head === undefined ? [] : [[head.name, head.oid] as [string, string]]),
    ...tags.map((t): [string, string] => [t.name, t.oid]),
  ];
}

/** The commit a job's inputs name: "" or none is none. */
const shaOf = (input: string | undefined): string | null =>
  input === undefined || input === "" ? null : input;

/** A push wanted by `at`, and packs/mirror sent for it. Nothing without a mirror. */
function wantAt(sql: SqlStorage, at: number): void {
  const due = MirrorSql.want(sql, at);
  if (due !== undefined) stepAt(sql, due);
}

function stepAt(sql: SqlStorage, at: number): void {
  QueueSql.ensure<Mirror.MirrorMessage>(
    sql,
    { type: "packs/mirror" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** Refs a write moved: the default branch or a v* tag wants a push, a little later. In its transaction. */
function noteRefs(
  sql: SqlStorage,
  defaultBranch: string,
  moved: readonly string[],
  now: number,
): void {
  if (moved.some((n) => n === HEADS + defaultBranch || n.startsWith(TAGS)))
    wantAt(sql, now + DELAY_MS);
}

/** After a pack job ends: a push that found it running goes now. */
function afterJob(sql: SqlStorage, now: number): void {
  const due = MirrorSql.select(sql)?.dueAt;
  if (due !== undefined && due !== null) stepAt(sql, Math.max(now, due));
}

/** GET /mirror's answer. */
function view(sql: SqlStorage, defaultBranch: string): Mirror.View | null {
  const row = MirrorSql.select(sql);
  if (row === undefined) return null;
  const running = PacksSql.selectRunningKind(sql) === "mirror";
  return {
    remote: row.remote,
    key: { name: row.keyName },
    refs: [HEADS + defaultBranch, TAGS + "*"],
    setBy: row.setBy,
    setAt: row.setAt,
    lastPush: row.lastPush,
    pending: row.dueAt !== null || running,
  };
}

/**
 * PUT /mirror: set up by `setBy`, a person, who must be the one who gave the key to the mirror: one act,
 * "mirror this repository to that remote with my key". A key given to the mirror goes to a host, not a
 * remote, so another admin pointing it elsewhere would write with someone's key where they never said;
 * so only its giver says where it goes, and each push checks its giver still is (start). 409 for a repository that isn't public (v1: a mirror publishes,
 * so it publishes only what's public already); 422 when the key isn't given to the mirror, or doesn't go
 * to the remote's host; 403 not-giver for anyone but its giver. One call.
 */
async function put(
  context: Repo.Context,
  body: { readonly [K in keyof Mirror.PutBody]: unknown },
  setBy: number,
): Promise<{ readonly view: Mirror.View; readonly created: boolean }> {
  const remote = remoteOf(body.remote);
  const name = body.key;
  if (typeof name !== "string" || name === "")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "key: the name of a saved key given to the mirror",
    });
  if (context.entity.visibility !== "public")
    throw new HttpError({
      status: 409,
      type: "not-public",
      message: "Only a public repository is mirrored: a mirror publishes it",
    });
  const given = await mirrorKeyOf(context, name);
  if (
    given === null ||
    !given.key.hosts.some((h) => h.toLowerCase() === remote.host)
  )
    throw new HttpError({
      status: 422,
      type: "key-not-given",
      message:
        given === null
          ? `Give the key ${name} to the mirror first`
          : `The key ${name} doesn't go to ${remote.host}`,
    });
  if (given.givenBy !== setBy)
    throw new HttpError({
      status: 403,
      type: "not-giver",
      message: `Only whoever gave the key ${name} to the mirror sets where it pushes`,
    });
  const now = Date.now();
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const created = MirrorSql.put(sql, remote, name, setBy, now);
    wantAt(sql, now);
    const v = view(sql, context.entity.defaultBranch);
    if (v === null) throw new Error("mirror: not kept");
    return { view: v, created };
  });
}

/** DELETE /mirror: 404 when there was none. A push running ends as it would, recorded nowhere. */
function remove(context: Repo.Context): void {
  if (!context.storage.transactionSync(() => MirrorSql.remove(context.sql)))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "This repository has no mirror",
    });
}

/** POST /mirror/push: a push now. */
function pushNow(context: Repo.Context): Mirror.View {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    wantAt(sql, Date.now());
    const v = view(sql, context.entity.defaultBranch);
    if (v === null)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "This repository has no mirror",
      });
    return v;
  });
}

/** A push that ended without going: recorded, and tried again later when that could change it. */
function failed(
  sql: SqlStorage,
  sha: string | null,
  error: string,
  now: number,
  again: boolean,
): void {
  MirrorSql.recordPush(sql, {
    at: now,
    sha,
    ok: false,
    bytes: null,
    ms: null,
    error,
    refs: [],
  });
  if (again) wantAt(sql, now + RETRY_MS);
}

/**
 * packs/mirror: start the push as a Container job. Nothing due yet, or another pack job running (its
 * end sends this again): nothing. Never throws.
 */
async function start(context: Repo.Context): Promise<void> {
  const { sql, entity } = context;
  const now = Date.now();
  const started = context.storage.transactionSync(() => {
    const row = MirrorSql.select(sql);
    if (row?.dueAt === undefined || row.dueAt === null) return undefined;
    if (row.dueAt > now) {
      stepAt(sql, row.dueAt);
      return undefined;
    }
    if (entity.state !== "live" || PacksSql.selectJobRunning(sql))
      return undefined;
    MirrorSql.clearDue(sql);
    if (entity.visibility !== "public") {
      failed(
        sql,
        null,
        "the repository isn't public, so it isn't mirrored",
        now,
        false,
      );
      return undefined;
    }
    const refs = mirroredRefs(sql, entity.defaultBranch);
    if (refs.length === 0) return undefined;
    const job: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: "mirror",
      // The default branch's commit it pushes, which its swap records.
      inputs: [refs[0]?.[0] === HEADS + entity.defaultBranch ? refs[0][1] : ""],
      outputKey: null,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, job);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: job.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: job.deadline },
    );
    return { job, row, refs, packs: PacksSql.select(sql) };
  });
  if (started === undefined) return;
  const { job, row, refs, packs } = started;
  const sha = shaOf(job.inputs[0]);
  let again = true;
  try {
    const given = await mirrorKeyOf(context, row.keyName);
    if (given === null) {
      again = false;
      throw new Error(`the key ${row.keyName} isn't given to the mirror`);
    }
    // Given again since by someone else: theirs goes only where they say, so its giver sets it up again.
    if (given.givenBy !== row.setBy) {
      again = false;
      throw new Error(
        `the key ${row.keyName} was given to the mirror by someone else since: they set the mirror up again`,
      );
    }
    const { key } = given;
    await context.ports.engine.startJob({
      ...(await grantFor(context, "job", null, packs)),
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: job.jobId,
      job: {
        kind: "mirror",
        repoId: entity.repoId,
        remote: row.remote,
        refs,
        key,
      },
    });
  } catch (error) {
    const reason =
      "not started: " +
      (error instanceof Error ? error.message : String(error));
    console.warn(`mirror: r${String(entity.repoId)} ${reason}`);
    context.storage.transactionSync(() => {
      const t = Date.now();
      PacksSql.endJob(sql, job.jobId, "refused", reason);
      failed(sql, sha, reason, t, again);
    });
  }
}

/** The engine's answer for a push (push.rs), read with care: 400 for anything else. */
function resultOf(v: Record<string, unknown>): MirrorResult {
  const bad = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  const n = (x: unknown): number =>
    typeof x === "number" && Number.isSafeInteger(x) && x >= 0
      ? x
      : bad("a mirror's report counts its bytes and ms");
  const s = (x: unknown): string =>
    typeof x === "string" ? x : bad("a mirror's report names its refs");
  const record = (x: unknown): Record<string, unknown> =>
    typeof x === "object" && x !== null && !Array.isArray(x)
      ? (x as Record<string, unknown>)
      : bad("a mirror's report lists objects");
  if (!Array.isArray(v.refs)) return bad("a mirror's report lists its refs");
  const refs = v.refs.map((x: unknown) => {
    const r = record(x);
    return {
      ref: s(r.ref),
      old: s(r.old),
      new: s(r.new),
      ok: r.ok === true,
      message: typeof r.message === "string" ? r.message : "",
    };
  });
  return {
    refs,
    ...(typeof v.unpack === "string" ? { unpack: v.unpack } : {}),
    ...(v.upToDate === true ? { upToDate: true } : {}),
    bytes: n(v.bytes),
    ms: n(v.ms),
  };
}

/** A mirror job's swap: how its push ended. In the swap's transaction. */
function swapMirror(
  sql: SqlStorage,
  job: PacksSql.JobVal,
  value: MirrorResult,
  now: number,
): void {
  const bad = value.refs.filter((r) => !r.ok);
  MirrorSql.recordPush(sql, {
    at: now,
    sha: shaOf(job.inputs[0]),
    ok: bad.length === 0,
    bytes: value.bytes,
    ms: value.ms,
    error:
      bad.length > 0
        ? bad.map((r) => `${r.ref}: ${r.message}`).join("; ")
        : null,
    refs: value.refs,
  });
  PacksSql.endJob(sql, job.jobId, "swapped", null);
}

/** A mirror job refused (no report by its deadline, or the engine's failure): tried again later. */
function refused(
  sql: SqlStorage,
  job: PacksSql.JobVal,
  reason: string,
  now: number,
): void {
  failed(sql, shaOf(job.inputs[0]), reason, now, true);
}

export {
  afterJob,
  resultOf,
  DELAY_MS,
  noteRefs,
  pushNow,
  put,
  refused,
  remoteOf,
  remove,
  RETRY_MS,
  start,
  swapMirror,
  view,
};
