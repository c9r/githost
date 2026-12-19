// The restore's ops (design/export-restore.md, "Restore: the plan"): an export's manifest, rows and
// objects staged into an empty repository, then committed in one transaction. Every route is the
// repository's admins' (members:admin) on api's S(api, export), as the export's are.
//
// - start: the manifest checked (B-6), and the staging made; an earlier restore's staging it
//   replaces has its open uploads aborted. At most MAX_OPEN_UPLOADS subrequests.
// - rows: a page staged with its ids rewritten (B-7); a `people` page resolves its logins here in
//   one directory batch.
// - objects: an upload started (one R2 call) or completed (one), or a whole object recorded; RepoService
//   carries the bytes (B-8..B-10). A restore holds at most MAX_OPEN_UPLOADS open.
// - commit: the bytes reserved at the payer (one Tenant call), then one transaction, then the
//   uploads never completed aborted (at most MAX_OPEN_UPLOADS).
// - drop, and export/restore-expire: the staging goes, its open uploads aborted (at most
//   MAX_OPEN_UPLOADS).
import { isBuiltinBot } from "@githost/directory/read";
import * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { R2UploadedPart } from "@cloudflare/workers-types";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as RecordEvent from "../events/record.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as CollectOps from "../packs/collect-ops.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { MIGRATIONS } from "../repo/repo-domain.ts";
import { ACCEPTANCE_ORG_ID, liveRow } from "../repo/repo-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as WatchesSql from "../watches/watches-sql.ts";
import type * as ExportActor from "./export-actor.ts";
import * as ExportOps from "./export-ops.ts";
import {
  EXPORT_FORMAT,
  KEEP_MS,
  PAGE_ROWS,
  PEOPLE,
  SEQUENCES,
  objectKey,
} from "./export.ts";
import { GHOST_ID, remapRow, type Remap } from "./restore-remap.ts";
import * as RestoreSql from "./restore-sql.ts";
import { overLimit } from "../repo/over-limit.ts";
import * as PushHooksSchedule from "../pushhooks/pushhooks-schedule.ts";
import * as PushHooksSql from "../pushhooks/pushhooks-sql.ts";

/** A part of a restored object sent in parts, as imports take theirs. */
const PART = 64 << 20;

const invalid = (status: number, message: string): never => {
  throw new HttpError({ status, type: "validation", message });
};

const noSuchRestore = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such restore: it may have expired or been replaced",
  });
};

/** The repository's admin, or a site administrator through api (export-ops.ts admin). */
const admin = ExportOps.admin;
const restorer = ExportOps.restorer;

function open(context: Repo.Context, id: string): RestoreSql.Manifest {
  return (RestoreSql.select(context.sql, id) ?? noSuchRestore()).manifest;
}

/** Begin a restore of `body` (an export's manifest) into this repository, which must be empty (B-6). */
async function start(
  access: Repo.ContextAccess,
  body: unknown,
): Promise<{ id: string }> {
  restorer(access);
  const { context } = access;
  const m = RestoreSql.restorable(body, EXPORT_FORMAT);
  if (typeof m === "string") return invalid(400, m);
  const refused = RestoreSql.refusal(context.sql, m, MIGRATIONS);
  if (refused !== undefined) return invalid(409, refused);
  const id = crypto.randomUUID();
  const until = Date.now() + KEEP_MS;
  const replaced = context.storage.transactionSync(() => {
    const open = RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS);
    RestoreSql.insert(context.sql, id, m, until);
    QueueSql.enqueue<ExportActor.Message>(
      context.sql,
      { type: "export/restore-expire", id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: until },
    );
    return open;
  });
  await abortOpen(context, replaced);
  return { id };
}

