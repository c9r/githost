// The object floor's schema side (MECHANISMS.md rule 2, §0; lib/migrate.ts Schema), measured in
// rows as Cloudflare bills them (cursor.rowsRead / rowsWritten, summed once each cursor is read):
// - a wake reads one row (`_schema`'s version) and writes none;
// - every request after it pays 0 rows for the schema;
// - an object nobody constructed builds nothing: it reads its empty `sqlite_master` and writes 0,
//   and is left with no tables;
// - a version that moved (a deploy's new migrations) applies them once and records the version.
//
// Before this (main 6cdc83225), each initContext read every `_migrations` row and scanned
// `sqlite_master` (the program repository's projects/platform/notebooks/floor-schema.md has the numbers by object kind).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as AuditSql from "@githost/lib/audit-sql";
import {
  applyAspectMigrations,
  type Migration,
  Schema,
} from "@githost/lib/migrate";
import * as CodespacesClaudeSql from "../src/codespaces/codespaces-claude-sql.ts";
import * as CodespacesSql from "../src/codespaces/codespaces-sql.ts";
import * as KeysSql from "../src/keys/keys-sql.ts";
import type { InboxDomain } from "../src/inbox/inbox-domain.ts";
import { MIGRATIONS as INBOX } from "../src/inbox/inbox-domain.ts";
import type { NetworkDomain } from "../src/network/network-domain.ts";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { MIGRATIONS as REPO } from "../src/repo/repo-domain.ts";
import type { RunnerQueueDomain } from "../src/runner-queue/runner-queue-domain.ts";
import { MIGRATIONS as RUNNER_QUEUE } from "../src/runner-queue/runner-queue-domain.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { MIGRATIONS as TENANT } from "../src/tenant/tenant-domain.ts";

/** Rows one call cost: all of them, and those spent on the schema itself. */
interface Rows {
  readonly read: number;
  readonly written: number;
  readonly schemaRead: number;
  readonly schemaWritten: number;
}

const SCHEMA = /\b(_migrations|_schema|sqlite_master)\b/;

/**
 * Count the rows `fn` costs, every statement through SqlStorage.exec while it runs: each cursor's
 * rows are summed after `fn` returns, once they've been read (rowsRead grows as a cursor is).
 */
function metered(sql: SqlStorage, fn: () => void): Rows {
  const proto = Object.getPrototypeOf(sql) as {
    exec: (query: string, ...bindings: unknown[]) => unknown;
  };
  const exec = proto.exec;
  const seen: {
    query: string;
    cursor: { rowsRead: number; rowsWritten: number };
  }[] = [];
  proto.exec = function (this: unknown, query: string, ...bindings: unknown[]) {
    const cursor = exec.call(this, query, ...bindings) as {
      rowsRead: number;
      rowsWritten: number;
    };
    seen.push({ query, cursor });
    return cursor;
  };
  try {
    fn();
  } finally {
    proto.exec = exec;
  }
  let read = 0;
  let written = 0;
  let schemaRead = 0;
  let schemaWritten = 0;
  for (const { query, cursor } of seen) {
    read += cursor.rowsRead;
    written += cursor.rowsWritten;
    if (SCHEMA.test(query)) {
      schemaRead += cursor.rowsRead;
      schemaWritten += cursor.rowsWritten;
    }
  }
  return { read, written, schemaRead, schemaWritten };
}

/** The tables an object has. */
const tables = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'",
    )
    .one().n;

/** A Domain whose every request starts with initContext. */
interface Initiated {
  initContext(): unknown;
  readonly schema: { built(): boolean; build(): void; forget(): void };
}

let next = 0;

/** Each kind of object with an initContext, by its binding and its class's migrations. */
const KINDS: readonly {
  readonly kind: string;
  readonly stub: (name: string) => DurableObjectStub<Initiated & never>;
  readonly list: readonly Migration[];
}[] = [
  {
    kind: "Repo",
    stub: (n) =>
      env.RepoDomain.getByName(n) as DurableObjectStub<RepoDomain & never>,
    list: REPO,
  },
  {
    kind: "Tenant",
    stub: (n) =>
      env.TenantDomain.getByName(n) as DurableObjectStub<TenantDomain & never>,
    list: TENANT,
  },
  {
    kind: "Inbox",
    stub: (n) =>
      env.InboxDomain.getByName(n) as DurableObjectStub<InboxDomain & never>,
    list: INBOX,
  },
  {
    kind: "RunnerQueue",
    stub: (n) =>
      env.RunnerQueueDomain.getByName(n) as DurableObjectStub<
        RunnerQueueDomain & never
      >,
    list: RUNNER_QUEUE,
  },
];

