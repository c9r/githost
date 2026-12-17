// The multipart uploads EngineEgress starts, and their owner, EngineDomain (src/uploads.ts): the
// engine Worker built as it deploys (`cf build`) and run in Miniflare, its egress on a direct socket
// as the Container reaches it. No engine runs: the test makes the Container's calls itself, so a
// Container that dies mid-upload is one that stops calling. Counts the uploads the Domain owns and
// whether R2 still has each open, after a served, a failed and an abandoned upload, and after the
// sweep that aborts what's past its deadline.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { builtWorker } from "./built-worker.ts";
import {
  EGRESS_TOKEN_MS,
  type EngineSecrets,
  mintEgress,
} from "../src/egress-auth.ts";

const DIR = resolve(import.meta.dirname, "..");
/** Where R2 keeps a lasting pack (src/packstore.ts packKey). */
const storedPackKey = (key: string): string => `packs/${key}`;
const REPO = "r1";

const keys = makeKeys();
let mf: Miniflare;
let egressUrl = "";
let secrets: EngineSecrets = [];

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() =>
        typeof a === "object" && a !== null
          ? ok(a.port)
          : fail(new Error("no port")),
      );
    });
  });
}

/** The engine Worker's SERVICE_KEYS entries as egress-auth takes them. */
function secretsOf(ring: string): EngineSecrets {
  const parsed: unknown = JSON.parse(ring);
  assert.ok(Array.isArray(parsed));
  return parsed.map((e: unknown) => {
    assert.ok(typeof e === "object" && e !== null);
    const kid: unknown = Reflect.get(e, "kid");
    const jwk: unknown = Reflect.get(e, "privateJwk");
    assert.ok(
      typeof kid === "string" && typeof jwk === "object" && jwk !== null,
    );
    const d: unknown = Reflect.get(jwk, "d");
    assert.ok(typeof d === "string");
    return `${kid}:${d}`;
  });
}

/** A JSON body's object, checked. */
async function body(res: Response): Promise<object> {
  const b: unknown = await res.json();
  assert.ok(typeof b === "object" && b !== null);
  return b;
}

