// The export aspect's ops: a snapshot started, read a page at a time, and dropped (or expired).
// Every route is the repository's admins' (members:admin, B-1) on api's S(api, export). Each call
// is one SQL transaction and at most one directory read: the owner's login at the start, or a
// page of `people`'s logins.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  appliedMigrations,
  applyAspectMigrations,
  type Migration,
} from "@githost/lib/migrate";
import { opened } from "../git/git.ts";
import * as CollectOps from "../packs/collect-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { can, subjectOf, type Subject } from "../repo/can.ts";
import { MIGRATIONS } from "../repo/repo-domain.ts";
import { kept } from "../repo/removed-aspects.ts";
import type * as Repo from "../repo/repo.ts";
import type * as ExportActor from "./export-actor.ts";
import * as ExportSql from "./export-sql.ts";
import { NOT_EXPORTED } from "./export-tables.ts";
import {
  API_ADMIN,
  API_EXPORT,
  EXPORT_FORMAT,
  HOLD_MS,
  PEOPLE,
  PEOPLE_PAGE,
  type Manifest,
  type Page,
} from "./export.ts";

/** The other objects an export lists: CI logs and release assets (export-restore.md, 5). */
const PREFIXES = ["ci/{key}/logs/", "releases/{id}/"];

/** No snapshot by that id: it was dropped, replaced by a newer one, or expired (B-2). */
const noSuchExport = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such export: it may have expired",
  });
};

/**
 * Who exports or restores: the repository's admin (members:admin) on api's S(api, export), or a
 * site administrator on S(api, admin), whom api has asked auth about (the operator's backup, as
 * main's siteAdmin was every repository's admin; here for export and restore only). The subject
 * a restore records as its actor.
 */
async function admin(access: Repo.ContextAccess): Promise<Subject> {
  const o = opened(access);
  if (o?.claims.kind === "service" && o.claims.purpose === API_ADMIN.purpose) {
    const c = requireService(o, API_ADMIN);
    if (c.acting.kind !== "for")
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "An administrator's export acts for the administrator",
      });
    return subjectOf(access);
  }
  requireService(o, API_EXPORT);
  return (await can(access, "members:admin")).subject;
}

/** A pack's R2 key under packs/ with its storage key as `{key}`: a fork's lie under its network's. */
const packPath = (key: string): string => key.replace(/^[^/]+\//, "{key}/");

/**
 * The migrations an export names: those applied, without a removed aspect's (removed-aspects.ts).
 * One this githost doesn't know is refused here, at backup time, since no githost would restore
 * it: an aspect was removed without its tombstone. Loud now beats a backup that can't come back.
 */
function exportedMigrations(sql: SqlStorage): string[] {
  const named = kept(appliedMigrations(sql));
  const known = new Set(
    MIGRATIONS.map((x) => x.aspect + "/" + String(x.version)),
  );
  const unknown = named.filter((k) => !known.has(k));
  if (unknown.length > 0)
    throw new HttpError({
      status: 500,
      type: "unknown-migrations",
      message:
        "export: this repository records migrations this githost doesn't know (" +
        unknown.slice(0, 5).join(", ") +
        "), so no restore would take its export: a removed aspect belongs in removed-aspects.ts",
    });
  return named;
}

/** Snapshot the repository and describe it; replaces any snapshot open. */
async function start(access: Repo.ContextAccess): Promise<Manifest> {
  await admin(access);
  const { context } = access;
  const repo = context.entity;
  const owner =
    (await context.ports.directory.logins([repo.ownerId])).get(repo.ownerId) ??
    String(repo.ownerId);
  const now = Date.now();
  return context.storage.transactionSync(() => {
    const { tables, tops } = ExportSql.snapshot(context.sql);
    const m: Manifest = {
      format: EXPORT_FORMAT,
      id: crypto.randomUUID(),
      repo: {
        id: repo.repoId,
        full_name: owner + "/" + context.entity.name,
        visibility: context.entity.visibility,
        default_branch: context.entity.defaultBranch,
      },
      exported_at: new Date(now).toISOString(),
      migrations: exportedMigrations(context.sql),
      tables,
      packs: PacksSql.select(context.sql).map((p) => ({
        key: packPath(p.key),
        r2: p.key,
        bytes: p.bytes,
        objects: p.objects,
      })),
      prefixes: PREFIXES,
      not_exported: NOT_EXPORTED,
    };
    const until = now + HOLD_MS;
    ExportSql.insert(context.sql, m, tops, until);
    QueueSql.enqueue<ExportActor.Message>(
      context.sql,
      { type: "export/expire", id: m.id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: until },
    );
    return m;
  });
}

/** The open snapshot's manifest, if `id` names it. */
async function manifest(
  access: Repo.ContextAccess,
  id: string,
): Promise<Manifest> {
  await admin(access);
  const open = ExportSql.select(access.context.sql, id) ?? noSuchExport();
  hold(access.context, id);
  return open.manifest;
}

/** A read of the open export `id`: its client is there, so it's held HOLD_MS again. */
function hold(context: Repo.Context, id: string): void {
  ExportSql.hold(context.sql, id, Date.now() + HOLD_MS);
}

/** A page of `table` as it was at the snapshot's moment, after row `after` (B-3). */
async function page(
  access: Repo.ContextAccess,
  id: string,
  table: string,
  after: number,
): Promise<Page> {
  await admin(access);
  const { context } = access;
  const open = ExportSql.select(context.sql, id) ?? noSuchExport();
  hold(context, id);
  const t = open.manifest.tables.find((x) => x.name === table);
  if (t === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such table in this export",
    });
  // An upgrade in the middle kept the snapshot only if it left it whole (ExportOps.migrate).
  if (table === PEOPLE) {
    const ids = ExportSql.selectPeople(context.sql, after, PEOPLE_PAGE);
    const logins =
      ids.length === 0
        ? new Map<number, string>()
        : await context.ports.directory.logins(ids);
    return {
      columns: t.columns,
      // An id the directory no longer has is a login of null: a restore maps it to its ghost.
      rows: ids.map((n) => [n, logins.get(n) ?? null]),
      next: ids.length === PEOPLE_PAGE ? (ids.at(-1) ?? null) : null,
    };
  }
  const top = open.tops[table];
  if (top === undefined) return noSuchExport();
  return ExportSql.selectPage(context.sql, t, top, after);
}

