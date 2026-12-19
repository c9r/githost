// The imports aspect's work in RepoDomain. The Domain owns each import's R2 multipart upload from
// its start until it completes or expires; the bytes go to R2 by presigned URL, or through
// RepoService, never through here. Every route takes S(api, imports) on the caller's seal, and
// write (can()).
//
// - start: write and a declared size, reserved at the payer's Tenant; then the upload created and
//   its row and expiry written in one transaction. ≤ 3 subrequests: can()'s reach, the
//   reservation, R2's create.
// - url, part: write and an open import; a part's presigned PUT, its exact length signed (local
//   crypto), or where RepoService puts it and how long it is. ≤ 1 (can()'s reach).
// - finish: write, the upload completed, and the receive opened and granted as a push's start
//   does, on the import's own reservation the first time and a new one after. ≤ 3: can()'s reach,
//   R2's complete, a reservation.
// - commit: the updates (as asked, or the bundle's own refs at their current values) each
//   authorized as a push's are, then the receive's commit (git-receive.ts applyReceive): one
//   transaction, refs applied all or nothing. ≤ 1 (can()'s reach).
//
// Interleaving: start, finish and commit await can() and R2; the import's row is read again after
// each await that matters (finish takes it after completing, so an expiry meanwhile is seen).
import type { R2MultipartUpload } from "@cloudflare/workers-types";
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { directR2, presignPart } from "@githost/lib/presign";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type {
  Command as EngineCommand,
  ImportRequest,
} from "@githost/engine/contract";
import { opened, type RefReport, type Report } from "../git/git.ts";
import { storageKey, readPrefixes } from "../git/git-fetch.ts";
import {
  applyReceive,
  leakedSent,
  MAX_REF_UPDATES,
  refCheck,
  REVIEWS_NOT_YET,
  roleOnce,
} from "../git/git-receive.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as Protection from "../protection/protection.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import { engineScopes, type PathScope } from "../repo/path-gate.ts";
import { mostSpecific, normalizePattern } from "../repo/patterns.ts";
import { can, subjectOf } from "../repo/can.ts";
import { mintPacksGrant } from "../repo/mint.ts";
import * as ReleasesActor from "../releases/releases-actor.ts";
import type * as Repo from "../repo/repo.ts";
import { isRefName, ZERO_OID } from "../refs/refs.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as ImportsActor from "./imports-actor.ts";
import * as ImportsSql from "./imports-sql.ts";
import {
  API_IMPORTS,
  IMPORT_UPLOAD_MS,
  MAX_IMPORT_BYTES,
  importKey,
  importObject,
  importWindowMs,
  MAX_OPEN_IMPORTS,
  TOO_MANY_IMPORT_UPDATES,
  PART,
  PART_URL_SECONDS,
  partLength,
  partsOf,
  type Asked,
  type ImportCommit,
  type ImportFinish,
  type ImportFinished,
  type ImportResult,
  type ImportStarted,
  type PartTarget,
  type PartUrl,
} from "./imports.ts";
import { overLimit } from "../repo/over-limit.ts";

const NOTHING = "nothing to update: give updates, or upload a bundle with refs";

const unknown = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "unknown import",
  });
};

/** api's claim, and write. */
async function writer(access: Repo.ContextAccess): Promise<void> {
  requireService(opened(access), API_IMPORTS);
  await can(access, "contents:write");
}

/** The settle that releases an import's reservation: once, by the import's id. */
const releaseHold = (context: Repo.Context, id: string, hold: string): void => {
  PacksActor.enqueueSettleOf(context.sql, "import:" + id, hold, 0);
};

