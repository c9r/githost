// BackupEgress (backup-egress.ts) in workerd: the engine Worker built as it deploys and run in Miniflare,
// its egress called as the Container's outbound interception calls it. Its api binding goes to a stand-in
// Worker that passes each call to a local origin, which answers an export's start as githost.ai's edge does: a 25 KB manifest in many chunks with
// pauses between, brotli-encoded when asked for it, else with its length. The answer must reach the
// Container whole, from its first byte, and with its length to check that by (the 03:17 run's
// `live-ci-…-other` got a manifest missing its first ~20 KB; program notebook port-backup-auth.md,
// "The lost start").
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { Miniflare, type WorkerOptions } from "miniflare";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { builtWorker } from "./built-worker.ts";

const DIR = resolve(import.meta.dirname, "..");
const keys = makeKeys();

/** A manifest the size of a small repository's, with the text the 03:17 run's body began inside. */
const MANIFEST = JSON.stringify({
  format: 2,
  tables: Array.from({ length: 120 }, (_, i) => ({
    name: "table_" + String(i),
    columns: ["id", "number", "created_at", "updated_at", "data"],
    rows: i,
  })),
  not_exported: {
    pack_covers:
      "clones' covers, derived from the packs and refs: a restored repository builds its own when a clone asks",
  },
  tail: "y".repeat(6000),
});

let server: Server;
let mf: Miniflare;

/** What each call to the stand-in asked to have its answer encoded as. */
const asked: (string | undefined)[] = [];

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const accept = req.headers["accept-encoding"];
      asked.push(accept);
      const br = accept?.includes("br") === true;
      const plain = Buffer.from(MANIFEST, "utf8");
      const body = br ? brotliCompressSync(plain) : plain;
      res.writeHead(201, {
        "content-type": "application/json",
        ...(br
          ? { "content-encoding": "br" }
          : { "content-length": String(body.length) }),
      });
      // Small chunks, apart: the answer streams through the egress over several reads.
      const step = br ? 256 : 2048;
      let at = 0;
      const next = (): void => {
        if (at >= body.length) {
          res.end();
          return;
        }
        res.write(body.subarray(at, at + step));
        at += step;
        setTimeout(next, 2);
      };
      next();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const a = server.address();
  assert.ok(typeof a === "object" && a !== null);
  const built = await builtWorker(DIR);
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "container",
          compatibilityDate: built.config.compatibilityDate,
          env: {
            Egress: {
              type: "worker" as const,
              worker: built.config.name,
              exportName: "BackupEgress",
              props: { run: true },
            },
          },
          manifest: {
            mainModule: "container.js",
            modules: {
              "container.js": {
                type: "esm",
                // The Container's call, as backup.ts's client makes the export's start.
                contents: `export default {
                  async fetch(req, env) {
                    const res = await env.Egress.fetch("http://githost.internal/api/repos/acceptance%2Fx/export", {
                      method: "POST",
                      headers: { "content-length": "0", "accept-encoding": req.headers.get("accept-encoding") ?? "" },
                    });
                    return Response.json({ status: res.status, length: res.headers.get("content-length"), encoding: res.headers.get("content-encoding"), body: await res.text() });
                  },
                };`,
              },
            },
          },
        },
      },
      withApi(
        workerOptions(built, {
          SERVICE_KEYS: ring,
          SERVICE_PUBLIC_KEYS: keys.servicePublic,
          PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
          RUNNER_GATEWAY: "https://githost.example",
          RUNNER_SECRET: "s".repeat(40),
        }),
      ),
      {
        config: {
          name: "api",
          compatibilityDate: built.config.compatibilityDate,
          manifest: {
            mainModule: "api.js",
            modules: {
              "api.js": {
                type: "esm",
                // api's place: each call passed on to the origin as it came, its headers included.
                contents: `export default {
                  fetch(req) {
                    const u = new URL(req.url);
                    return fetch("http://127.0.0.1:${String(a.port)}" + u.pathname + u.search, {
                      method: req.method, headers: req.headers, body: req.body, redirect: "manual",
                    });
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
  await new Promise((ok) => server.close(ok));
});

/** The engine's options with its api binding on the stand-in Worker. */
function withApi(o: WorkerOptions): WorkerOptions {
  return {
    ...o,
    config: {
      ...o.config,
      env: {
        ...o.config.env,
        ApiService: { type: "worker", worker: "api" },
      },
    },
  };
}

interface Start {
  status: number;
  length: string | null;
  encoding: string | null;
  body: string;
}

/** The Container's view of the export's start, `times` over, accepting what Node's fetch does. */
async function starts(times: number): Promise<Start[]> {
  const out: Start[] = [];
  for (let i = 0; i < times; i++) {
    const res = await mf.dispatchFetch("http://container/", {
      headers: { "accept-encoding": "gzip, deflate, br" },
    });
    const v: unknown = await res.json();
    const status: unknown = Reflect.get(Object(v), "status");
    const length: unknown = Reflect.get(Object(v), "length");
    const encoding: unknown = Reflect.get(Object(v), "encoding");
    const body: unknown = Reflect.get(Object(v), "body");
    assert.ok(typeof status === "number" && typeof body === "string");
    assert.ok(typeof length === "string" || length === null);
    assert.ok(typeof encoding === "string" || encoding === null);
    out.push({ status, length, encoding, body });
  }
  return out;
}

void describe("BackupEgress in workerd", () => {
  void it("hands on an export's start whole, from its first byte, when it streams in pieces", async () => {
    for (const got of await starts(20)) {
      assert.equal(got.status, 201);
      assert.equal(got.body.length, MANIFEST.length);
      assert.equal(got.body, MANIFEST);
    }
  });

  void it("asks the origin for it unencoded, so it arrives with the length it's checked by", async () => {
    asked.length = 0;
    const got = await starts(1);
    assert.deepEqual(asked, ["identity"]);
    assert.deepEqual(
      got.map((g) => [g.encoding, g.length]),
      [[null, String(Buffer.byteLength(MANIFEST, "utf8"))]],
    );
  });
});
