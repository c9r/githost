// The Repo DO's schema migrations (src/migrate.ts, docs/selfhost/upgrading.md). Each aspect's entries
// are numbered and append-only: a change to the Repo DO's tables is a new entry with its aspect's
// next version, never an edit to one that has shipped. The order of REPO_MIGRATIONS is the
// order entries apply in.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { ensureRateTables } from "../accounts/ratelimit";
import {
  ensureSchema as ensureCiSchema,
  forgetSchema as forgetCiSchema,
} from "../ci/store";
import { ensureEventTables } from "../events/emit";
import { FORK_SCHEMA } from "../forks/store";
import { ensureHookTables } from "../hooks/store";
import { migrateCollab } from "../issues/schema";
import { baseline, type Migration, tryExec } from "../migrate";
import { migrateProvenance } from "../provenance/store";
import { PROTECTION_SCHEMA } from "../pulls/protection";
import { RELEASE_SCHEMA } from "../releases/store";
import core0002 from "../../migrations/core/0002-r2-layout.sql";
import ci0002 from "../../migrations/ci/0002-run-title.sql";
import retention0001 from "../../migrations/retention/0001-due.sql";
import ci0003 from "../../migrations/ci/0003-retention.sql";
import access0002 from "../../migrations/access/0002-invitations.sql";
import access0003 from "../../migrations/access/0003-team-grants-team-id.sql";
import access0004 from "../../migrations/access/0004-paths.sql";
import ci0004 from "../../migrations/ci/0004-archive.sql";
import search0001 from "../../migrations/search/0001-repo.sql";
import search0002 from "../../migrations/search/0002-involve.sql";
import collab0002 from "../../migrations/collab/0002-issue-author.sql";
import collab0003 from "../../migrations/collab/0003-owner-type.sql";
import ci0005 from "../../migrations/ci/0005-in-flight.sql";
import queue0001 from "../../migrations/queue/0001-merge-queue.sql";
import plans0001 from "../../migrations/plans/repo/0001-ci-charges.sql";
import overlap0001 from "../../migrations/overlap/0001-branch-paths.sql";
import watches0001 from "../../migrations/watches/0001-watches.sql";
import watches0002 from "../../migrations/watches/0002-reorders.sql";
import watches0003 from "../../migrations/watches/0003-blobs.sql";
import pushhooks0001 from "../../migrations/pushhooks/0001-registration.sql";
import pushhooks0002 from "../../migrations/pushhooks/0002-registering.sql";
import pushhooks0003 from "../../migrations/pushhooks/0003-pushed.sql";
import pushhooks0004 from "../../migrations/pushhooks/0004-pushed-files.sql";
import provenance0002 from "../../migrations/provenance/0002-chain.sql";
import core0003 from "../../migrations/core/0003-author-chain.sql";
import core0004 from "../../migrations/core/0004-merged-oid.sql";
import core0005 from "../../migrations/core/0005-pack-cuts.sql";
import core0006 from "../../migrations/core/0006-pack-live.sql";
import core0007 from "../../migrations/core/0007-ref-log-old.sql";
import uploads0001 from "../../migrations/uploads/0001-uploads.sql";
import decisions0002 from "../../migrations/decisions/0002-by-chain.sql";
import decisions0003 from "../../migrations/decisions/0003-null-ids.sql";
import record0001 from "../../migrations/record/0001-summary.sql";
import tree0001 from "../../migrations/tree/0001-mirror.sql";
import record0002 from "../../migrations/record/0002-projects.sql";
import record0003 from "../../migrations/record/0003-issues.sql";
import record0004 from "../../migrations/record/0004-decisions.sql";
import record0005 from "../../migrations/record/0005-asks.sql";
import record0006 from "../../migrations/record/0006-askers.sql";
import record0007 from "../../migrations/record/0007-branches.sql";
import record0008 from "../../migrations/record/0008-comments.sql";
import record0009 from "../../migrations/record/0009-comment-order.sql";
import record0010 from "../../migrations/record/0010-schema.sql";
import record0011 from "../../migrations/record/0011-record-feed.sql";
import record0012 from "../../migrations/record/0012-parent.sql";
import record0013 from "../../migrations/record/0013-assigned-by.sql";
import record0014 from "../../migrations/record/0014-history.sql";
import record0015 from "../../migrations/record/0014-diverged.sql";
import record0016 from "../../migrations/record/0015-file-numbers.sql";
import collab0004 from "../../migrations/collab/0004-actor-owner.sql";
import kinds0001 from "../../migrations/kinds/0001-repo.sql";
import queue0002 from "../../migrations/queue/0002-enqueuer-owner.sql";
import collab0005 from "../../migrations/collab/0005-pending-reviews.sql";
import collab0006 from "../../migrations/collab/0006-draft-waits-on-author.sql";
import ci0006 from "../../migrations/ci/0006-actor-owner.sql";
import record0017 from "../../migrations/record/0016-active.sql";
import record0018 from "../../migrations/record/0017-activity-project.sql";
import record0019 from "../../migrations/record/0018-file-comment-ids.sql";
import record0020 from "../../migrations/record/0019-activity-holding.sql";
import record0021 from "../../migrations/record/0020-convention.sql";
import record0022 from "../../migrations/record/0021-file-comment-reach.sql";
import collab0007 from "../../migrations/collab/0007-comment-reach.sql";
import collab0008 from "../../migrations/collab/0008-review-reach.sql";
import { ACCESS_SCHEMA, migrateAccess } from "./access";
import { migrateDecisions } from "./decisions";