async function start(
  access: Repo.ContextAccess,
  size: number,
): Promise<ImportStarted> {
  await writer(access);
  const { context } = access;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_IMPORT_BYTES)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `size: the upload's bytes, 1..${String(MAX_IMPORT_BYTES)}`,
    });
  // A repository holds a few open imports. Counted before the upload starts and again in the
  // transaction that records it, since starts interleave at the awaits between.
  const full = (): boolean =>
    ImportsSql.countOpen(context.sql) >= MAX_OPEN_IMPORTS;
  const tooMany = (): HttpError =>
    new HttpError({
      status: 409,
      type: "too-many-imports",
      message: `a repository has at most ${String(MAX_OPEN_IMPORTS)} imports open`,
    });
  if (full()) throw tooMany();
  // The declared size counts against the payer's storage from now until the import goes: what
  // its parts may put in R2 is exactly that, so an abandoned upload is counted until it's removed.
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: size,
    use: "push",
  });
  if (!held.ok) throw overLimit(held);
  const id = crypto.randomUUID();
  const objectKey = importKey(
    importObject(storageKey(context.entity.repoId), id),
  );
  let upload: R2MultipartUpload;
  try {
    upload = await context.env.packs.createMultipartUpload(objectKey);
  } catch (error) {
    context.storage.transactionSync(() =>
      releaseHold(context, id, held.reservationId),
    );
    throw error;
  }
  const until = Date.now() + IMPORT_UPLOAD_MS;
  const recorded = context.storage.transactionSync(() => {
    if (full()) return false;
    ImportsSql.insert(context.sql, {
      importId: id,
      uploadId: upload.uploadId,
      objectKey,
      until,
      declared: size,
      hold: held.reservationId,
    });
    QueueSql.enqueue<ImportsActor.Message>(
      context.sql,
      { type: "imports/expire", id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: until },
    );
    return true;
  });
  if (!recorded) {
    context.storage.transactionSync(() =>
      releaseHold(context, id, held.reservationId),
    );
    await upload.abort().catch(() => {});
    throw tooMany();
  }
  return {
    id,
    size,
    partSize: PART,
    parts: partsOf(size),
    direct: directR2(context.env) !== undefined,
  };
}

/** The open import `id`, for a writer. */
async function openImport(
  access: Repo.ContextAccess,
  id: string,
): Promise<ImportsSql.ImportRow> {
  await writer(access);
  return ImportsSql.select(access.context.sql, id) ?? unknown();
}

/** Part `n`'s exact length in the import: its declared size makes the parts. */
function lengthOf(row: ImportsSql.ImportRow, n: number): number {
  if (row.declared === null)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "this import was started without its size: start it again",
    });
  if (n > partsOf(row.declared))
    throw new HttpError({
      status: 400,
      type: "validation",
      message: `this import has ${String(partsOf(row.declared))} parts`,
    });
  return partLength(row.declared, n);
}

async function partUrl(
  access: Repo.ContextAccess,
  id: string,
  part: number,
): Promise<PartUrl> {
  const row = await openImport(access, id);
  const bytes = lengthOf(row, part);
  const r2 = directR2(access.context.env);
  if (r2 === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "this host takes parts through PUT on this path",
    });
  const at = new Date();
  return {
    partNumber: part,
    method: "PUT",
    bytes,
    url: await presignPart(
      r2,
      row.objectKey,
      row.uploadId,
      part,
      bytes,
      at,
      PART_URL_SECONDS,
    ),
    expires: new Date(at.getTime() + PART_URL_SECONDS * 1000).toISOString(),
  };
}

async function partTarget(
  access: Repo.ContextAccess,
  id: string,
  part: number,
): Promise<PartTarget> {
  const row = await openImport(access, id);
  return {
    key: row.objectKey,
    uploadId: row.uploadId,
    bytes: lengthOf(row, part),
  };
}

