// The watches aspect's ops (program notebooks/watches.md; the gateway's watches/store.ts):
//
// - A watch is ≤ WATCH_GLOBS globs on one ref (the default branch unless named), by the principal
//   who set it, indexed by each glob's literal directory prefix. Its prior row is kept as a version
//   when it's changed or removed, and the principal's Inbox copy follows through the outbox stream
//   (`inbox/watch-put`, `inbox/watch-delete`), in the same transaction, so the copy can't drift.
// - A ref update (RefsOps.apply, inside its transaction) writes one pending row per index key that
//   has a watch: two point reads and a write, no subrequest; it arms `watches/ring` by the mark.
// - `watches/ring` rings one page: the oldest pending update's matched watches, ≤ RING_PAGE, each one
//   `inbox/delivery` with reason "watch" put on the outbox. The pusher's own watches never ring. The
//   Inbox decides whether a delivery rings (slots): a new or read thread turns unread; an unread one
//   only widens. An update whose paths are unknown asks the engine once (cost 1); one whose paths
//   are truncated rings every watch on the ref (wide), so an unlisted change is never missed.
import * as Acts from "../acts/acts.ts";
import * as ActorRef from "../inbox/actor-ref.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  listVersions,
  readVersion,
  recordVersion,
  RESTORE_WINDOW_MS,
  sweepVersions,
} from "@githost/lib/versions";
import type { CodeActions } from "@githost/engine/contract";
import { codeGrant } from "../code/code-ops.ts";
import type * as Inbox from "../inbox/inbox.ts";
import type * as Issues from "../issues/issues.ts";
import * as Notify from "../notify/notify.ts";
import type * as Refs from "../refs/refs.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RecordOps from "../record/record-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as Watches from "./watches.ts";
import * as WatchesGlob from "./watches-glob.ts";
import * as WatchesSql from "./watches-sql.ts";

const HEADS = "refs/heads/";
/** The merge queue's group refs: never anyone's work to watch. */
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";
/** Engine reads one pending update may fail before it rings wide. */
const MAX_ATTEMPTS = 5;
/** The pause before an engine read that failed is tried again. */
const ENGINE_RETRY_MS = 30_000;
/** How long a default-branch update waits for the record to read it, to tell a reorder (the gateway's). */
const QUIET_WAIT_MS = 30_000;
/** How often a waiting update looks again. */
const QUIET_POLL_MS = 2_000;
/** Versions one sweep removes. */
const SWEEP_PAGE = 100;

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};
const notFound = (message: string): never => fail(404, "not-found", message);

/** A ref as the API names it: a branch, or a whole ref; "", null and undefined mean the default branch. */
function fullRef(r: string | null | undefined): string | null {
  if (r === undefined || r === null || r === "") return null;
  return r.startsWith("refs/") ? r : HEADS + r;
}

/** The caller's globs, normalized and deduplicated, or a 422. */
function globsOf(paths: readonly unknown[]): string[] {
  if (paths.length === 0)
    fail(422, "invalid", "paths must name at least one glob");
  const out: string[] = [];
  for (const p of paths) {
    const g = WatchesGlob.normalizeGlob(p);
    if (g === null)
      fail(422, "invalid", "not a path glob: " + JSON.stringify(p));
    else if (!out.includes(g)) out.push(g);
  }
  if (out.length > Watches.WATCH_GLOBS)
    fail(
      422,
      "invalid",
      "a watch holds at most " + String(Watches.WATCH_GLOBS) + " globs",
    );
  return out;
}

function checkId(watchId: string): void {
  if (!Watches.WATCH_ID.test(watchId))
    fail(
      422,
      "invalid",
      "a watch's id is 1–64 letters, digits, '.', '_' or '-', starting with a letter or digit",
    );
}

const thingOf = (ref: Watches.Ref): string =>
  "watch/" + String(ref.accountId) + "/" + ref.watchId;

