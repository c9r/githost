// src/versions.ts against a real Durable Object's SQL (SQLite storage in workerd), on the
// convention's own CREATE TABLE (sql/versions-example.sql): numbering per thing, UTF-8 bytes,
// newest-first pages, reads past kept_until, a bounded sweep, a restore as a new version, and the
// table-name guard.
import { env, runInDurableObject } from "cloudflare:test";
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, inject, it } from "vitest";
import {
  listVersions,
  MAX_VERSIONS_LIMIT,
  readVersion,
  recordVersion,
  RESTORE_WINDOW_DAYS,
  RESTORE_WINDOW_MS,
  sweepVersions,
} from "../../src/versions.ts";
import type { LibTestObject } from "./worker.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** sql/versions-example.sql's text. */
    versionsExampleSql: string;
  }
}

// The binding, typed by merging into Cloudflare.Env as workers-types intends (names inside resolve in
// that module, DurableObjectNamespace among them), so env's binding needs no cast.
declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env {
      /** vitest.config.ts's one Durable Object. */
      LIB_TEST_OBJECT: DurableObjectNamespace<LibTestObject>;
    }
  }
}

const TABLE = "example_versions";
const T0 = 1_800_000_000_000;
let objects = 0;

/** `body` run against a fresh object's SQL, with the convention's table created. */
async function withTable<R>(body: (sql: SqlStorage) => R): Promise<R> {
  objects += 1;
  const stub = env.LIB_TEST_OBJECT.getByName("versions-" + String(objects));
  return await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(inject("versionsExampleSql"));
    return body(state.storage.sql);
  });
}

const edit = (thingId: string, prior: string, at: number) => ({
  thingId,
  prior,
  actor: 5,
  reason: "edit",
  at,
});

describe("the restore window", () => {
  it("is 90 days", () => {
    expect(RESTORE_WINDOW_DAYS).toBe(90);
    expect(RESTORE_WINDOW_MS).toBe(90 * 86_400_000);
  });
});

