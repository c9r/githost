// The backup bucket through BackupEgress in the Workers runtime, as BackupEgress runs it (index.ts):
// backupEgress with backupBucket (src/backup-r2.ts) on Miniflare's R2, the answers read from outside
// the runtime as the Container reads them. What Node's tests can't show: that a HEAD's size arrives
// (workerd decides a null body's content-length itself, so the size has its own header, and a size
// read as 0 would send every stored pack again, into the bucket lock's refusal: rev-eng), and that
// a body goes into R2 through a FixedLengthStream whole, in one write and in parts; that R2 refuses
// a whole write whose sha256 isn't the one stated, and keeps it for a HEAD; that a part is hashed as it
// streams through; and that a HEAD of an object written in parts reads it back and hashes it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  CONTENT_DIGEST,
  contentDigest,
  sha256OfDigest,
} from "@githost/lib/content-digest";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";

const HOST = "githost.example";
const AT = `http://githost.internal/bucket/${HOST}`;
/** R2's least part but the last. */
const MIN_PART = 5 * 2 ** 20;

let mf: Miniflare;

before(async () => {
  const bundled = await build({
    stdin: {
      contents: `import { backupEgress } from "./backup-egress.ts";
        import { backupBucket } from "./backup-r2.ts";
        export default {
          fetch(request, env) {
            return backupEgress(request, {
              run: true,
              api: {
                ApiService: { fetch: () => Promise.resolve(new Response("no api here", { status: 500 })) },
                origin: "https://${HOST}",
                seal: () => Promise.resolve("sealed"),
              },
              host: "${HOST}",
              bucket: backupBucket(env.backups),
              heard: () => Promise.resolve(),
              report: () => Promise.resolve(),
            });
          },
        };`,
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
  });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "egress",
          compatibilityDate: COMPATIBILITY_DATE,
          env: { backups: { type: "r2", name: "backups" } },
          manifest: {
            mainModule: "egress.js",
            modules: {
              "egress.js": {
                type: "esm",
                contents: bundled.outputFiles[0]?.text ?? "",
              },
            },
          },
        },
      },
    ],
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

/** Bytes of a given length that differ along their length. */
const bytesOf = (n: number): Buffer => {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 8)) & 0xff;
  return b;
};
const sha = (b: Uint8Array): string =>
  createHash("sha256").update(b).digest("hex");

async function call(
  method: string,
  path: string,
  body?: Buffer | string,
  /** The sha256 to state: the body's own unless given. */
  stated?: string,
): Promise<Response> {
  const size =
    body === undefined
      ? {}
      : {
          "content-length": String(Buffer.byteLength(body)),
          [CONTENT_DIGEST]: contentDigest(stated ?? sha(Buffer.from(body))),
        };
  const r = await mf.dispatchFetch(AT + path, {
    method,
    headers: size,
    ...(body === undefined ? {} : { body }),
  });
  return new Response(method === "HEAD" ? null : await r.arrayBuffer(), r);
}