/** Keep `prior` as a version of its watch, in the change's transaction, and arm the sweep. */
function keep(
  access: Repo.ContextAccess,
  by: Repo.AccountId,
  prior: Watches.Val,
  reason: string,
  now: number,
): void {
  // One that answers once isn't kept: its question is over, and asking again is one call.
  if (prior.once !== undefined) return;
  const { sql } = access.context;
  const kept = recordVersion(sql, WatchesSql.VERSIONS_TABLE, {
    thingId: thingOf(prior),
    prior: JSON.stringify({ ref: prior.ref, paths: prior.paths }),
    actor: by,
    reason,
    at: now,
  });
  StoredSql.addStoredBytes(sql, kept.bytes);
  const due = now + RESTORE_WINDOW_MS;
  if (WatchesSql.armSweep(sql, due))
    QueueSql.enqueue(
      sql,
      { type: "watches/sweep" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

/** The Inbox's copy follows: the watcher's outbox stream, in this transaction. */
function outbox(access: Repo.ContextAccess, now: number): Notify.Outbox {
  return ReplicationOps.inboxOutbox(access.context, access.context.entity, now);
}

function tellInboxPut(
  access: Repo.ContextAccess,
  w: Watches.Val,
  now: number,
): void {
  outbox(access, now).put(Notify.inboxDest(w.accountId), {
    type: "inbox/watch-put",
    at: now,
    watch: {
      repoId: access.context.entity.repoId,
      watchId: w.watchId,
      ref: w.ref,
      paths: w.paths,
      ...(w.once === undefined ? {} : { once: w.once }),
    },
  });
}

function tellInboxDelete(
  access: Repo.ContextAccess,
  ref: Watches.Ref,
  now: number,
): void {
  outbox(access, now).put(Notify.inboxDest(ref.accountId), {
    type: "inbox/watch-delete",
    at: now,
    watch: { repoId: access.context.entity.repoId, watchId: ref.watchId },
  });
}

/**
 * The repository's purge began (RepoOps.beginPurge, in its transaction): every watcher's Inbox copy
 * of every watch here is removed through the outbox stream, which the purge drains before it wipes.
 * One read and ≤ REPO_GLOBS outbox rows, local SQL; the rows go when the wipe takes the tables.
 */
function forgetAll(context: Repo.Context, now: number): void {
  const out = ReplicationOps.inboxOutbox(context, context.entity, now);
  for (const ref of WatchesSql.selectAllRefs(context.sql))
    out.put(Notify.inboxDest(ref.accountId), {
      type: "inbox/watch-delete",
      at: now,
      watch: { repoId: context.entity.repoId, watchId: ref.watchId },
    });
}

/** Write `def` as the watch, within the repository's glob cap; its prior row is kept. In a transaction. */
function write(
  access: Repo.ContextAccess,
  ref: Watches.Ref,
  def: Watches.Def,
  by: Repo.AccountId,
  reason: string,
  now: number,
): Watches.PutAnswer {
  const { sql } = access.context;
  const had = WatchesSql.select(sql, ref);
  const total = WatchesSql.countGlobs(sql);
  if (total - (had?.paths.length ?? 0) + def.paths.length > Watches.REPO_GLOBS)
    fail(
      422,
      "invalid",
      "this repository has " +
        String(Watches.REPO_GLOBS) +
        " watched paths, the most it keeps; remove a watch first",
    );
  const watch = replace(
    access,
    { ...ref, ref: def.ref, paths: def.paths },
    now,
    by,
    reason,
  );
  return { watch, created: had === undefined };
}

/** Put the watch in place of what had its id, kept as a version; its Inbox copy follows. In a transaction. */
function replace(
  access: Repo.ContextAccess,
  def: Omit<Watches.Val, "createdAt" | "updatedAt">,
  now: number,
  by: Repo.AccountId = def.accountId,
  reason = "edit",
): Watches.Val {
  const { sql } = access.context;
  const had = WatchesSql.select(sql, def);
  if (had !== undefined) keep(access, by, had, reason, now);
  const watch = WatchesSql.put(sql, {
    ...def,
    createdAt: had?.createdAt ?? now,
    updatedAt: now,
  });
  tellInboxPut(access, watch, now);
  return watch;
}

/** Remove a watch if it's there, kept as a version; its Inbox copy goes. In a transaction. */
function drop(
  access: Repo.ContextAccess,
  ref: Watches.Ref,
  now: number,
): boolean {
  const had = WatchesSql.delete(access.context.sql, ref);
  if (had === undefined) return false;
  keep(access, ref.accountId, had, "delete", now);
  tellInboxDelete(access, ref, now);
  return true;
}

/** `PUT /watches/:id`: the caller's watch, created or replaced. */
function putWatch(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  watchId: string,
  input: { readonly ref: string | null; readonly paths: readonly unknown[] },
  now: number,
): Watches.PutAnswer {
  checkId(watchId);
  const def: Watches.Def = {
    ref: fullRef(input.ref),
    paths: globsOf(input.paths),
  };
  const ref = { accountId: acting.actor.accountId, watchId };
  return access.context.storage.transactionSync(() =>
    write(access, ref, def, acting.actor.accountId, "edit", now),
  );
}

/** `DELETE /watches/:id`: the caller's watch goes; its row is kept as a version. 404 if it wasn't there. */
function removeWatch(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  watchId: string,
  now: number,
): void {
  const ref = { accountId: acting.actor.accountId, watchId };
  access.context.storage.transactionSync(() => {
    if (!drop(access, ref, now)) notFound("no watch " + watchId);
  });
}

/** `GET /watches/:id`: the caller's own. */
function readWatch(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  watchId: string,
): Watches.Val {
  return (
    WatchesSql.select(access.context.sql, {
      accountId: acting.actor.accountId,
      watchId,
    }) ?? notFound("no watch " + watchId)
  );
}

/** `GET /watches`: the caller's watches here. */
function listWatches(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
): Watches.Page {
  return {
    watches: WatchesSql.selectOf(access.context.sql, acting.actor.accountId),
  };
}

/** `GET /watches/:id/versions`: the caller's own watch's history (a removed one's too). */
function versions(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  watchId: string,
  page: { readonly before?: number | undefined; readonly limit: number },
): ReturnType<typeof listVersions> {
  return listVersions(
    access.context.sql,
    WatchesSql.VERSIONS_TABLE,
    thingOf({ accountId: acting.actor.accountId, watchId }),
    page,
  );
}

/** A version's prior value, narrowed: undefined when it doesn't read as one. */
function defFrom(
  json: string,
): { ref: string | null; paths: unknown[] } | undefined {
  const v: unknown = JSON.parse(json);
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const ref: unknown = Reflect.get(v, "ref");
  const paths: unknown = Reflect.get(v, "paths");
  if ((ref !== null && typeof ref !== "string") || !Array.isArray(paths))
    return undefined;
  return { ref, paths };
}

/**
 * `POST /watches/:id/versions/restore`: put the caller's watch back as `version` kept it (also a
 * removed one). What it replaces is kept in turn, so a restore is undone the same way.
 */
function restore(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  watchId: string,
  version: number,
  now: number,
): Watches.PutAnswer {
  const ref = { accountId: acting.actor.accountId, watchId };
  return access.context.storage.transactionSync(() => {
    const kept =
      readVersion(
        access.context.sql,
        WatchesSql.VERSIONS_TABLE,
        thingOf(ref),
        version,
      ) ?? notFound("version " + String(version) + " not found");
    const prior =
      defFrom(kept.prior) ??
      fail(500, "internal", "version " + String(version) + " doesn't read");
    return write(
      access,
      ref,
      { ref: prior.ref, paths: globsOf(prior.paths) },
      ref.accountId,
      "restore v" + String(version),
      now,
    );
  });
}

/** watches/sweep: one bounded page of expired versions; the next due time, or null. */
function sweep(access: Repo.ContextAccess, now: number): number | null {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const swept = sweepVersions(context.sql, WatchesSql.VERSIONS_TABLE, now, {
      page: SWEEP_PAGE,
    });
    const next = swept.more ? now : WatchesSql.selectNextSweepDue(context.sql);
    WatchesSql.setSweepDue(context.sql, next);
    if (next !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "watches/sweep" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: next },
      );
    StoredSql.addStoredBytes(context.sql, -swept.bytes);
    return next;
  });
}