describe("versions", () => {
  it("numbers each thing's versions from 1, and counts prior's bytes in UTF-8", async () => {
    const out = await withTable((sql) => [
      recordVersion(sql, TABLE, edit("a", "{}", T0)),
      recordVersion(sql, TABLE, edit("a", '{"t":"é😀"}', T0 + 1)),
      recordVersion(sql, TABLE, edit("b", "x", T0 + 2)),
      recordVersion(sql, TABLE, { ...edit("a", "", T0 + 3), actor: undefined }),
      readVersion(sql, TABLE, "a", 3),
    ]);
    expect(out.slice(0, 4)).toEqual([
      { version: 1, bytes: 2 },
      // 8 ASCII bytes, é's 2 and the emoji's 4.
      { version: 2, bytes: 14 },
      { version: 1, bytes: 1 },
      { version: 3, bytes: 0 },
    ]);
    // No actor is NULL on disk and undefined here.
    expect(out[4]).toEqual({
      thingId: "a",
      version: 3,
      prior: "",
      bytes: 0,
      actor: undefined,
      reason: "edit",
      at: T0 + 3,
      keptUntil: T0 + 3 + RESTORE_WINDOW_MS,
    });
  });

  it("lists newest first, a page at a time with before and limit, and bounds limit", async () => {
    const pages = await withTable((sql) => {
      for (let i = 1; i <= 5; i++)
        recordVersion(sql, TABLE, edit("a", String(i), T0 + i));
      recordVersion(sql, TABLE, edit("b", "other", T0));
      const first = listVersions(sql, TABLE, "a", { limit: 2 });
      const second = listVersions(sql, TABLE, "a", {
        before: first.at(-1)?.version,
        limit: 2,
      });
      const last = listVersions(sql, TABLE, "a", { before: 2, limit: 2 });
      const none = listVersions(sql, TABLE, "c", { limit: MAX_VERSIONS_LIMIT });
      const refusals = [0, MAX_VERSIONS_LIMIT + 1, 1.5].map((limit) => {
        try {
          listVersions(sql, TABLE, "a", { limit });
          return "listed";
        } catch (error) {
          return error instanceof RangeError ? "refused" : "other";
        }
      });
      return { first, second, last, none, refusals };
    });
    expect(pages.first.map((v) => v.version)).toEqual([5, 4]);
    expect(pages.first[0]).toEqual({
      version: 5,
      actor: 5,
      reason: "edit",
      at: T0 + 5,
      bytes: 1,
    });
    expect(pages.second.map((v) => v.version)).toEqual([3, 2]);
    expect(pages.last.map((v) => v.version)).toEqual([1]);
    expect(pages.none).toEqual([]);
    expect(pages.refusals).toEqual(["refused", "refused", "refused"]);
  });

  it("reads a version past kept_until until the sweep removes it, and undefined after", async () => {
    const out = await withTable((sql) => {
      recordVersion(sql, TABLE, edit("a", "old", T0));
      const late = T0 + RESTORE_WINDOW_MS + 1;
      const before = readVersion(sql, TABLE, "a", 1)?.prior;
      const swept = sweepVersions(sql, TABLE, late, { page: 10 });
      return {
        before,
        swept,
        after: readVersion(sql, TABLE, "a", 1),
        missing: readVersion(sql, TABLE, "a", 2),
      };
    });
    expect(out.before).toBe("old");
    expect(out.swept).toEqual({ rows: 1, bytes: 3, more: false });
    expect(out.after).toBeUndefined();
    expect(out.missing).toBeUndefined();
  });

  it("sweeps at most a page of what's past kept_until, oldest first, with more until it's done", async () => {
    const out = await withTable((sql) => {
      // Five due (1, 2, ... 5 bytes), one still kept.
      for (let i = 1; i <= 5; i++)
        recordVersion(sql, TABLE, edit("t" + String(i), "x".repeat(i), T0 + i));
      recordVersion(sql, TABLE, edit("kept", "y", T0 + 100));
      const now = T0 + RESTORE_WINDOW_MS + 50;
      const first = sweepVersions(sql, TABLE, now, { page: 2 });
      const firstGone = [1, 2, 3].map(
        (i) => readVersion(sql, TABLE, "t" + String(i), 1) === undefined,
      );
      const second = sweepVersions(sql, TABLE, now, { page: 2 });
      const third = sweepVersions(sql, TABLE, now, { page: 2 });
      const idle = sweepVersions(sql, TABLE, now, { page: 2 });
      const kept = readVersion(sql, TABLE, "kept", 1)?.prior;
      const refused = (() => {
        try {
          sweepVersions(sql, TABLE, now, { page: 0 });
          return false;
        } catch (error) {
          return error instanceof RangeError;
        }
      })();
      return { first, firstGone, second, third, idle, kept, refused };
    });
    expect(out.first).toEqual({ rows: 2, bytes: 3, more: true });
    expect(out.firstGone).toEqual([true, true, false]);
    expect(out.second).toEqual({ rows: 2, bytes: 7, more: true });
    expect(out.third).toEqual({ rows: 1, bytes: 5, more: false });
    expect(out.idle).toEqual({ rows: 0, bytes: 0, more: false });
    expect(out.kept).toBe("y");
    expect(out.refused).toBe(true);
  });

  it("records a restore as a new version: history is never rewritten", async () => {
    const out = await withTable((sql) => {
      // The thing went "v1" -> "v2" -> "v3"; each change recorded what it replaced.
      recordVersion(sql, TABLE, edit("doc", '"v1"', T0));
      recordVersion(sql, TABLE, edit("doc", '"v2"', T0 + 1));
      // Restoring version 1: the aspect writes "v1" back as current and records what it replaced.
      const restored = readVersion(sql, TABLE, "doc", 1)?.prior;
      const recorded = recordVersion(sql, TABLE, {
        ...edit("doc", '"v3"', T0 + 2),
        reason: "restore v1",
      });
      return {
        restored,
        recorded,
        history: listVersions(sql, TABLE, "doc", { limit: 10 }).map(
          (v) => v.version + " " + v.reason,
        ),
        first: readVersion(sql, TABLE, "doc", 1)?.prior,
      };
    });
    expect(out.restored).toBe('"v1"');
    expect(out.recorded).toEqual({ version: 3, bytes: 4 });
    expect(out.history).toEqual(["3 restore v1", "2 edit", "1 edit"]);
    expect(out.first).toBe('"v1"');
  });

  it("refuses a table name outside <aspect>_versions before any SQL runs", async () => {
    const bad = [
      "example",
      "Example_versions",
      "_versions",
      "1x_versions",
      "example_versions; DROP TABLE example_versions",
      "example_versions --",
      "example-versions",
      "",
    ];
    const out = await withTable((sql) =>
      bad.map((table) => {
        const calls = [
          () => recordVersion(sql, table, edit("a", "x", T0)),
          () => listVersions(sql, table, "a", { limit: 1 }),
          () => readVersion(sql, table, "a", 1),
          () => sweepVersions(sql, table, T0, { page: 1 }),
        ];
        return calls.every((call) => {
          try {
            call();
            return false;
          } catch (error) {
            return (
              error instanceof Error &&
              error.message.startsWith("A versions table")
            );
          }
        });
      }),
    );
    expect(out).toEqual(bad.map(() => true));
  });
});
