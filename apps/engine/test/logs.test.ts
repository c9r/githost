// A CI job's log (src/logs.ts; service.ts reads the framed head first, in workerd): stored whole at the one key its log grant names, and read back a
// bounded range at a time; expired logs and ZIPs deleted in one batch, exactly the keys the grant
// names. A Map stands in for R2, and a pass-through stream for workerd's FixedLengthStream, which
// checks the length the head declared.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Packs } from "@githost/lib/claims";
import { importIssuerKeys } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { HttpError } from "@githost/lib/http-error";
import { makeKeys } from "../../../config/keys.ts";
import type { GrantScope, Purpose } from "../src/engine.ts";
import { scopeDigest } from "../src/grants.ts";
import {
  LOG_SIZE_HEADER,
  logDeleteRoute,
  logGetRoute,
  logPartsRoute,
  logRangeRoute,
  LIVE_PAGE,
  MAX_LOG_PART,
  MAX_LOG_DELETE,
  MAX_LOG_RANGE,
  type LogStore,
  type SizedStream,
  storeLog,
  zipOf,
} from "../src/logs.ts";

const keys = makeKeys();
const issuer = await importIssuerKeys(keys.principalPublic, keys.servicePublic);
const REPO = "r7";
const KEY = `ci/${REPO}/logs/42`;

/** workerd's FixedLengthStream: the bytes pass through, and a different count is an error. */
class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expected: number) {
    let seen = 0;
    super({
      transform(chunk, c) {
        seen += chunk.byteLength;
        c.enqueue(chunk);
      },
      flush() {
        if (seen !== expected)
          throw new Error(`${String(seen)} bytes, not ${String(expected)}`);
      },
    });
  }
}
const sized = (bytes: number): SizedStream => new FixedLengthStream(bytes);

/** A stored object's bytes as R2 streams them. */
const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });

/**
 * R2 as the routes use it: put a stream, get a range (refused past the end, as R2 does), and delete
 * a batch, each delete's keys kept in `deletes`.
 */
function bucket(): {
  packs: LogStore;
  stored: Map<string, Uint8Array>;
  deletes: string[][];
} {
  const stored = new Map<string, Uint8Array>();
  const deletes: string[][] = [];
  const fake: LogStore = {
    delete(keys: string[]) {
      deletes.push([...keys]);
      for (const k of keys) stored.delete(k);
      return Promise.resolve();
    },
    async put(key: string, body: ReadableStream<Uint8Array>) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      stored.set(key, bytes);
      return { key, size: bytes.byteLength };
    },
    get(key: string, o?: { range: { offset: number; length: number } }) {
      if (key.endsWith("/500"))
        return Promise.reject(new Error("get: internal error (10001)"));
      const bytes = stored.get(key);
      if (bytes === undefined) return Promise.resolve(null);
      if (o === undefined)
        return Promise.resolve({
          size: bytes.byteLength,
          body: streamOf(bytes),
        });
      if (o.range.offset > bytes.byteLength)
        return Promise.reject(
          new Error("get: The requested range is not satisfiable (10039)"),
        );
      const part = bytes.slice(o.range.offset, o.range.offset + o.range.length);
      return Promise.resolve({
        size: bytes.byteLength,
        body: streamOf(part),
      });
    },
  };
  return { packs: fake, stored, deletes };
}

async function grant(
  purpose: Purpose,
  scope: GrantScope,
  write: string | null,
): Promise<string> {
  const ring = keys.service.repo;
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss: "repo", ring: "service" });
  const sub: Packs = {
    kind: "packs",
    purpose,
    for: null,
    repo: REPO,
    write,
    digest: await scopeDigest(scope),
  };
  return signClaims(key, {
    sub,
    aud: ["engine"],
    exp: Date.now() + 5 * 60_000,
    rid: "test",
  });
}

/** The status a route answered, or the HttpError it threw. */
async function statusOf(call: Promise<Response>): Promise<number> {
  try {
    return (await call).status;
  } catch (e) {
    assert.ok(e instanceof HttpError, String(e));
    return e.status;
  }
}

const scopeOf = (key: string): GrantScope => ({
  read: [REPO],
  keys: [key],
  forget: [],
});