/** Stage one page of `table`: {columns, rows}, its ids rewritten for this instance (B-7). */
async function rows(
  access: Repo.ContextAccess,
  id: string,
  table: string,
  columns: readonly string[],
  page: readonly (readonly unknown[])[],
): Promise<{ staged: number }> {
  restorer(access);
  const { context } = access;
  const m = open(context, id);
  const t = m.tables.find((x) => x.name === table);
  if (t === undefined)
    return invalid(404, "no such table in this restore's manifest");
  if (page.length > PAGE_ROWS * 2)
    return invalid(400, `a page is at most ${String(PAGE_ROWS * 2)} rows`);
  if (table === PEOPLE) {
    const at = (c: string): number => columns.indexOf(c);
    const pairs = page.flatMap((r) => {
      const source = r[at("id")];
      const login = r[at("login")];
      return typeof source === "number"
        ? [{ source, login: typeof login === "string" ? login : null }]
        : [];
    });
    const logins = pairs.flatMap((p) => (p.login === null ? [] : [p.login]));
    const ids =
      logins.length === 0
        ? new Map<string, number>()
        : await context.ports.directory.ids(logins, "retired-too");
    // Retired agents too: history names whoever acted. A login the target doesn't have is its ghost.
    RestoreSql.insertPeople(
      context.sql,
      pairs.map((p) => [
        p.source,
        (p.login === null ? undefined : ids.get(p.login.toLowerCase())) ??
          GHOST_ID,
      ]),
    );
    return { staged: pairs.length };
  }
  const people = RestoreSql.selectPeople(context.sql);
  const remap: Remap = {
    // A CI job's is no account, and the same everywhere.
    account: (n) => (isBuiltinBot(n) ? n : (people.get(n) ?? GHOST_ID)),
    sourceRepo: m.repo.id,
    targetRepo: context.entity.repoId,
  };
  const kept: (readonly unknown[])[] = [];
  for (const r of page) {
    const row =
      table === SEQUENCES ? r : remapRow(remap, table, columns, t.ids, r);
    if (row !== undefined) kept.push(row);
  }
  RestoreSql.insertRows(context.sql, table, columns, kept);
  return { staged: kept.length };
}

/** The R2 key a restore's object path names in this repository, or a 400 (B-5's rule). */
async function key(
  access: Repo.ContextAccess,
  id: string,
  path: string,
): Promise<{ key: string }> {
  restorer(access);
  const k = objectKey(
    open(access.context, id),
    path,
    access.context.entity.repoId,
    "restore",
  );
  return k === undefined
    ? invalid(400, "path must be one of the export's packs or objects")
    : { key: k };
}

/** An object RepoService stored whole (B-8): its bytes counted toward the commit's reservation. */
async function stored(
  access: Repo.ContextAccess,
  id: string,
  path: string,
  bytes: number,
): Promise<void> {
  const { key: k } = await key(access, id, path);
  RestoreSql.insertObject(access.context.sql, k, bytes);
}

/**
 * The most multipart uploads one restore holds open at once. Whatever ends the restore aborts
 * each one still open (abortOpen), one R2 call apiece, so the cap is what keeps that fixed.
 */
const MAX_OPEN_UPLOADS = 8;

/** A multipart upload begun for `path` (B-9), owned by this restore until it completes or ends. */
async function upload(
  access: Repo.ContextAccess,
  id: string,
  path: string,
): Promise<{ upload: string; partSize: number }> {
  const { key: k } = await key(access, id, path);
  const { context } = access;
  if (
    RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS).length >=
    MAX_OPEN_UPLOADS
  )
    return invalid(
      409,
      `a restore holds at most ${String(MAX_OPEN_UPLOADS)} uploads open: complete one first`,
    );
  const r2 = await context.env.packs.createMultipartUpload(k);
  const handle = crypto.randomUUID();
  RestoreSql.insertUpload(context.sql, handle, r2.uploadId, k);
  return { upload: handle, partSize: PART };
}

/**
 * Abort the uploads a restore's staging held open as it ends: dropped, expired, committed, or
 * replaced by another restore's start. At most MAX_OPEN_UPLOADS R2 calls. One R2 refuses is
 * already gone, or left to the bucket's abort rule (docs/selfhost/deploy.md), the backstop.
 */
async function abortOpen(
  context: Repo.Context,
  uploads: readonly { readonly r2Upload: string; readonly key: string }[],
): Promise<void> {
  for (const u of uploads)
    await context.env.packs
      .resumeMultipartUpload(u.key, u.r2Upload)
      .abort()
      .catch((error: unknown) => {
        console.error(
          "restore: abort failed:",
          error instanceof Error ? error.message : String(error),
        );
      });
}