void describe("the backup bucket in workerd", () => {
  void it("answers a HEAD with the object's size, and a GET with its bytes, after a write", async () => {
    const pack = bytesOf(1_000_003);
    const put = await call("PUT", "/packs/2026-12-14/acme/pin/1.pack", pack);
    assert.equal(put.status, 200);
    const head = await call("HEAD", "/packs/2026-12-14/acme/pin/1.pack");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("x-object-size"), String(pack.length));
    assert.equal(sha256OfDigest(head.headers.get(CONTENT_DIGEST)), sha(pack));
    const got = await call("GET", "/packs/2026-12-14/acme/pin/1.pack");
    assert.equal(sha(new Uint8Array(await got.arrayBuffer())), sha(pack));
    assert.equal(
      (await call("HEAD", "/packs/2026-12-14/acme/pin/2.pack")).status,
      404,
    );
  });

  void it("puts a write in parts together whole: a full part and a short last one", async () => {
    const key = "/packs/2026-12-14/acme/big/1.pack";
    const begun = await call("POST", key + "?uploads", "");
    const { uploadId } = (await begun.json()) as { uploadId: string };
    const first = bytesOf(MIN_PART);
    const last = bytesOf(7);
    const parts = [];
    for (const [n, b] of [first, last].entries()) {
      const r = await call(
        "PUT",
        `${key}?uploadId=${encodeURIComponent(uploadId)}&partNumber=${String(n + 1)}`,
        b,
      );
      assert.equal(r.status, 200);
      parts.push(await r.json());
    }
    const done = await call(
      "POST",
      `${key}?uploadId=${encodeURIComponent(uploadId)}`,
      JSON.stringify({ parts }),
    );
    assert.equal(done.status, 200);
    const head = await call("HEAD", key);
    assert.equal(head.headers.get("x-object-size"), String(MIN_PART + 7));
    // R2 keeps no sha256 of a write in parts: the HEAD read it back and hashed it.
    assert.equal(
      sha256OfDigest(head.headers.get(CONTENT_DIGEST)),
      sha(Buffer.concat([first, last])),
    );
    const whole = Buffer.concat([first, last]);
    const got = new Uint8Array(await (await call("GET", key)).arrayBuffer());
    assert.equal(sha(got), sha(whole));

    // Read back in ranges, as bindingTarget reads a large pack: one across the parts' seam, and one
    // that runs past the end, which R2 gives what there is of.
    const ranged = async (range: string) => {
      const r = await mf.dispatchFetch(AT + key, { headers: { range } });
      return {
        status: r.status,
        range: r.headers.get("content-range"),
        size: r.headers.get("x-object-size"),
        body: Buffer.from(await r.arrayBuffer()),
      };
    };
    const seam = await ranged(
      `bytes=${String(MIN_PART - 3)}-${String(MIN_PART + 2)}`,
    );
    assert.equal(seam.status, 206);
    assert.equal(
      seam.range,
      `bytes ${String(MIN_PART - 3)}-${String(MIN_PART + 2)}/${String(MIN_PART + 7)}`,
    );
    assert.equal(seam.size, String(MIN_PART + 7));
    assert.ok(seam.body.equals(whole.subarray(MIN_PART - 3, MIN_PART + 3)));
    const tail = await ranged(
      `bytes=${String(MIN_PART)}-${String(MIN_PART + 99)}`,
    );
    assert.equal(tail.status, 206);
    assert.equal(
      tail.range,
      `bytes ${String(MIN_PART)}-${String(MIN_PART + 6)}/${String(MIN_PART + 7)}`,
    );
    assert.ok(tail.body.equals(last));
    // Wholly past the end: none of it, said as 416 with the size, not an error from R2.
    const past = await ranged(
      `bytes=${String(MIN_PART + 7)}-${String(MIN_PART + 8)}`,
    );
    assert.equal(past.status, 416);
    assert.equal(past.range, `bytes */${String(MIN_PART + 7)}`);
    const first1m = await ranged(`bytes=0-${String(2 ** 20 - 1)}`);
    assert.equal(first1m.body.length, 2 ** 20);
    assert.ok(first1m.body.equals(whole.subarray(0, 2 ** 20)));
  });

  void it("stores nothing whose bytes aren't the sha256 stated: a whole write R2 refuses, a part the egress does", async () => {
    const key = "/packs/2026-12-14/acme/pin/3.pack";
    const pack = bytesOf(70_001);
    const wrong = sha(bytesOf(70_002));
    assert.equal((await call("PUT", key, pack, wrong)).status, 502);
    assert.equal((await call("HEAD", key)).status, 404);
    const parts = key + "x";
    const begun = await call("POST", parts + "?uploads", "");
    const { uploadId } = (await begun.json()) as { uploadId: string };
    const part = `${parts}?uploadId=${encodeURIComponent(uploadId)}&partNumber=1`;
    assert.equal((await call("PUT", part, pack, wrong)).status, 502);
    assert.equal((await call("PUT", part, pack)).status, 200);
  });
});