void describe("CI logs", () => {
  void it("stores a log at its grant's one key, and reads it back a range at a time", async () => {
    const r2 = bucket();
    const ctx = { packs: r2.packs, keys: issuer };
    const scope = scopeOf(KEY);
    const write = await grant("log", scope, REPO);
    const log = new TextEncoder().encode("step 1\nstep 2 ✓\n");
    const put = await storeLog(
      { grant: write, scope, key: KEY, bytes: log.byteLength },
      streamOf(log),
      ctx,
      sized,
    );
    assert.deepEqual(await put.json(), { key: KEY, bytes: log.byteLength });
    assert.deepEqual(r2.stored.get(KEY), log);

    const read = await grant("log", scope, null);
    const range = await logRangeRoute(
      { grant: read, scope, key: KEY, from: 7, length: 8 },
      ctx,
    );
    assert.equal(range.headers.get(LOG_SIZE_HEADER), String(log.byteLength));
    assert.deepEqual(
      new Uint8Array(await range.arrayBuffer()),
      log.slice(7, 15),
    );
    // The whole log, with its length, under the same read grant.
    const whole = await logGetRoute({ grant: read, scope, key: KEY }, ctx);
    assert.equal(whole.headers.get("content-length"), String(log.byteLength));
    assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), log);
    // Past the end is 416; a log never stored is 404.
    assert.equal(
      await statusOf(
        logRangeRoute(
          { grant: read, scope, key: KEY, from: log.byteLength + 1, length: 1 },
          ctx,
        ),
      ),
      416,
    );
    const other = scopeOf(`ci/${REPO}/logs/43`);
    assert.equal(
      await statusOf(
        logRangeRoute(
          {
            grant: await grant("log", other, null),
            scope: other,
            key: `ci/${REPO}/logs/43`,
            from: 0,
            length: 1,
          },
          ctx,
        ),
      ),
      404,
    );
  });

  void it("refuses another key, a read grant's put, another purpose, and a range past its bound", async () => {
    const r2 = bucket();
    const ctx = { packs: r2.packs, keys: issuer };
    const scope = scopeOf(KEY);
    const write = await grant("log", scope, REPO);
    const body = new Uint8Array([1, 2, 3]);
    const put = (g: string, s: GrantScope, key: string): Promise<number> =>
      statusOf(
        storeLog(
          { grant: g, scope: s, key, bytes: 3 },
          streamOf(body),
          ctx,
          sized,
        ),
      );
    // Another job's log, under this grant: its scope names one key.
    assert.equal(await put(write, scope, `ci/${REPO}/logs/43`), 403);
    // A key outside ci/, or another repository's.
    assert.equal(await put(write, scope, `${REPO}/1-a.pack`), 400);
    const theirs = scopeOf("ci/r8/logs/42");
    assert.equal(
      await put(await grant("log", theirs, REPO), theirs, "ci/r8/logs/42"),
      403,
    );
    // A grant that writes nothing, and a push grant, store no log.
    assert.equal(await put(await grant("log", scope, null), scope, KEY), 403);
    assert.equal(await put(await grant("push", scope, REPO), scope, KEY), 403);
    // A scope changed after sealing.
    assert.equal(
      await put(write, scopeOf(`ci/${REPO}/logs/44`), `ci/${REPO}/logs/44`),
      401,
    );
    assert.equal(r2.stored.size, 0);
    // A range over the bound, or of nothing.
    for (const length of [0, MAX_LOG_RANGE + 1])
      assert.equal(
        await statusOf(
          logRangeRoute(
            { grant: write, scope, key: KEY, from: 0, length },
            ctx,
          ),
        ),
        400,
      );
    // R2 failing is a 502, never the log's end.
    const failing = scopeOf(`ci/${REPO}/logs/500`);
    assert.equal(
      await statusOf(
        logRangeRoute(
          {
            grant: await grant("log", failing, null),
            scope: failing,
            key: `ci/${REPO}/logs/500`,
            from: 0,
            length: 1,
          },
          ctx,
        ),
      ),
      502,
    );
    // A body shorter than its head says fails the put, and nothing is stored.
    await assert.rejects(
      storeLog(
        { grant: write, scope, key: KEY, bytes: 10 },
        streamOf(body),
        ctx,
        sized,
      ),
    );
    assert.equal(r2.stored.size, 0);
    // Another job's log isn't the grant's to get.
    assert.equal(
      await statusOf(
        logGetRoute({ grant: write, scope, key: `ci/${REPO}/logs/43` }, ctx),
      ),
      403,
    );
    // A code grant reads no log.
    assert.equal(
      await statusOf(
        logRangeRoute(
          {
            grant: await grant("code", scope, null),
            scope,
            key: KEY,
            from: 0,
            length: 1,
          },
          ctx,
        ),
      ),
      403,
    );
  });
});