/** End the snapshot `id`, if it's the one open: its triggers, saved rows and pins go. */
async function drop(access: Repo.ContextAccess, id: string): Promise<void> {
  await admin(access);
  const { context } = access;
  context.storage.transactionSync(() => {
    if (ExportSql.select(context.sql, id) !== undefined) end(context);
  });
}

/** Drop the snapshot, and arm collect for the packs it pinned: they're garbage it may take now. */
function end(context: Repo.Context): void {
  ExportSql.drop(context.sql);
  CollectOps.rearm(context.sql, Date.now());
}

/**
 * export/expire: the snapshot `id` is dropped if it's still open and unread for HOLD_MS; one read
 * since is looked at again when its hold ends. One message is waiting for each open export.
 */
function expire(context: Repo.Context, id: string): void {
  context.storage.transactionSync(() => {
    const open = ExportSql.select(context.sql, id);
    if (open === undefined) return;
    if (open.until <= Date.now()) end(context);
    else
      QueueSql.enqueue<ExportActor.Message>(
        context.sql,
        { type: "export/expire", id },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: open.until },
      );
  });
}

/**
 * The Domain's migrations, run under an open export snapshot where they can be: its triggers name
 * the columns they copy, so a migration that adds a column (nearly all of them) leaves it whole,
 * and a backup reading it through a deploy goes on. It's dropped only where it has to be: before
 * the migrations if its triggers are an older code's `*` copies (ExportSql.dropBeforeMigrating);
 * if a migration fails under it (a column its trigger names dropped), and then the migrations run
 * again without it; or after them if they left it short (ExportSql.keepAfterMigrating). An
 * upgrade never leaves a snapshot's triggers failing the repository's writes or its migrations.
 */
function migrate(
  storage: DurableObjectStorage,
  list: readonly Migration[],
): void {
  let dropped = storage.transactionSync(() =>
    ExportSql.dropBeforeMigrating(storage.sql),
  );
  try {
    applyAspectMigrations(storage, list);
  } catch (error) {
    // Each migration is its own transaction, so the one that failed left nothing behind.
    if (!storage.transactionSync(() => ExportSql.hasSnapshot(storage.sql)))
      throw error;
    console.warn(
      "export: a migration failed under a snapshot; dropping it and migrating again",
      error,
    );
    storage.transactionSync(() => {
      ExportSql.drop(storage.sql);
    });
    dropped = true;
    applyAspectMigrations(storage, list);
  }
  const after = storage.transactionSync(() =>
    ExportSql.keepAfterMigrating(storage.sql),
  );
  if (after === "kept")
    console.log("export: a snapshot was kept through an upgrade");
  if (!dropped && after !== "dropped") return;
  storage.transactionSync(() => {
    CollectOps.rearm(storage.sql, Date.now());
  });
  console.warn("export: a snapshot an upgrade outlived was dropped");
}

export { admin, drop, expire, hold, manifest, migrate, page, start };