/** Where a part of this restore's upload `handle` goes; 404 for one it doesn't own (B-9). */
async function part(
  access: Repo.ContextAccess,
  id: string,
  handle: string,
): Promise<{ key: string; uploadId: string }> {
  restorer(access);
  open(access.context, id);
  const u =
    RestoreSql.selectUpload(access.context.sql, handle) ??
    invalid(404, "no such upload in this restore");
  return { key: u.key, uploadId: u.r2Upload };
}

/** The upload `handle` completed from its parts (B-10), and its bytes counted. */
async function complete(
  access: Repo.ContextAccess,
  id: string,
  handle: string,
  parts: readonly R2UploadedPart[],
): Promise<{ size: number }> {
  const target = await part(access, id, handle);
  let size: number;
  try {
    size = (
      await access.context.env.packs
        .resumeMultipartUpload(target.key, target.uploadId)
        .complete([...parts])
    ).size;
  } catch (error) {
    return invalid(
      400,
      "the parts don't complete the upload: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  RestoreSql.insertObject(access.context.sql, target.key, size, handle);
  return { size };
}

/**
 * Make the staged rows the repository's: the bytes stored reserved at the payer first, then one
 * transaction that moves the rows, settles the reservation and records `repo.edited`, so the
 * directory and the Tenant take the restored description and default branch.
 */
async function commit(
  access: Repo.ContextAccess,
  id: string,
): Promise<{ rows: number }> {
  const subject = restorer(access);
  const { context } = access;
  const m = open(context, id);
  const refused = RestoreSql.refusal(context.sql, m, MIGRATIONS);
  if (refused !== undefined) return invalid(409, refused);
  const repo = context.entity;
  const bytes = RestoreSql.selectBytes(context.sql);
  const held =
    bytes === 0
      ? undefined
      : await context.ports.tenant.reserve(repo.tenantId, {
          repoId: repo.repoId,
          bytes,
          use: "push",
        });
  if (held !== undefined && !held.ok) throw overLimit(held);
  const now = Date.now();
  // Its protection rules come with it, as the restorer's (the audit log).
  const params = { now, from: { act: null, why: "restored" } } as const;
  const committed = AuditActs.byCaller(access, params, () => {
    // Another commit of the same restore got here first: it's done.
    if (RestoreSql.select(context.sql, id) === undefined)
      return noSuchRestore();
    // Uploads never completed aren't the repository's: aborted once the staging is gone.
    const open = RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS);
    const made = RestoreSql.madeByRestore(context.sql);
    // The log it replaces may hold what this repository still owes others: kept to send.
    ReplicationOps.holdUnsent(context, now);
    const n = RestoreSql.commit(
      context.storage,
      m,
      storageKey(repo.repoId),
      MIGRATIONS,
    );
    rebuildDerived(access, now);
    const dangling = RestoreSql.selectDangling(context.sql);
    if (dangling !== undefined)
      return invalid(
        409,
        `a row of ${dangling} references one the export doesn't have`,
      );
    if (held !== undefined)
      PacksActor.enqueueSettleOf(context.sql, id, held.reservationId, bytes);
    const after = RepoSql.select(context.sql) ?? noSuchRestore();
    context.entity = after;
    RecordEvent.event(
      context,
      {
        type: "repo.edited",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(after.repoId) },
        payload: {
          name: after.name,
          visibility: after.visibility,
          defaultBranch: after.defaultBranch,
          renamedFrom: null,
          visibilityFrom: null,
          // The log it brought replaced this repository's own, its creation included: this says who.
          restore: true,
          // What the backup says it was, for publish: it's private here, whatever that says. Not of
          // one its owner made and had private: that's theirs to change.
          ...(made ? { visibilityWas: m.repo.visibility } : {}),
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    // The packs it brought may supersede none, but collection's mark wasn't exported: arm it.
    CollectOps.rearm(context.sql, now);
    // Nor was the last scan's reachable set (export-tables.ts pack_reach): until one is taken here,
    // a read by id reads every pack it brought whole, what nothing reaches in them included. So a
    // scan is due at once.
    ReclaimOps.markReclaim(context.sql, now);
    return { rows: n, open };
  });
  await abortOpen(context, committed.open);
  return { rows: committed.rows };
}

/**
 * `POST /export-restore/publish`: a restored repository made public, as its backup had it. A restore
 * leaves it private, and an administrator restoring a whole instance has no role in it to make it
 * public with. So this goes no further than the restore did: 409 for one the backup didn't have
 * public, that its owner made, or that anyone has acted in since. Its wiki follows it.
 */
async function publish(
  access: Repo.ContextAccess,
): Promise<{ visibility: "public" }> {
  const subject = await admin(access);
  const { context } = access;
  if (context.entity.wikiOf !== null)
    return invalid(422, "a wiki is public when its repository is");
  const now = Date.now();
  const params = { now, from: { act: null, why: "restored" } } as const;
  return AuditActs.byCaller(access, params, () => {
    const current = liveRow(context);
    // As editRepo has it (repo-ops.ts): a fork keeps the visibility it was made with, and the
    // acceptance battery's repositories stay private.
    if (current.parentId !== null)
      return invalid(422, "a fork's visibility can't be changed");
    if (current.ownerId === ACCEPTANCE_ORG_ID)
      return invalid(422, "acceptance repositories are always private");
    if (current.visibility === "public") return { visibility: "public" };
    if (!RestoreSql.publishable(context.sql))
      return invalid(
        409,
        "not a repository a restore made from a backup that had it public, or someone has worked in it since: its owner can make it public",
      );
    const after = RepoSql.update(
      context.sql,
      current,
      { visibility: "public" },
      now,
    );
    context.entity = after;
    RecordEvent.event(
      context,
      {
        type: "repo.edited",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(after.repoId) },
        payload: {
          name: after.name,
          visibility: after.visibility,
          defaultBranch: after.defaultBranch,
          renamedFrom: null,
          visibilityFrom: current.visibility,
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    return { visibility: "public" };
  });
}

/**
 * What an export leaves out as derived and no trigger keeps (export-tables.ts), built again by the
 * aspect each belongs to, in the commit's transaction. The open pulls are paged into merge/compute,
 * since whether one can merge isn't exported either.
 */
function rebuildDerived(access: Repo.ContextAccess, now: number): void {
  const { sql } = access.context;
  CiSql.rebuildLatest(sql);
  PullsSql.rebuildVerdicts(sql);
  WatchesSql.rebuildGlobs(sql);
  // Its schedule hooks, from the registration, with their tick: the queue isn't restored.
  PushHooksSchedule.plan(
    sql,
    PushHooksSql.selectRegistration(sql)?.registration ?? null,
    now,
  );
  for (const base of MergeSql.rebuildOpen(sql))
    MergeOps.baseMoved(access, base, now);
  // The other branches' overlap rows, a page per step.
  OverlapsOps.requestSweep(access.context, now);
}

/**
 * Abandon restore `id`: its staging goes, and its uploads still open are aborted. Objects it stored
 * stay until the repository's own go.
 */
async function drop(access: Repo.ContextAccess, id: string): Promise<void> {
  restorer(access);
  const { context } = access;
  const open = context.storage.transactionSync(() => {
    if (RestoreSql.select(context.sql, id) === undefined) return [];
    const uploads = RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS);
    RestoreSql.drop(context.sql);
    return uploads;
  });
  await abortOpen(context, open);
}

/**
 * export/restore-expire: restore `id`'s staging goes if it's still open and its time is up, and its
 * uploads still open are aborted. Never throws.
 */
async function expire(context: Repo.Context, id: string): Promise<void> {
  const open = context.storage.transactionSync(() => {
    const staged = RestoreSql.select(context.sql, id);
    if (staged === undefined || staged.until > Date.now()) return [];
    const uploads = RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS);
    RestoreSql.drop(context.sql);
    return uploads;
  });
  await abortOpen(context, open);
}

export {
  MAX_OPEN_UPLOADS,
  PART,
  commit,
  complete,
  drop,
  expire,
  key,
  part,
  publish,
  rows,
  start,
  stored,
  upload,
};