void describe("a run's logs ZIP", () => {
  const ZIP = `ci/${REPO}/logs-zip/5/2`;
  const LOGS = [`ci/${REPO}/logs/41`, KEY];
  const jobs = LOGS.map((key, i) => ({ key, name: `job ${String(i)}`, at: 1 }));
  /** A grant as EngineDomain verified it: `keys` its scope's, writing `write`. */
  const verified = (keys: string[], write: string | null = REPO) => ({
    claim: {
      kind: "packs" as const,
      purpose: "log" as const,
      for: null,
      repo: REPO,
      write,
      digest: "",
    },
    scope: { read: [REPO], keys, forget: [] },
  });
  const refusal = (f: () => unknown): number => {
    try {
      f();
      return 0;
    } catch (e) {
      assert.ok(e instanceof HttpError, String(e));
      return e.status;
    }
  };

  void it("takes exactly the keys its grant names: the ZIP's and its jobs' logs", () => {
    assert.deepEqual(zipOf(verified([...LOGS, ZIP]), { key: ZIP, jobs }), {
      key: ZIP,
      jobs,
    });
    // A log the grant doesn't name, a key it names that the call leaves out, a ZIP of another key.
    assert.equal(
      refusal(() => zipOf(verified([KEY, ZIP]), { key: ZIP, jobs })),
      403,
    );
    assert.equal(
      refusal(() =>
        zipOf(verified([...LOGS, ZIP, `ci/${REPO}/logs/7`]), {
          key: ZIP,
          jobs,
        }),
      ),
      403,
    );
    assert.equal(
      refusal(() =>
        zipOf(verified([...LOGS, `ci/${REPO}/logs-zip/5/3`]), {
          key: ZIP,
          jobs,
        }),
      ),
      403,
    );
    // A grant that writes nothing; another repository's keys; a repeated job; not a ZIP's key.
    assert.equal(
      refusal(() => zipOf(verified([...LOGS, ZIP], null), { key: ZIP, jobs })),
      403,
    );
    assert.equal(
      refusal(() =>
        zipOf(verified([...LOGS, ZIP]), {
          key: ZIP,
          jobs: [...jobs, { key: "ci/r8/logs/1", name: "x", at: 1 }],
        }),
      ),
      400,
    );
    assert.equal(
      refusal(() =>
        zipOf(verified([...LOGS, ZIP]), { key: ZIP, jobs: [...jobs, jobs[0]] }),
      ),
      403,
    );
    assert.equal(
      refusal(() => zipOf(verified([...LOGS, KEY]), { key: KEY, jobs })),
      400,
    );
  });
});

void describe("a running job's live log parts", () => {
  const part = (seq: number): string => `${KEY}/parts/${String(seq)}`;

  void it("stores a part at its key, at most MAX_LOG_PART bytes, and reads a page of them in order", async () => {
    const r2 = bucket();
    const ctx = { packs: r2.packs, keys: issuer };
    const put = async (key: string, text: string, bytes?: number) => {
      const body = new TextEncoder().encode(text);
      const scope = scopeOf(key);
      return statusOf(
        storeLog(
          {
            grant: await grant("log", scope, REPO),
            scope,
            key,
            bytes: bytes ?? body.byteLength,
          },
          streamOf(body),
          ctx,
          sized,
        ),
      );
    };
    assert.equal(await put(part(0), "one\n"), 200);
    assert.equal(await put(part(2), "three\n"), 200);
    assert.equal(await put(part(1), "x", MAX_LOG_PART + 1), 400);
    // Part 1 never landed: it reads as "", and the page goes on.
    const keys = [part(0), part(1), part(2)];
    const scope: GrantScope = { read: [REPO], keys, forget: [] };
    const res = await logPartsRoute(
      { grant: await grant("log", scope, null), scope, keys },
      ctx,
    );
    assert.deepEqual(await res.json(), { texts: ["one\n", "", "three\n"] });
  });

  void it("refuses keys the grant doesn't name, in another order, past LIVE_PAGE, or not a part", async () => {
    const ctx = { packs: bucket().packs, keys: issuer };
    const read = async (scope: GrantScope, keys: unknown): Promise<number> =>
      statusOf(
        logPartsRoute(
          { grant: await grant("log", scope, null), scope, keys },
          ctx,
        ),
      );
    const two = [part(0), part(1)];
    const scope: GrantScope = { read: [REPO], keys: two, forget: [] };
    assert.equal(await read(scope, [part(0), part(2)]), 403);
    assert.equal(await read(scope, [part(1), part(0)]), 403);
    const many = Array.from({ length: LIVE_PAGE + 1 }, (_, i) => part(i));
    assert.equal(
      await read({ read: [REPO], keys: many, forget: [] }, many),
      400,
    );
    assert.equal(
      await read({ read: [REPO], keys: [KEY], forget: [] }, [KEY]),
      400,
    );
    const other = [`ci/r8/logs/42/parts/0`];
    assert.equal(
      await read({ read: [REPO], keys: other, forget: [] }, other),
      400,
    );
  });
});