async function finish(
  access: Repo.ContextAccess,
  id: string,
  req: ImportFinish,
): Promise<ImportFinished> {
  requireService(opened(access), API_IMPORTS);
  const { paths } = await can(access, "contents:write");
  const row = ImportsSql.select(access.context.sql, id) ?? unknown();
  const { context } = access;
  if (
    req.tips.length > MAX_REF_UPDATES ||
    (req.asked?.length ?? 0) > MAX_REF_UPDATES
  )
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: TOO_MANY_IMPORT_UPDATES,
    });
  // The upload completes once; a later complete (after a refusal or a failure) takes the object as
  // it stands. The row stays until a commit applies it or `until` passes, so nothing here loses it.
  let size = row.size;
  if (size === null) {
    try {
      size = (
        await context.env.packs
          .resumeMultipartUpload(row.objectKey, row.uploadId)
          .complete([...req.parts])
      ).size;
    } catch (error) {
      throw new HttpError({
        status: 400,
        type: "validation",
        message:
          "the parts don't complete the upload: " +
          (error instanceof Error ? error.message : String(error)),
      });
    }
    ImportsSql.completed(context.sql, id, size);
  }
  // The first complete's receive takes the import's own reservation, made for its size at the
  // start. One after it (its receive refused, failed or gone) reserves again: that receive's end
  // released the first.
  const repo = context.entity;
  const hold = ImportsSql.select(context.sql, id)?.hold ?? null;
  const held =
    hold !== null
      ? { ok: true as const, reservationId: hold }
      : await context.ports.tenant.reserve(repo.tenantId, {
          repoId: repo.repoId,
          bytes: size,
          use: "push",
        });
  if (!held.ok) throw overLimit(held);
  const now = Date.now();
  const receive = crypto.randomUUID();
  const prefix = storageKey(repo.repoId);
  const key = `${prefix}/${String(now)}-${crypto.randomUUID()}.pack`;
  const exp = now + importWindowMs(size);
  const packs = context.storage.transactionSync(() => {
    const listed = PacksSql.select(context.sql);
    // A complete still open for it (its engine failed, its caller went, or it runs beside this
    // one) gives way to this one: its commit then finds its receive gone, and applies nothing.
    // Read here, after the reserve, so two completes at once can't both miss each other.
    const open = ImportsSql.select(context.sql, id)?.receive ?? null;
    const stale =
      open === null ? undefined : PacksSql.takeReceive(context.sql, open);
    if (stale !== undefined)
      PacksActor.expireReceive(context, stale, "import completed again", now);
    ImportsSql.setReceive(context.sql, id, receive);
    ImportsSql.takeHold(context.sql, id);
    PacksSql.insertReceive(context.sql, {
      id: receive,
      packKey: key,
      reservation: held.reservationId,
      exp,
      sealHash: access.sealHash ?? null,
      startedAt: now,
      listed: listed.map((p) => p.key),
    });
    QueueSql.enqueue<PacksActor.ReceiveExpireMessage>(
      context.sql,
      { type: "packs/receive-expire", id: receive },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: exp },
    );
    return listed;
  });
  const checks = importChecks(context, req.asked, paths);
  const keys = packs.map((p) => p.key);
  const scope = {
    read: readPrefixes(keys, prefix),
    keys,
    // The reclaim list's keys: the engine retires those not listed live, and revives a live one
    // (a pack put back, reclaim-ops putBack).
    forget: PacksSql.selectForget(context.sql),
  };
  const grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
    purpose: "push",
    for: subjectOf(access).accountId,
    repo: prefix,
    write: prefix,
    scope,
    // A call's grant (10 minutes; the engine checks it once, when the call opens): only the
    // receive's exp follows the import's window.
    rid: crypto.randomUUID(),
  });
  return {
    receive,
    engine: {
      grant,
      scope,
      objects: packs.reduce((n, p) => n + p.objects, 0),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      object: importObject(prefix, id),
      key,
      tips: [...req.tips],
      ...checks,
    },
  };
}

/** The most current values a bundle's import sends the engine (importChecks). */
const CURRENT_REFS = 10_000;

/**
 * What the engine needs for the checks a push gets (receive-pack's protect and path grants): the
 * updates with their olds resolved now, or for a bundle's own refs the current values they may
 * move (every ref's for a path-limited writer, else those under a protection rule, at most
 * CURRENT_REFS; a protected ref past it goes unchecked, so commit refuses it), the default branch,
 * and the writer's scopes.
 */
function importChecks(
  context: Repo.Context,
  asked: readonly Asked[] | null,
  paths: { readonly limited: boolean; readonly scopes: readonly PathScope[] },
): Pick<ImportRequest, "updates" | "current" | "head" | "pathGrant"> {
  const { sql } = context;
  const headRef = "refs/heads/" + context.entity.defaultBranch;
  const headOid = RefsSql.select(sql, headRef)?.oid;
  const rules = ProtectionSql.list(sql).map(Protection.summary);
  return {
    updates:
      asked?.map((u): [string, string, string] => [
        u.ref,
        u.old ?? RefsSql.select(sql, u.ref)?.oid ?? ZERO_OID,
        u.new,
      ]) ?? null,
    current:
      asked !== null || (!paths.limited && rules.length === 0)
        ? []
        : RefsSql.selectMany(sql, {
            prefix: "",
            after: "",
            limit: CURRENT_REFS,
          })
            .filter(
              (r) =>
                paths.limited ||
                mostSpecific(normalizePattern(r.name), rules) !== null,
            )
            .map((r): [string, string] => [r.name, r.oid]),
    head: headOid === undefined ? null : { ref: headRef, oid: headOid },
    pathGrant: engineScopes(paths.scopes),
  };
}

