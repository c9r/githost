// The key door in the Workers runtime as KeyDoor runs it (index.ts): keyEgress, with egressSend's own
// fetch going out to a service. The service here is another Worker, reached as the internet is (Miniflare's
// outboundService), so what the runtime does to an answer on its way back is the runtime's own.
//
// What Cloudflare's edge does between the two isn't here: there it unpacks an answer the door asked for
// plain, and drops content-length as it does (program projects/keys/notebooks/door.md, measured).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import * as KeyPlace from "@githost/lib/key-place";
import { sealBox } from "@githost/lib/sealed-box";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";
import { x25519Ring } from "../../../config/keys.ts";

const HOST = "registry.example.com";
const REAL = "made-up-real-key-0123456789abcdef";
const STAND_IN = "made-up-stand-in-0123456789abcdef";
const FILE = Buffer.from(
  Array.from({ length: 2000 }, (_, i) => String(i % 10)).join(""),
);
const TEXT = `{"package":"x","you_sent":"Bearer ${REAL}","pad":"${"y".repeat(500)}"}`;
const ring = x25519Ring("k1");
const PLACE: KeyPlace.Place = {
  hosts: [HOST],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: [{ name: "any read", method: "GET", path: "/**" }],
};

let mf: Miniflare;

/** The service: what it was sent, in headers, and each kind of answer. */
const SERVICE = `
const GZ = Uint8Array.from(${JSON.stringify([...gzipSync(TEXT.replace(REAL, "not-the-key"))])});
const FILE = new TextEncoder().encode(${JSON.stringify(FILE.toString())});
const TEXT = ${JSON.stringify(TEXT)};
export default {
  async fetch(request) {
    const auth = request.headers.get("authorization");
    const saw = {
      "x-saw-accept-encoding": request.headers.get("accept-encoding") ?? "",
      // Whether the key came, never the key: the door stars it out of headers too.
      "x-saw-key": auth === null ? "none" : auth === "Bearer " + ${JSON.stringify(REAL)} ? "the key" : "something else",
    };
    const path = new URL(request.url).pathname;
    // Said outright, as a service's server does on the wire: a Worker's own answer to a binding leaves it out.
    const sized = (body) => ({ "content-length": String(body.length) });
    if (path === "/gz")
      return new Response(GZ, { headers: { ...saw, ...sized(GZ), "content-encoding": "gzip", "content-type": "application/json" }, encodeBody: "manual" });
    if (path === "/echo")
      return new Response(TEXT, { headers: { ...saw, ...sized(new TextEncoder().encode(TEXT)), "content-type": "application/json" } });
    if (path === "/file") {
      const m = /^bytes=(\\d+)-(\\d+)$/.exec(request.headers.get("range") ?? "");
      if (m === null) return new Response(FILE, { headers: { ...saw, ...sized(FILE) } });
      const [from, to] = [Number(m[1]), Number(m[2])];
      const part = FILE.slice(from, to + 1);
      return new Response(part, {
        status: 206,
        headers: { ...saw, ...sized(part), "content-range": "bytes " + from + "-" + to + "/" + FILE.length },
      });
    }
    return new Response("no such page", { status: 404 });
  },
};`;

before(async () => {
  const box = await sealBox(
    JSON.stringify(ring.public),
    KeyPlace.boxContext("r1.k1", PLACE),
    REAL,
  );
  const door = await build({
    stdin: {
      contents: `import { egressSend, keyEgress } from "./key-egress.ts";
        export default {
          async fetch(request) {
            // What the door answered, read here: a client outside the runtime decodes and drops headers.
            const answer = await keyEgress(request, {
              who: "agent 7",
              host: ${JSON.stringify(HOST)},
              standIns: [{ key: "r1.k1", standIn: ${JSON.stringify(STAND_IN)} }],
              opens: ${JSON.stringify(JSON.stringify(ring.ring))},
              ask: async () => ({ may: true, box: ${JSON.stringify(box)}, where: ${JSON.stringify(PLACE)} }),
              send: egressSend,
              sized: (n) => new FixedLengthStream(n),
            });
            const bytes = new Uint8Array(await answer.arrayBuffer());
            return Response.json({
              status: answer.status,
              headers: Object.fromEntries(answer.headers),
              body: [...bytes],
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
  const worker = (name: string, contents: string) => ({
    name,
    compatibilityDate: COMPATIBILITY_DATE,
    manifest: {
      mainModule: name + ".js",
      modules: { [name + ".js"]: { type: "esm" as const, contents } },
    },
  });
  mf = new Miniflare({
    workers: [
      {
        config: worker("door", door.outputFiles[0]?.text ?? ""),
        dev: { outboundService: { type: "worker", worker: "service" } },
      },
      { config: worker("service", SERVICE) },
    ],
    cf: false,
    enableDevRegistry: false,
  } as never);
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

interface Answered {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Buffer;
}

async function through(
  path: string,
  headers: Record<string, string> = {},
): Promise<Answered> {
  const response = await mf.dispatchFetch("https://" + HOST + path, {
    headers,
  });
  const read = (await response.json()) as {
    status: number;
    headers: Record<string, string>;
    body: number[];
  };
  return { ...read, bytes: Buffer.from(read.body) };
}

void describe("the key door, sending with egressSend", () => {
  void it("hands a call with no stand-in its answer compressed once, as the service sent it, with a true header", async () => {
    const { headers, bytes } = await through("/gz", {
      "accept-encoding": "gzip",
    });
    assert.equal(headers["x-saw-key"], "none");
    assert.equal(headers["content-encoding"], "gzip");
    assert.equal(headers["content-length"], String(bytes.length));
    assert.deepEqual([bytes[0], bytes[1]], [0x1f, 0x8b]);
    assert.equal(
      gunzipSync(bytes).toString(),
      TEXT.replace(REAL, "not-the-key"),
    );
  });

  void it("sends the key, asks for the answer plain, and stars the key out of it", async () => {
    const { headers, bytes } = await through("/echo", {
      authorization: "Bearer " + STAND_IN,
      "accept-encoding": "gzip, br",
    });
    assert.equal(headers["x-saw-key"], "the key");
    assert.equal(headers["x-saw-accept-encoding"], "identity");
    assert.equal(headers["content-encoding"], undefined);
    assert.equal(bytes.toString(), TEXT.replace(REAL, "*".repeat(REAL.length)));
    assert.equal(headers["content-length"], String(bytes.length));
  });

  void it("passes a ranged download through with its range and a true length", async () => {
    const { status, headers, bytes } = await through("/file", {
      authorization: "Bearer " + STAND_IN,
      range: "bytes=100-199",
    });
    assert.equal(status, 206);
    assert.equal(headers["x-saw-key"], "the key");
    assert.equal(
      headers["content-range"],
      "bytes 100-199/" + String(FILE.length),
    );
    assert.equal(headers["content-length"], "100");
    assert.deepEqual(bytes, FILE.subarray(100, 200));
  });
});