/** Refs, the ref log, packs, meta and the first review tables, as they stood at d3498681. */
const CORE_SCHEMA = `
      CREATE TABLE IF NOT EXISTS refs (
        name TEXT PRIMARY KEY,
        oid TEXT NOT NULL,
        peeled TEXT
      );
      CREATE TABLE IF NOT EXISTS ref_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        agent TEXT NOT NULL,
        ref TEXT NOT NULL,
        old TEXT NOT NULL,
        new TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS packs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        objects INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        duplicates INTEGER NOT NULL DEFAULT 1,
        agent TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commit_pushes (
        oid TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        seq INTEGER,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pack_garbage (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      -- R2 prefixes of deleted repositories, emptied by the alarm a page at a time (deleteRepo).
      CREATE TABLE IF NOT EXISTS sweeps (prefix TEXT PRIMARY KEY, at INTEGER NOT NULL);
      -- A deleted networked repository's packs, released to its network's ledger (which deletes
      -- those no fork still holds) by the alarm.
      CREATE TABLE IF NOT EXISTS pack_releases (
        key TEXT NOT NULL,
        holder TEXT NOT NULL,
        network TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (key, holder)
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        agent TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        state TEXT NOT NULL,
        head TEXT NOT NULL,
        base TEXT,
        revision INTEGER NOT NULL,
        merged_oid TEXT,
        merged_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revisions (
        review INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        head TEXT NOT NULL,
        base TEXT,
        by TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (review, revision)
      );
      CREATE TABLE IF NOT EXISTS comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review INTEGER NOT NULL,
        author TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        body TEXT NOT NULL,
        path TEXT,
        line INTEGER,
        revision INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS verdicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review INTEGER NOT NULL,
        by TEXT NOT NULL,
        by_kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
`;

function core(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  sql.exec(CORE_SCHEMA);
  for (const stmt of [
    "ALTER TABLE ref_log ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent'",
    "ALTER TABLE ref_log ADD COLUMN reason TEXT NOT NULL DEFAULT 'push'",
    // Nonzero (a change count) while the index lacks this review's latest state.
    "ALTER TABLE reviews ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1",
    // Last computed mergeability and size: {head, tip, mergeable, conflicts, size}.
    "ALTER TABLE reviews ADD COLUMN checked TEXT",
  ])
    tryExec(sql, stmt);
  sql.exec("CREATE INDEX IF NOT EXISTS ref_log_new ON ref_log(new)");
}

/**
 * The Repo DO's migrations, in the order they apply. Version 1 of each aspect is its schema code
 * from before versions began, frozen (each function it calls says so). Add an entry at the end.
 */
