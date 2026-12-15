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