describe("the schema, once per wake", () => {
  for (const { kind, stub, list } of KINDS) {
    it(`${kind}: a wake reads 1 row, a request after it 0, and neither writes`, async () => {
      next += 1;
      await runInDurableObject(
        stub("floor-" + kind + String(next)),
        (instance: Initiated, state: DurableObjectState) => {
          const sql = state.storage.sql;
          instance.schema.build();
          // A new wake of the same object: what's in memory is gone.
          instance.schema.forget();
          const wake = metered(sql, () => instance.initContext());
          const request = metered(sql, () => instance.initContext());
          const again = metered(sql, () => instance.initContext());
          console.log(
            `[floor-schema] ${kind}: wake ${JSON.stringify(wake)}, request ${JSON.stringify(request)}`,
          );
          expect(wake.schemaRead).toBe(1);
          expect(wake.schemaWritten).toBe(0);
          expect(request.schemaRead).toBe(0);
          expect(request.schemaWritten).toBe(0);
          expect(again).toEqual(request);
          // ≤ 2 R of overhead a request: here, its entity row alone (none in this object).
          expect(request.read).toBeLessThanOrEqual(2);
          expect(request.written).toBe(0);
          void list;
        },
      );
    });

    it(`${kind}: an object nobody constructed builds nothing and writes nothing`, async () => {
      next += 1;
      await runInDurableObject(
        stub("stray-" + kind + String(next)),
        (instance: Initiated, state: DurableObjectState) => {
          const sql = state.storage.sql;
          const stray = metered(sql, () => instance.initContext());
          console.log(`[floor-schema] ${kind} stray: ${JSON.stringify(stray)}`);
          expect(instance.initContext()).toBeUndefined();
          expect(stray.written).toBe(0);
          expect(tables(sql)).toBe(0);
        },
      );
    });

    it(`${kind}: a moved version applies what's new once, then reads 1 row a wake`, async () => {
      next += 1;
      await runInDurableObject(
        stub("moved-" + kind + String(next)),
        (instance: Initiated, state: DurableObjectState) => {
          const sql = state.storage.sql;
          // An object an older githost made: every migration but the last, and no version row.
          applyAspectMigrations(state.storage, list.slice(0, -1));
          const last = list.at(-1);
          const has = (m: Migration | undefined): boolean =>
            m !== undefined &&
            sql
              .exec(
                "SELECT 1 FROM _migrations WHERE aspect = ? AND version = ?",
                m.aspect,
                m.version,
              )
              .toArray().length > 0;
          expect(has(last)).toBe(false);
          instance.schema.forget();
          instance.initContext();
          expect(has(last)).toBe(true);
          instance.schema.forget();
          const wake = metered(sql, () => instance.initContext());
          expect(wake.schemaRead).toBe(1);
          expect(wake.schemaWritten).toBe(0);
        },
      );
    });
  }
});

describe("objects with no initContext", () => {
  it("Project: nobody made it, so a request finds no schema and builds none", async () => {
    next += 1;
    const stub = env.ProjectDomain.getByName(
      "p" + String(900_000 + next),
    ) as DurableObjectStub<ProjectDomain>;
    await runInDurableObject(
      stub,
      (instance: ProjectDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const stray = metered(sql, () => instance.schema.built());
        expect(instance.schema.built()).toBe(false);
        expect(stray.written).toBe(0);
        expect(tables(sql)).toBe(0);
        instance.schema.build();
        instance.schema.forget();
        const wake = metered(sql, () => instance.schema.built());
        const request = metered(sql, () => instance.schema.built());
        console.log(
          `[floor-schema] Project: wake ${JSON.stringify(wake)}, request ${JSON.stringify(request)}`,
        );
        expect(wake).toEqual({
          read: 1,
          written: 0,
          schemaRead: 1,
          schemaWritten: 0,
        });
        expect(request.read + request.written).toBe(0);
      },
    );
  });

  it("Network: a read of one nothing was borrowed in writes nothing; a write builds it", async () => {
    next += 1;
    const stub = env.NetworkDomain.getByName(
      "n" + String(900_000 + next),
    ) as DurableObjectStub<NetworkDomain>;
    await runInDurableObject(
      stub,
      (instance: NetworkDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const stray = metered(sql, () => instance.schema.built());
        expect(stray.written).toBe(0);
        expect(tables(sql)).toBe(0);
        instance.schema.build();
        instance.schema.forget();
        const wake = metered(sql, () => instance.schema.built());
        const request = metered(sql, () => instance.schema.built());
        console.log(
          `[floor-schema] Network: wake ${JSON.stringify(wake)}, request ${JSON.stringify(request)}`,
        );
        expect(wake.read).toBe(1);
        expect(request.read + request.written).toBe(0);
      },
    );
  });
});

describe("two schemas in one object (a keys object's keys and codespace secrets)", () => {
  it("keeps a version row each: neither rebuilds the other, nor builds where only the other is", async () => {
    next += 1;
    await runInDurableObject(
      env.KeysDomain.getByName("r" + String(800_000 + next)),
      (_instance: unknown, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const keysList = [...AuditSql.migrations, ...KeysSql.migrations];
        const codespacesList = [
          ...CodespacesSql.migrations,
          ...CodespacesClaudeSql.migrations,
        ];
        new Schema(state.storage, keysList, { name: "keys" }).build();
        // Only the keys are here: the codespaces' schema isn't, and asking builds nothing.
        const before = tables(sql);
        const absent = new Schema(state.storage, codespacesList, {
          name: "codespaces",
        });
        const asked = metered(sql, () => absent.built());
        expect(absent.built()).toBe(false);
        expect(asked.written).toBe(0);
        expect(tables(sql)).toBe(before);
        absent.build();
        // A new wake of each: one row read apiece, nothing written.
        for (const [name, list] of [
          ["keys", keysList],
          ["codespaces", codespacesList],
        ] as const) {
          const woke = new Schema(state.storage, list, { name });
          const wake = metered(sql, () => woke.built());
          expect(wake).toEqual({
            read: 1,
            written: 0,
            schemaRead: 1,
            schemaWritten: 0,
          });
        }
      },
    );
  });
});