export const REPO_MIGRATIONS: readonly Migration[] = [
  baseline("releases", (s) => s.sql.exec(RELEASE_SCHEMA)),
  baseline("forks", (s) => s.sql.exec(FORK_SCHEMA)),
  baseline("events", (s) => ensureEventTables(s.sql)),
  baseline("rate", (s) => ensureRateTables(s.sql)),
  baseline("hooks", (s) => ensureHookTables(s.sql)),
  baseline("core", core),
  baseline("provenance", (s) => migrateProvenance(s.sql)),
  baseline("access", (s) => {
    s.sql.exec(ACCESS_SCHEMA);
    migrateAccess(s.sql);
  }),
  baseline("protection", (s) => s.sql.exec(PROTECTION_SCHEMA)),
  baseline("collab", migrateCollab),
  baseline("decisions", (s) => migrateDecisions(s.sql)),
  // CI's tables, made lazily before versions began (ci/store.ts ensureSchema). Forgotten first: its
  // made-once cache must not skip the tables when they are made again (a restore drops them).
  baseline("ci", (s) => {
    forgetCiSchema(s.sql);
    ensureCiSchema(s.sql);
  }),
  { aspect: "core", version: 2, name: "r2-layout", sql: core0002 },
  { aspect: "ci", version: 2, name: "run-title", sql: ci0002 },
  { aspect: "retention", version: 1, name: "due", sql: retention0001 },
  { aspect: "ci", version: 3, name: "retention", sql: ci0003 },
  { aspect: "ci", version: 4, name: "archive", sql: ci0004 },
  { aspect: "search", version: 1, name: "repo", sql: search0001 },
  { aspect: "ci", version: 5, name: "in-flight", sql: ci0005 },
  { aspect: "queue", version: 1, name: "merge-queue", sql: queue0001 },
  { aspect: "plans", version: 1, name: "ci-charges", sql: plans0001 },
  { aspect: "access", version: 2, name: "invitations", sql: access0002 },
  { aspect: "search", version: 2, name: "involve", sql: search0002 },
  { aspect: "overlap", version: 1, name: "branch-paths", sql: overlap0001 },
  { aspect: "collab", version: 2, name: "issue-author", sql: collab0002 },
  { aspect: "collab", version: 3, name: "owner-type", sql: collab0003 },
  { aspect: "provenance", version: 2, name: "chain", sql: provenance0002 },
  { aspect: "decisions", version: 2, name: "by-chain", sql: decisions0002 },
  { aspect: "core", version: 3, name: "author-chain", sql: core0003 },
  { aspect: "record", version: 1, name: "summary", sql: record0001 },
  { aspect: "tree", version: 1, name: "mirror", sql: tree0001 },
  { aspect: "record", version: 2, name: "projects", sql: record0002 },
  { aspect: "record", version: 3, name: "issues", sql: record0003 },
  { aspect: "record", version: 4, name: "decisions", sql: record0004 },
  { aspect: "record", version: 5, name: "asks", sql: record0005 },
  { aspect: "record", version: 6, name: "askers", sql: record0006 },
  { aspect: "record", version: 7, name: "branches", sql: record0007 },
  { aspect: "record", version: 8, name: "comments", sql: record0008 },
  { aspect: "record", version: 9, name: "comment-order", sql: record0009 },
  { aspect: "record", version: 10, name: "schema", sql: record0010 },
  { aspect: "core", version: 4, name: "merged-oid", sql: core0004 },
  { aspect: "watches", version: 1, name: "watches", sql: watches0001 },
  { aspect: "watches", version: 2, name: "reorders", sql: watches0002 },
  { aspect: "watches", version: 3, name: "blobs", sql: watches0003 },
  {
    aspect: "access",
    version: 3,
    name: "team-grants-team-id",
    sql: access0003,
  },
  { aspect: "record", version: 11, name: "record-feed", sql: record0011 },
  { aspect: "record", version: 12, name: "parent", sql: record0012 },
  { aspect: "record", version: 13, name: "assigned-by", sql: record0013 },
  {
    aspect: "pushhooks",
    version: 1,
    name: "registration",
    sql: pushhooks0001,
  },
  { aspect: "record", version: 14, name: "history", sql: record0014 },
  { aspect: "record", version: 15, name: "diverged", sql: record0015 },
  { aspect: "record", version: 16, name: "file-numbers", sql: record0016 },
  { aspect: "collab", version: 4, name: "actor-owner", sql: collab0004 },
  { aspect: "queue", version: 2, name: "enqueuer-owner", sql: queue0002 },
  { aspect: "collab", version: 5, name: "pending-reviews", sql: collab0005 },
  { aspect: "ci", version: 6, name: "actor-owner", sql: ci0006 },
  { aspect: "access", version: 4, name: "paths", sql: access0004 },
  { aspect: "core", version: 5, name: "pack-cuts", sql: core0005 },
  { aspect: "decisions", version: 3, name: "null-ids", sql: decisions0003 },
  // users-and-agents: a person's kind is "user" in rows stored as "human".
  { aspect: "kinds", version: 1, name: "user", sql: kinds0001 },
  { aspect: "core", version: 6, name: "pack-live", sql: core0006 },
  { aspect: "record", version: 17, name: "active", sql: record0017 },
  {
    aspect: "pushhooks",
    version: 2,
    name: "registering",
    sql: pushhooks0002,
  },
  { aspect: "record", version: 18, name: "activity-project", sql: record0018 },
  { aspect: "pushhooks", version: 3, name: "pushed", sql: pushhooks0003 },
  { aspect: "record", version: 19, name: "file-comment-ids", sql: record0019 },
  { aspect: "record", version: 20, name: "activity-holding", sql: record0020 },
  {
    aspect: "collab",
    version: 6,
    name: "draft-waits-on-author",
    sql: collab0006,
  },
  {
    aspect: "pushhooks",
    version: 4,
    name: "pushed-files",
    sql: pushhooks0004,
  },
  { aspect: "record", version: 21, name: "convention", sql: record0021 },
  { aspect: "core", version: 7, name: "ref-log-old", sql: core0007 },
  { aspect: "collab", version: 7, name: "comment-reach", sql: collab0007 },
  {
    aspect: "record",
    version: 22,
    name: "file-comment-reach",
    sql: record0022,
  },
  { aspect: "collab", version: 8, name: "review-reach", sql: collab0008 },
  { aspect: "uploads", version: 1, name: "uploads", sql: uploads0001 },
];