// --- ringing ---

/**
 * A ref moved (RefsOps.apply, inside its transaction): one pending row per index key with a watch
 * (the ref's own, and '' when it's the default branch), and watches/ring armed. O(1) per ref: two
 * point reads and at most two inserts; matching is the ring step's.
 */
function refMoved(
  access: Repo.ContextAccess,
  write: Refs.Write,
  command: Refs.Command,
  now: number,
): void {
  const name = command.name;
  if (command.new === ZERO_OID) return;
  if (!name.startsWith(HEADS) || name.startsWith(QUEUE_REFS)) return;
  const { sql, entity } = access.context;
  const keys = name === HEADS + entity.defaultBranch ? [name, ""] : [name];
  const changed = command.changed ?? null;
  if (changed !== null && changed.paths.length === 0 && !changed.truncated)
    return;
  // Unknown paths are read later as merge base..after, which misses what a rewrite undid (a
  // force-push, a reset to an older commit): an update that isn't a known fast-forward rings wide.
  const rewrite =
    changed === null && command.old !== ZERO_OID && command.forced !== false;
  let wrote = false;
  for (const watchRef of keys) {
    if (!WatchesSql.anyOn(sql, watchRef)) continue;
    WatchesSql.insertPending(sql, {
      ref: name,
      watchRef,
      before: command.old,
      after: command.new,
      paths: rewrite
        ? []
        : changed === null
          ? null
          : changed.paths.slice(0, Watches.CHANGED_MAX),
      oids: changed?.oids?.slice(0, Watches.CHANGED_MAX) ?? null,
      truncated:
        rewrite ||
        (changed !== null &&
          (changed.truncated || changed.paths.length > Watches.CHANGED_MAX)),
      actor: Acts.actorOf(write.act),
      at: now,
    });
    wrote = true;
  }
  if (wrote && WatchesSql.armRing(sql))
    QueueSql.enqueue(
      sql,
      { type: "watches/ring" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

const branchName = (ref: string): string =>
  ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref;

/** A notification's title for a watch: "AGENTS.md and 2 more changed on main" (as the Inbox titles it). */
function watchTitle(
  paths: readonly string[],
  total: number,
  ref: string,
): string {
  const more = total - 1;
  return (
    (paths[0] ?? "Watched files") +
    (more > 0 ? " and " + String(more) + " more" : "") +
    " changed on " +
    branchName(ref)
  );
}

/** Where a watch's notification points: the range compared, or the commit when the branch is new. */
function watchUrl(repoId: number, before: string, after: string): string {
  return before === ZERO_OID
    ? "/repos/" + String(repoId) + "/commits/" + after
    : "/repos/" + String(repoId) + "/compare/" + before + "..." + after;
}

/** A short digest of lines, for equality only: two FNV-1a 32-bit hashes, 16 hex digits. */
function digest(lines: readonly string[]): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (const ch of lines.join("\n")) {
    const c = ch.codePointAt(0) ?? 0;
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/**
 * What one watch's match says of the files (the Inbox's slot facets): each of its first NAMED_PATHS
 * paths valued by its blob, `path:<path>`, and the rest as one `rest` digest. So a file set back as
 * it was by a later push or server-side commit in the same settle compares equal and rings
 * nothing. Without every path's blobs (an engine read, a wide ring), the range is the value instead.
 */
function facets(
  paths: readonly string[],
  oids: ReadonlyMap<string, readonly [string, string]> | null,
  before: string,
  after: string,
  at: number,
): Inbox.SlotState {
  if (oids === null || paths.length === 0 || paths.some((p) => !oids.has(p)))
    return { v: at, now: { range: after }, was: { range: before } };
  const now: Record<string, string> = {};
  const was: Record<string, string> = {};
  const sorted = paths.toSorted();
  for (const p of sorted.slice(0, Watches.NAMED_PATHS)) {
    const o = oids.get(p);
    if (o === undefined) continue;
    now["path:" + p] = o[1];
    was["path:" + p] = o[0];
  }
  const rest = sorted.slice(Watches.NAMED_PATHS);
  if (rest.length > 0) {
    now.rest = digest(rest.map((p) => p + "\0" + (oids.get(p)?.[1] ?? "")));
    was.rest = digest(rest.map((p) => p + "\0" + (oids.get(p)?.[0] ?? "")));
  }
  return { v: at, now, was };
}

const cursorOf = (r: Watches.Ref): string =>
  String(r.accountId) + "\t" + r.watchId;

function refOfCursor(cursor: string): Watches.Ref | null {
  const tab = cursor.indexOf("\t");
  if (tab < 0) return null;
  return {
    accountId: Number(cursor.slice(0, tab)),
    watchId: cursor.slice(tab + 1),
  };
}

const after = (a: Watches.Ref, b: Watches.Ref | null): boolean =>
  b === null ||
  a.accountId > b.accountId ||
  (a.accountId === b.accountId && a.watchId > b.watchId);

const byRef = (a: Watches.Ref, b: Watches.Ref): number =>
  a.accountId !== b.accountId
    ? a.accountId - b.accountId
    : a.watchId < b.watchId
      ? -1
      : a.watchId > b.watchId
        ? 1
        : 0;

function parseStrings(json: string | null): string[] {
  if (json === null) return [];
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function parseOids(
  paths: readonly string[],
  json: string | null,
): ReadonlyMap<string, readonly [string, string]> | null {
  if (json === null) return null;
  const v: unknown = JSON.parse(json);
  if (!Array.isArray(v) || v.length !== paths.length) return null;
  const out = new Map<string, readonly [string, string]>();
  for (const [i, p] of paths.entries()) {
    const o: unknown = v[i];
    if (
      !Array.isArray(o) ||
      typeof o[0] !== "string" ||
      typeof o[1] !== "string"
    )
      return null;
    out.set(p, [o[0], o[1]]);
  }
  return out;
}

/**
 * The watches the update `p` matches after its cursor, in (account, watch) order, ≤ `limit`, never
 * the pusher's own. Matched: one indexed read over the paths' index keys, then globs in memory. Wide
 * (truncated): every watch on the key, with whatever of its globs the listed paths match.
 */
function matchPage(
  sql: Repo.Context["sql"],
  p: WatchesSql.PendingRow,
  paths: readonly string[],
  limit: number,
): Watches.Matched[] {
  const from = refOfCursor(p.cursor);
  const keys = [...new Set(paths.flatMap(WatchesGlob.keysOf))];
  const rows =
    keys.length === 0 ? [] : WatchesSql.selectGlobsUnder(sql, p.watchRef, keys);
  const hits = new Map<string, { ref: Watches.Ref; paths: Set<string> }>();
  for (const r of rows) {
    if (r.accountId === p.actor || !after(r, from)) continue;
    const hit = paths.filter((x) => WatchesGlob.matches(r.glob, x));
    if (hit.length === 0) continue;
    const k = cursorOf(r);
    const m = hits.get(k) ?? {
      ref: { accountId: r.accountId, watchId: r.watchId },
      paths: new Set(),
    };
    for (const x of hit) m.paths.add(x);
    hits.set(k, m);
  }
  const matched: Watches.Matched[] = [...hits.values()].map((m) => ({
    ...m.ref,
    paths: [...m.paths].toSorted(),
    wide: false,
  }));
  if (p.truncated === 0) return matched.toSorted(byRef).slice(0, limit);
  // Wide: every watch on the key but the pusher's (left out in the SQL, so a page is never short),
  // the matched ones keeping their paths.
  const all = WatchesSql.selectWatchesOn(sql, p.watchRef, from, p.actor, limit);
  return all.map((r) => {
    const m = hits.get(cursorOf(r));
    return {
      ...r,
      paths: m === undefined ? [] : [...m.paths].toSorted(),
      wide: true,
    };
  });
}

/** The engine's answer for an update's changed paths: mergeability's `paths` (merge base..after). */
type PathsAnswer = CodeActions["mergeability"]["answer"];

/**
 * watches/ring: one page of the oldest pending update. An update with unknown paths asks the engine
 * first (one subrequest; a refusal, or MAX_ATTEMPTS failures, rings it wide). Then, in one
 * transaction, ≤ RING_PAGE deliveries on the outbox, the cursor moved on or the row dropped, and the
 * next step queued while anything waits; else the mark clears. Returns whether more is left.
 */
async function ringStep(
  access: Repo.ContextAccess,
  now: number,
): Promise<boolean> {
  const { context } = access;
  const { sql } = context;
  const first = WatchesSql.selectFirstPending(sql);
  if (first !== undefined && first.paths === null) {
    let paths: { list: readonly string[]; truncated: boolean } | null = null;
    // A new branch is measured from the default branch's tip; with none to measure from, it's wide.
    const ours =
      first.before !== ZERO_OID
        ? first.before
        : first.ref === HEADS + context.entity.defaultBranch
          ? null
          : (RefsSql.select(sql, HEADS + context.entity.defaultBranch)?.oid ??
            null);
    if (ours === null) paths = { list: [], truncated: true };
    else
      try {
        const answer = await context.ports.engine.code<PathsAnswer>(
          await codeGrant(context, null),
          "mergeability",
          {
            ours,
            theirs: first.after,
            methods: [],
            paths: Watches.CHANGED_MAX,
          },
        );
        paths =
          answer.ok && answer.value.paths !== undefined
            ? {
                list: answer.value.paths.paths,
                truncated: answer.value.paths.truncated,
              }
            : { list: [], truncated: true };
      } catch (error) {
        console.error(
          "watches/ring: the engine's paths failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
    const retry = context.storage.transactionSync(() => {
      if (paths !== null)
        WatchesSql.setPendingPaths(sql, first.seq, paths.list, paths.truncated);
      else if (WatchesSql.countPendingAttempt(sql, first.seq) >= MAX_ATTEMPTS)
        WatchesSql.setPendingPaths(sql, first.seq, [], true);
      else {
        // The engine failed: read again after a pause, the mark still set.
        QueueSql.enqueue(
          sql,
          { type: "watches/ring" },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: now + ENGINE_RETRY_MS,
          },
        );
        return true;
      }
      return false;
    });
    if (retry) return true;
  }
  return context.storage.transactionSync(() => ringPage(access, now));
}

/** One page of the oldest pending update whose paths are known (in the step's transaction). */
function ringPage(access: Repo.ContextAccess, now: number): boolean {
  const { sql, entity } = access.context;
  const p = WatchesSql.selectFirstPending(sql);
  if (p !== undefined && p.paths !== null) {
    const paths = parseStrings(p.paths);
    const oids = parseOids(paths, p.oids);
    // Reordering is quiet: on the default branch, an issue file whose change touched only its
    // board's order key, or no value, rings no one. The record reads the push first: the first page
    // waits for it, up to QUIET_WAIT_MS. A truncated push isn't judged: its unlisted paths ring.
    const quiet =
      p.truncated === 0 && p.ref === HEADS + entity.defaultBranch
        ? RecordOps.quietPaths(
            sql,
            p.after,
            RefsSql.select(sql, p.ref)?.oid ?? null,
            paths,
          )
        : new Set<string>();
    if (quiet === "unread" && p.cursor === "" && now - p.at < QUIET_WAIT_MS) {
      QueueSql.enqueue(
        sql,
        { type: "watches/ring" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + QUIET_POLL_MS },
      );
      return false;
    }
    const heard =
      quiet === "unread" ? paths : paths.filter((x) => !quiet.has(x));
    // Every path quiet: nothing rings. (A wide update's list may be empty: it still rings.)
    const page =
      heard.length === 0 && paths.length > 0
        ? []
        : matchPage(sql, p, heard, Watches.RING_PAGE + 1);
    const ringing = page.slice(0, Watches.RING_PAGE);
    const last = ringing.at(-1);
    if (page.length > Watches.RING_PAGE && last !== undefined)
      WatchesSql.setPendingCursor(sql, p.seq, cursorOf(last));
    else WatchesSql.deletePending(sql, p.seq);
    const box = outbox(access, now);
    const repo: Inbox.RepoRef = {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    };
    const actor: Inbox.ActorRef | null =
      p.actor === null ? null : ActorRef.actorRef(p.actor, p.actorOwner);
    for (const m of ringing) {
      const total = m.paths.length;
      const delivery: Inbox.Delivery = {
        event: "r" + String(entity.repoId) + ".w" + String(p.seq),
        repo,
        subject: {
          type: "Commit",
          title: watchTitle(m.paths, total, p.ref),
          url: watchUrl(entity.repoId, p.before, p.after),
        },
        reason: "watch",
        involved: null,
        actor,
        retiredMentionId: null,
        watch: {
          watchId: m.watchId,
          ref: p.ref,
          before: p.before,
          after: p.after,
          paths: m.paths.slice(0, Watches.NAMED_PATHS),
          total,
        },
        state: m.wide
          ? facets([], null, p.before, p.after, p.at)
          : facets(m.paths, oids, p.before, p.after, p.at),
        look: false,
        admin: false,
        at: p.at,
      };
      box.put(Notify.inboxDest(m.accountId), {
        type: "inbox/delivery",
        at: p.at,
        delivery,
      });
    }
  }
  const more = WatchesSql.selectFirstPending(sql) !== undefined;
  if (more)
    QueueSql.enqueue(
      sql,
      { type: "watches/ring" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  else WatchesSql.clearRing(sql);
  return more;
}

export {
  checkId,
  outbox,
  replace,
  drop,
  fullRef,
  putWatch as put,
  removeWatch as remove,
  readWatch as read,
  listWatches as list,
  versions,
  restore,
  sweep,
  refMoved,
  forgetAll,
  ringStep,
  watchTitle,
  facets,
};