before(async () => {
  const built = await builtWorker(DIR);
  const egressPort = await freePort();
  egressUrl = `http://127.0.0.1:${String(egressPort)}`;
  const engineRing = keys.service.engine;
  assert.ok(engineRing !== undefined);
  secrets = secretsOf(engineRing);
  const o = workerOptions(built, {
    SERVICE_KEYS: engineRing,
    SERVICE_PUBLIC_KEYS: keys.servicePublic,
    PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
    ENGINE_URL: "",
  });
  mf = new Miniflare({
    workers: [
      {
        ...o,
        dev: {
          unsafeDirectSockets: [
            { host: "127.0.0.1", port: egressPort, entrypoint: "EngineEgress" },
          ],
        },
      },
      {
        // The egress as each kind of Container reaches it: through EngineEgress with the props its
        // object starts it with (engine-domain.ts egressProps). `x-via` picks which.
        config: {
          name: "via",
          compatibilityDate: built.config.compatibilityDate,
          env: {
            READER: {
              type: "worker",
              worker: built.config.name,
              exportName: "EngineEgress",
              props: { reader: true },
            },
            WRITER: {
              type: "worker",
              worker: built.config.name,
              exportName: "EngineEgress",
              props: { repo: REPO },
            },
          },
          manifest: {
            mainModule: "via.js",
            modules: {
              "via.js": {
                type: "esm",
                contents: `export default {
                  fetch(req, env) {
                    const via = req.headers.get("x-via");
                    const to = via === "reader" ? env.READER : via === "writer" ? env.WRITER : undefined;
                    return to === undefined ? new Response("no via", { status: 400 }) : to.fetch(req);
                  },
                };`,
              },
            },
          },
        },
      },
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

/** One RPC call on a Miniflare stub, its method checked. */
function rpc(stub: object, name: string, args: unknown[]): unknown {
  const f: unknown = Reflect.get(stub, name);
  assert.ok(typeof f === "function");
  return Reflect.apply(f, stub, args);
}

/** The repository's EngineDomain, as the egress addresses it. */
async function owner(): Promise<{
  ownedUploads(): Promise<number>;
  sweepUploads(now: number): Promise<number | undefined>;
}> {
  const ns = await mf.getDurableObjectNamespace("EngineDomain");
  const stub: unknown = ns.get(ns.idFromName(REPO));
  assert.ok(typeof stub === "object" && stub !== null);
  return {
    ownedUploads: async () => {
      const n: unknown = await rpc(stub, "ownedUploads", []);
      assert.ok(typeof n === "number");
      return n;
    },
    sweepUploads: async (now) => {
      const next: unknown = await rpc(stub, "sweepUploads", [now]);
      assert.ok(next === undefined || typeof next === "number");
      return next;
    },
  };
}

let seq = 0;
/** A fresh pack key under the repository, as the engine names them. */
const newKey = (): string =>
  `${REPO}/17000000000${String(10 + seq++).padStart(2, "0")}-0000-upload.pack`;

async function call(
  token: string,
  method: string,
  path: string,
  body?: string,
): Promise<Response> {
  return fetch(`${egressUrl}/internal/packs/${path}`, {
    method,
    headers: {
      "x-githost-egress": token,
      ...(body === undefined
        ? {}
        : { "content-length": String(Buffer.byteLength(body)) }),
    },
    body: body ?? null,
  });
}

/** Start an upload through the egress and send its one part, as the engine does. */
async function started(
  token: string,
  key: string,
): Promise<{
  uploadId: string;
  part: { partNumber: number; etag: string };
}> {
  const res = await call(token, "POST", `${key}/uploads`);
  assert.equal(res.status, 201);
  const uploadId: unknown = Reflect.get(await body(res), "uploadId");
  assert.ok(typeof uploadId === "string");
  const p = await call(token, "PUT", `${key}/uploads/${uploadId}/1`, "PACK");
  assert.equal(p.status, 200);
  const part = await body(p);
  const partNumber: unknown = Reflect.get(part, "partNumber");
  const etag: unknown = Reflect.get(part, "etag");
  assert.ok(typeof partNumber === "number" && typeof etag === "string");
  return { uploadId, part: { partNumber, etag } };
}

/** Whether R2 still has the upload open: a part it takes. */
async function open(key: string, uploadId: string): Promise<boolean> {
  const bucket = await mf.getR2Bucket("packs");
  try {
    await bucket
      .resumeMultipartUpload(storedPackKey(key), uploadId)
      .uploadPart(9, "probe");
    return true;
  } catch {
    return false;
  }
}

async function token(): Promise<string> {
  const e = await mintEgress(secrets, REPO, [], true);
  assert.ok(e !== undefined);
  return e.token;
}

/** One request through EngineEgress as a reader's (`reader: true`) or a writer's Container makes it. */
async function via(
  kind: "reader" | "writer",
  token: string,
  method: string,
  path: string,
  more: { body?: string | undefined; grant?: string | undefined } = {},
): Promise<number> {
  const worker = await mf.getWorker("via");
  const res = await worker.fetch(`http://gateway.internal${path}`, {
    method,
    headers: {
      "x-via": kind,
      "x-githost-egress": token,
      ...(more.grant === undefined ? {} : { "x-githost-grant": more.grant }),
      ...(more.body === undefined
        ? {}
        : { "content-length": String(Buffer.byteLength(more.body)) }),
    },
    body: more.body ?? null,
  });
  await res.arrayBuffer();
  return res.status;
}

void describe("a reader's egress (design/engine-reads.md §8)", () => {
  void it("reads under its token's repository and a granted prefix; never another's, never a write", async () => {
    const writer = await token();
    const key = newKey();
    assert.equal((await call(writer, "PUT", key, "0123456789")).status, 201);
    // The reader's token is a fetch's: no lasting writes, and r6 read by a grant.
    const e = await mintEgress(secrets, REPO, ["r6"], false);
    assert.ok(e !== undefined);
    const t = e.token;
    assert.equal(await via("reader", t, "GET", `/internal/packs/${key}`), 200);
    assert.equal(
      await via(
        "reader",
        t,
        "GET",
        "/internal/packs/r7/1700000000000-0000-x.pack",
      ),
      403,
      "a prefix the token doesn't name",
    );
    assert.equal(
      await via(
        "reader",
        t,
        "GET",
        "/internal/packs/r6/1700000000000-0000-x.pack",
        {
          grant: e.grants.get("r6"),
        },
      ),
      404,
      "a granted prefix reaches R2 (nothing there)",
    );
    // Writes refused even under a token that may write (`p`), since the props say reader.
    const strong = await mintEgress(secrets, REPO, [], true);
    assert.ok(strong !== undefined);
    for (const [method, path, body] of [
      ["PUT", `/internal/packs/${newKey()}`, "x"],
      ["POST", `/internal/packs/${newKey()}/uploads`, undefined],
      ["PUT", `/internal/packs/tmp/${REPO}/fetch-1.pack`, "x"],
      ["DELETE", `/internal/packs/${key}`, undefined],
    ] as const)
      assert.equal(
        await via("reader", strong.token, method, path, { body }),
        403,
        `${method} ${path}`,
      );
    // The same token through a writer's props writes: it's `reader: true` that makes the difference.
    assert.equal(
      await via("writer", strong.token, "PUT", `/internal/packs/${newKey()}`, {
        body: "x",
      }),
      201,
    );
  });
});

void describe("a flight's parts (crates/engine flight.rs, program clone-via-r2.md)", () => {
  void it("are put and deleted under the token's own repository only, the last with its total and trailer", async () => {
    const bucket = await mf.getR2Bucket("packs");
    const hash = "c".repeat(64);
    const trailer = "d".repeat(40);
    // A fetch's token (no lasting writes), as a writer's and a reader's Container make it.
    const e = await mintEgress(secrets, REPO, [], false);
    assert.ok(e !== undefined);
    for (const kind of ["writer", "reader"] as const) {
      const at = `/internal/flights/${REPO}/${hash}/${kind === "writer" ? "0" : "1"}`;
      assert.equal(
        await via(kind, e.token, "PUT", at, { body: "part" }),
        201,
        kind,
      );
    }
    const worker = await mf.getWorker("via");
    const last = await worker.fetch(
      `http://gateway.internal/internal/flights/${REPO}/${hash}/2`,
      {
        method: "PUT",
        headers: {
          "x-via": "writer",
          "x-githost-egress": e.token,
          "content-length": "4",
          "x-githost-flight-total": "12",
          "x-githost-flight-trailer": trailer,
        },
        body: "last",
      },
    );
    assert.equal(last.status, 201);
    const stored = await bucket.get(`flights/${REPO}/${hash}/2`);
    assert.ok(stored !== null);
    assert.deepEqual(stored.customMetadata, { total: "12", trailer });
    assert.equal(await stored.text(), "last");
    // Another repository's, a bad shape, a part past 39, or a read: refused.
    for (const [method, path, status] of [
      ["PUT", `/internal/flights/r9/${hash}/0`, 403],
      ["PUT", `/internal/flights/${REPO}/${hash.slice(1)}/0`, 404],
      ["PUT", `/internal/flights/${REPO}/${hash}/40`, 404],
      ["GET", `/internal/flights/${REPO}/${hash}/0`, 404],
    ] as const)
      assert.equal(
        await via("writer", e.token, method, path, {
          body: method === "GET" ? undefined : "x",
        }),
        status,
        `${method} ${path}`,
      );
    assert.equal(
      await via(
        "reader",
        e.token,
        "DELETE",
        `/internal/flights/${REPO}/${hash}/0`,
      ),
      204,
    );
    assert.equal(await bucket.head(`flights/${REPO}/${hash}/0`), null);
  });

  void it("an end, for a flight built in memory: put with its total and trailer, deleted, never an upload", async () => {
    const bucket = await mf.getR2Bucket("packs");
    const hash = "b".repeat(64);
    const trailer = "e".repeat(40);
    const e = await mintEgress(secrets, REPO, [], false);
    assert.ok(e !== undefined);
    const at = `/internal/flights/${REPO}/${hash}/end`;
    const body = JSON.stringify({ total: 99, trailer, parts: 3 });
    const worker = await mf.getWorker("via");
    const put = await worker.fetch(`http://gateway.internal${at}`, {
      method: "PUT",
      headers: {
        "x-via": "reader",
        "x-githost-egress": e.token,
        "content-length": String(body.length),
        "x-githost-flight-total": "99",
        "x-githost-flight-trailer": trailer,
      },
      body,
    });
    assert.equal(put.status, 201);
    const stored = await bucket.get(`flights/${REPO}/${hash}/end`);
    assert.ok(stored !== null);
    assert.deepEqual(stored.customMetadata, { total: "99", trailer });
    assert.deepEqual(JSON.parse(await stored.text()), {
      total: 99,
      trailer,
      parts: 3,
    });
    assert.equal(await via("writer", e.token, "POST", `${at}/uploads`), 404);
    assert.equal(await via("writer", e.token, "DELETE", at), 204);
    assert.equal(await bucket.head(`flights/${REPO}/${hash}/end`), null);
  });
});

/**
 * A part stored as a multipart upload through the egress, as GatewayParts sends one past PART: its
 * start (with the last part's total and trailer), its pieces, its completion. → each step's status.
 */
async function multipart(
  kind: "reader" | "writer",
  token: string,
  at: string,
  pieces: readonly string[],
  last?: { total: string; trailer: string },
  again: readonly number[] = [],
): Promise<number[]> {
  const worker = await mf.getWorker("via");
  const send = (method: string, path: string, body?: string, more = {}) =>
    worker.fetch(`http://gateway.internal${at}${path}`, {
      method,
      headers: {
        "x-via": kind,
        "x-githost-egress": token,
        ...(body === undefined
          ? {}
          : { "content-length": String(Buffer.byteLength(body)) }),
        ...more,
      },
      body: body ?? null,
    });
  const start = await send(
    "POST",
    "/uploads",
    undefined,
    last === undefined
      ? {}
      : {
          "x-githost-flight-total": last.total,
          "x-githost-flight-trailer": last.trailer,
        },
  );
  if (start.status !== 201) return [start.status];
  const uploadId: unknown = Reflect.get(await body(start), "uploadId");
  assert.ok(typeof uploadId === "string");
  const statuses = [start.status];
  const done: object[] = [];
  for (const [i, piece] of pieces.entries()) {
    const r = await send("PUT", `/uploads/${uploadId}/${String(i + 1)}`, piece);
    statuses.push(r.status);
    if (r.status === 200) done.push(await body(r));
    else await r.arrayBuffer();
  }
  const end = await worker.fetch(
    `http://gateway.internal${at}/uploads/${uploadId}/complete`,
    {
      method: "POST",
      headers: { "x-via": kind, "x-githost-egress": token },
      body: JSON.stringify(done),
    },
  );
  await end.arrayBuffer();
  statuses.push(end.status);
  // Completed again, as a retry whose first answer was lost, saying each length in turn: an
  // answer's status, or 500 for a throw, which Miniflare hands back as it is.
  for (const length of again) {
    const r = await worker
      .fetch(`http://gateway.internal${at}/uploads/${uploadId}/complete`, {
        method: "POST",
        headers: {
          "x-via": kind,
          "x-githost-egress": token,
          "x-githost-length": String(length),
        },
        body: JSON.stringify(done),
      })
      .catch(() => undefined);
    await r?.arrayBuffer();
    statuses.push(r?.status ?? 500);
  }
  return statuses;
}

/** A piece that isn't the last: R2's least, 5 MiB. */
const PIECE_MIN = "p".repeat(5 * 2 ** 20);

void describe("a part past one request's body (flight.rs PIECE, the size bar)", () => {
  void it("is a multipart upload of pieces, one object at the part's key, the last with its total and trailer", async () => {
    const bucket = await mf.getR2Bucket("packs");
    const hash = "f".repeat(64);
    const trailer = "a".repeat(40);
    const e = await mintEgress(secrets, REPO, [], false);
    assert.ok(e !== undefined);
    // A reader's Container and a writer's both store a flight's large part this way.
    for (const [kind, n] of [
      ["writer", "3"],
      ["reader", "4"],
    ] as const) {
      const at = `/internal/flights/${REPO}/${hash}/${n}`;
      assert.deepEqual(
        await multipart(kind, e.token, at, [PIECE_MIN, "two"], {
          total: String(PIECE_MIN.length + 3),
          trailer,
        }),
        [201, 200, 200, 201],
        kind,
      );
      const stored = await bucket.get(`flights/${REPO}/${hash}/${n}`);
      assert.ok(stored !== null);
      assert.equal(await stored.text(), PIECE_MIN + "two");
      assert.deepEqual(stored.customMetadata, {
        total: String(PIECE_MIN.length + 3),
        trailer,
      });
    }
    // A piece past R2's 10,000, a failed marker's upload, another repository's: refused.
    const at = `/internal/flights/${REPO}/${hash}/5`;
    const statuses = await multipart("writer", e.token, at, []);
    assert.equal(statuses[0], 201);
    assert.equal(
      await via("writer", e.token, "PUT", `${at}/uploads/x/10001`, {
        body: "x",
      }),
      404,
    );
    assert.equal(
      await via(
        "writer",
        e.token,
        "POST",
        `/internal/flights/${REPO}/${hash}/failed/uploads`,
      ),
      404,
    );
    assert.equal(
      await via(
        "writer",
        e.token,
        "POST",
        `/internal/flights/r9/${hash}/0/uploads`,
      ),
      403,
    );
  });

  void it("a cover's large part: a lasting writer's only, at packs/", async () => {
    const bucket = await mf.getR2Bucket("packs");
    const job = await mintEgress(secrets, REPO, [], true);
    const fetch = await mintEgress(secrets, REPO, [], false);
    assert.ok(job !== undefined && fetch !== undefined);
    const at = `/internal/packs/${REPO}/cover-2-big/0`;
    assert.deepEqual(
      await multipart("writer", job.token, at, [PIECE_MIN, "part"]),
      [201, 200, 200, 201],
    );
    const stored = await bucket.get(`packs/${REPO}/cover-2-big/0`);
    assert.ok(stored !== null);
    assert.equal(await stored.text(), PIECE_MIN + "part");
    assert.deepEqual(
      await multipart(
        "writer",
        fetch.token,
        `/internal/packs/${REPO}/cover-2-big/1`,
        ["x"],
      ),
      [403],
    );
  });

  void it("a completion retried after its answer was lost finds the object stored, at its length only", async () => {
    const e = await mintEgress(secrets, REPO, [], false);
    assert.ok(e !== undefined);
    const at = `/internal/flights/${REPO}/${"e".repeat(64)}/2`;
    const length = PIECE_MIN.length + 3;
    const statuses = await multipart(
      "writer",
      e.token,
      at,
      [PIECE_MIN, "two"],
      undefined,
      [length, length + 1],
    );
    assert.deepEqual(statuses.slice(0, 5), [201, 200, 200, 201, 201]);
    assert.ok(
      statuses[5] !== undefined && statuses[5] >= 500,
      `a wrong length still fails: ${String(statuses[5])}`,
    );
  });
});

void describe("a cover's parts, built as a flight (cover.rs flown, program cover-flight.md)", () => {
  void it("are put by a lasting writer under its own repository only, at packs/, the last with its total and trailer", async () => {
    const bucket = await mf.getR2Bucket("packs");
    const trailer = "e".repeat(40);
    const job = await mintEgress(secrets, REPO, [], true);
    const fetch = await mintEgress(secrets, REPO, [], false);
    assert.ok(job !== undefined && fetch !== undefined);
    const at = (n: string): string =>
      `/internal/packs/${REPO}/cover-1-abc/${n}`;
    assert.equal(
      await via("writer", job.token, "PUT", at("0"), { body: "part" }),
      201,
    );
    const worker = await mf.getWorker("via");
    const last = await worker.fetch(`http://gateway.internal${at("1")}`, {
      method: "PUT",
      headers: {
        "x-via": "writer",
        "x-githost-egress": job.token,
        "content-length": "4",
        "x-githost-flight-total": "16",
        "x-githost-flight-trailer": trailer,
      },
      body: "last",
    });
    assert.equal(last.status, 201);
    const stored = await bucket.get(`packs/${REPO}/cover-1-abc/1`);
    assert.ok(stored !== null);
    assert.deepEqual(stored.customMetadata, { total: "16", trailer });
    assert.equal(await stored.text(), "last");
    // A fetch's token (no lasting writes), a reader, another repository, a part past 39, a
    // delete or a read: refused.
    for (const [kind, token, method, path, status] of [
      ["writer", fetch.token, "PUT", at("2"), 403],
      ["reader", job.token, "PUT", at("2"), 403],
      ["writer", job.token, "PUT", `/internal/packs/r9/cover-1-abc/0`, 403],
      ["writer", job.token, "PUT", at("40"), 404],
      ["writer", job.token, "DELETE", at("0"), 404],
      ["writer", job.token, "GET", at("0"), 404],
    ] as const)
      assert.equal(
        await via(kind, token, method, path, {
          body: method === "PUT" ? "x" : undefined,
        }),
        status,
        `${kind} ${method} ${path}`,
      );
    assert.equal(await bucket.head(`packs/${REPO}/cover-1-abc/2`), null);
  });
});

void describe("egress pack reads", () => {
  void it("reads a pack's ranges and its index, and deletes the two together", async () => {
    const t = await token();
    const bucket = await mf.getR2Bucket("packs");
    const key = newKey();
    const index = key.replace(/\.pack$/, ".idx");
    assert.equal((await call(t, "PUT", key, "0123456789")).status, 201);
    assert.equal((await call(t, "PUT", index, "index")).status, 201);
    const range = async (value: string, path = key): Promise<Response> =>
      fetch(`${egressUrl}/internal/packs/${path}`, {
        headers: { "x-githost-egress": t, range: value },
      });
    const middle = await range("bytes=2-4");
    assert.equal(middle.status, 206);
    assert.equal(middle.headers.get("content-range"), "bytes 2-4/10");
    assert.equal(await middle.text(), "234");
    // Past the end: what there is, and the pack's length.
    const end = await range("bytes=8-70000");
    assert.equal(end.headers.get("content-range"), "bytes 8-9/10");
    assert.equal(await end.text(), "89");
    assert.equal((await range("bytes=-5")).status, 416);
    assert.equal((await range("bytes=0-1", "r2/1-x.pack")).status, 403);
    assert.equal(await (await call(t, "GET", index)).text(), "index");
    // A call that may only read stores no index.
    const reader = await mintEgress(secrets, REPO, [], false);
    assert.ok(reader !== undefined);
    assert.equal((await call(reader.token, "PUT", index, "x")).status, 403);
    assert.equal((await call(t, "DELETE", key)).status, 204);
    assert.equal(await bucket.head(storedPackKey(key)), null);
    assert.equal(await bucket.head(storedPackKey(index)), null);
  });
});

void describe("egress uploads", () => {
  void it("owns each upload until it's served or failed, and aborts one whose Container died", async () => {
    const t = await token();
    const o = await owner();
    const bucket = await mf.getR2Bucket("packs");

    // Served: completed, nothing owned, the object there.
    const served = newKey();
    const s = await started(t, served);
    assert.equal(await o.ownedUploads(), 1);
    const done = await fetch(
      `${egressUrl}/internal/packs/${served}/uploads/${s.uploadId}/complete`,
      {
        method: "POST",
        headers: { "x-githost-egress": t },
        body: JSON.stringify([s.part]),
      },
    );
    assert.equal(done.status, 201);
    assert.equal(await o.ownedUploads(), 0, "served: owned");
    assert.notEqual(await bucket.head(storedPackKey(served)), null);

    // Failed: the engine aborts it, nothing owned, nothing open.
    const failed = newKey();
    const f = await started(t, failed);
    assert.equal(
      (await call(t, "DELETE", `${failed}/uploads/${f.uploadId}`)).status,
      204,
    );
    assert.equal(await o.ownedUploads(), 0, "failed: owned");
    assert.equal(await open(failed, f.uploadId), false, "failed: open");

    // Died: the Container stops calling mid-upload. The row stays and the upload stays open until
    // its deadline (the token's), when the sweep aborts it.
    const died = newKey();
    const d = await started(t, died);
    assert.equal(await o.ownedUploads(), 1, "died: owned");
    assert.equal(await open(died, d.uploadId), true, "died: open");
    const next = await o.sweepUploads(Date.now());
    assert.ok(
      next !== undefined && next > Date.now(),
      "before its deadline: the next sweep at the deadline",
    );
    assert.equal(await o.ownedUploads(), 1, "died: owned before its deadline");
    assert.equal(
      await o.sweepUploads(Date.now() + EGRESS_TOKEN_MS + 60_000),
      undefined,
    );
    assert.equal(await o.ownedUploads(), 0, "died: owned after the sweep");
    assert.equal(
      await open(died, d.uploadId),
      false,
      "died: open after the sweep",
    );
    assert.equal(await bucket.head(storedPackKey(died)), null);
  });

  void it("never stores a fetch's pack: the engine streams it, so the egress refuses its key", async () => {
    const bucket = await mf.getR2Bucket("packs");
    const read = await mintEgress(secrets, REPO, [], false);
    assert.ok(read !== undefined);
    for (const t of [read.token, await token()]) {
      const key = `${REPO}/fetch-${String(seq++)}-1-0.pack`;
      assert.equal((await call(t, "PUT", key, "PACK")).status, 404, "put");
      assert.equal(
        (await call(t, "POST", `${key}/uploads`)).status,
        404,
        "parts",
      );
    }
    assert.deepEqual(
      (await bucket.list({ prefix: "tmp/" })).objects.map((o) => o.key),
      [],
    );
  });

  void it("aborts at most ten a turn, and comes back at once for the rest", async () => {
    const t = await token();
    const o = await owner();
    const ids: { key: string; uploadId: string }[] = [];
    for (let i = 0; i < 13; i++) {
      const key = newKey();
      ids.push({ key, ...(await started(t, key)) });
    }
    assert.equal(await o.ownedUploads(), 13);
    const later = Date.now() + EGRESS_TOKEN_MS + 60_000;
    assert.equal(await o.sweepUploads(later), later, "more due: at once");
    assert.equal(await o.ownedUploads(), 3);
    assert.equal(await o.sweepUploads(later), undefined);
    assert.equal(await o.ownedUploads(), 0);
    for (const u of ids)
      assert.equal(await open(u.key, u.uploadId), false, `${u.key}: open`);
  });
});