async function commit(
  access: Repo.ContextAccess,
  id: string,
  req: ImportCommit,
): Promise<{ results: ImportResult[]; unpack: string; done: boolean }> {
  requireService(opened(access), API_IMPORTS);
  const once = roleOnce(access);
  const answer = await can(once, "contents:write");
  const { paths, role } = answer;
  const { sql } = access.context;
  const sent = new Map(req.current);
  const wanted: EngineCommand[] = (
    req.asked ?? req.refs.map((r) => ({ ref: r.ref, old: null, new: r.oid }))
  ).map((u) => ({
    ref: u.ref,
    old:
      u.old ?? sent.get(u.ref) ?? RefsSql.select(sql, u.ref)?.oid ?? ZERO_OID,
    new: u.new,
  }));
  const refused: RefReport[] = [];
  const allowed: EngineCommand[] = [];
  const bypass: string[] = [];
  const seen = new Set<string>();
  // Past the cap nothing is checked: every check is work the cap exists to bound.
  const over = wanted.length > MAX_REF_UPDATES;
  if (over)
    for (const c of wanted)
      refused.push({ ref: c.ref, error: TOO_MANY_IMPORT_UPDATES });
  for (const c of over ? [] : wanted) {
    const checked = !isRefName(c.ref)
      ? { error: "funny refname" }
      : seen.has(c.ref)
        ? { error: "duplicate ref" }
        : c.ref.startsWith("refs/for/")
          ? { error: REVIEWS_NOT_YET }
          : await refCheck(once, c);
    seen.add(c.ref);
    if ("error" in checked) refused.push({ ref: c.ref, error: checked.error });
    else {
      allowed.push(c);
      if (checked.bypass) bypass.push(c.ref);
    }
  }
  if (wanted.length === 0) refused.push({ ref: "", error: NOTHING });
  // All or nothing: a refusal refuses the rest, and the receive ends with nothing applied (its
  // pack goes to collection), as a push's atomic start does before the engine.
  const all = refused.length === 0;
  const told = await leakedSent(access, req.outcome);
  const report: Report = applyReceive(
    access,
    {
      id: req.receive,
      atomic: true,
      commands: all ? allowed : [],
      refused: all
        ? refused
        : [
            ...refused,
            ...allowed.map((c) => ({
              ref: c.ref,
              error: "atomic push failed",
            })),
          ],
      bypass,
      scopes: paths.scopes,
      admin: role === "admin",
      act: answer.act,
      choosesDefault: RefsOps.mayChoose(answer),
      outcome: req.outcome,
      // An import brings history into a repository before it has hooks: nothing judges it.
      hooks: null,
      session: null,
      // An import's refs/for refs are refused at its start (G-89): nothing proposes.
      propose: { title: null, description: null, topic: null },
      repoPath: null,
      staged: false,
    },
    told,
  );
  const by = new Map(
    report.refs.map((r) => [r.ref, "error" in r ? r.error : null]),
  );
  const results: ImportResult[] = wanted.map((c) => ({
    ref: c.ref,
    old: c.old,
    new: c.new,
    error: by.get(c.ref) ?? null,
  }));
  if (wanted.length === 0)
    results.push({ ref: "", old: ZERO_OID, new: ZERO_OID, error: NOTHING });
  // Applied: the import is done, and its object goes. RepoService deletes it at once; the queued
  // delete (releases/delete-objects, which retries) is its owner if that delete fails, since the
  // row, and with it imports/expire's hold on the object, is gone. Anything less leaves it to
  // complete again (other updates, a freed quota) until it expires.
  const done = report.unpack === "ok" && results.every((r) => r.error === null);
  access.context.storage.transactionSync(() => {
    if (!done) {
      ImportsSql.clearReceive(access.context.sql, id, req.receive);
      return;
    }
    const row = ImportsSql.take(access.context.sql, id);
    if (row !== undefined)
      ReleasesActor.enqueueDelete(access.context, [row.objectKey], Date.now());
  });
  return { results, unpack: report.unpack, done };
}

/**
 * imports/expire: an import not applied by its expiry goes. Its upload is aborted, or its object,
 * completed but never applied, deleted.
 */
async function expire(context: Repo.Context, id: string): Promise<void> {
  const row = context.storage.transactionSync(() => {
    const taken = ImportsSql.take(context.sql, id);
    if (taken?.hold != null) releaseHold(context, id, taken.hold);
    return taken;
  });
  if (row === undefined) return;
  try {
    if (row.size !== null) await context.env.packs.delete(row.objectKey);
    else
      await context.env.packs
        .resumeMultipartUpload(row.objectKey, row.uploadId)
        .abort();
  } catch (error) {
    // Already gone (R2's own rule for unfinished uploads): nothing left to abort.
    console.error(
      "imports/expire: abort failed:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * A purge's part: every open import ended as its expiry would end it (its upload aborted, or its
 * object deleted), since the Domain's wipe takes their imports/expire messages with it and their
 * objects live outside the packs the purge deletes (tmp/imports/). The open-import cap bounds them,
 * so this is at most MAX_OPEN_IMPORTS R2 calls.
 */
async function purgeAll(context: Repo.Context): Promise<void> {
  for (const id of ImportsSql.selectIds(context.sql, MAX_OPEN_IMPORTS))
    await expire(context, id);
}

export { commit, expire, finish, partTarget, partUrl, purgeAll, start };