void describe("expired logs' delete", () => {
  const ZIP = `ci/${REPO}/logs-zip/5/2`;
  const KEYS = [KEY, `ci/${REPO}/logs/43`, ZIP];
  const scopeOfAll = (keys: string[]): GrantScope => ({
    read: [REPO],
    keys,
    forget: [],
  });

  void it("deletes exactly the grant's logs and ZIPs, in one call", async () => {
    const r2 = bucket();
    for (const k of [...KEYS, `ci/${REPO}/logs/44`])
      r2.stored.set(k, new Uint8Array([1]));
    const ctx = { packs: r2.packs, keys: issuer };
    const scope = scopeOfAll(KEYS);
    const res = await logDeleteRoute(
      { grant: await grant("log", scope, REPO), scope, keys: KEYS },
      ctx,
    );
    assert.deepEqual(await res.json(), { deleted: 3 });
    assert.deepEqual(r2.deletes, [KEYS]);
    assert.deepEqual([...r2.stored.keys()], [`ci/${REPO}/logs/44`]);
    // A key already gone is no error: R2's delete isn't.
    const again = await logDeleteRoute(
      { grant: await grant("log", scope, REPO), scope, keys: KEYS },
      ctx,
    );
    assert.equal(again.status, 200);
  });

  void it("refuses keys the grant doesn't name, another repository's, and a grant that doesn't write", async () => {
    const r2 = bucket();
    const ctx = { packs: r2.packs, keys: issuer };
    const del = async (
      scope: GrantScope,
      keys: unknown,
      opts: { purpose?: Purpose; write?: string | null } = {},
    ): Promise<number> =>
      statusOf(
        logDeleteRoute(
          {
            grant: await grant(
              opts.purpose ?? "log",
              scope,
              opts.write === undefined ? REPO : opts.write,
            ),
            scope,
            keys,
          },
          ctx,
        ),
      );
    const scope = scopeOfAll(KEYS);
    // A key the grant doesn't name; one it names left out; one twice.
    assert.equal(
      await del(scope, [...KEYS.slice(0, 2), `ci/${REPO}/logs/7`]),
      403,
    );
    assert.equal(await del(scope, KEYS.slice(0, 2)), 403);
    assert.equal(await del(scope, [...KEYS, KEY]), 403);
    // Another repository's log, even named by the grant; a pack; not a key.
    const theirs = scopeOfAll(["ci/r8/logs/1"]);
    assert.equal(await del(theirs, ["ci/r8/logs/1"]), 400);
    const pack = scopeOfAll([`${REPO}/1-a.pack`]);
    assert.equal(await del(pack, [`${REPO}/1-a.pack`]), 400);
    assert.equal(await del(scope, [...KEYS.slice(0, 2), 7]), 400);
    // None, or more than one R2 call takes.
    assert.equal(await del(scopeOfAll([]), []), 400);
    const many = Array.from(
      { length: MAX_LOG_DELETE + 1 },
      (_, i) => `ci/${REPO}/logs/${String(i + 1)}`,
    );
    assert.equal(await del(scopeOfAll(many), many), 400);
    // A grant that writes nothing, writes elsewhere, or is for something else.
    assert.equal(await del(scope, KEYS, { write: null }), 403);
    assert.equal(await del(scope, KEYS, { write: "r8" }), 403);
    assert.equal(await del(scope, KEYS, { purpose: "job" }), 403);
    // A scope changed after sealing.
    assert.equal(
      await statusOf(
        logDeleteRoute(
          {
            grant: await grant("log", scope, REPO),
            scope: scopeOfAll([KEY]),
            keys: [KEY],
          },
          ctx,
        ),
      ),
      401,
    );
    assert.deepEqual(r2.deletes, []);
  });
});
