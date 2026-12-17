// A soak of the key door in workerd: many ~1 MB answers through keyEgress (stand-in sent, so starring runs),
// streamed back whole, each compared by hash with what the service sent. Not a test the suite runs.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import * as KeyPlace from "@githost/lib/key-place";
import { sealBox } from "@githost/lib/sealed-box";
import { COMPATIBILITY_DATE } from "../../../../config/worker-config.ts";
import { x25519Ring } from "../../../../config/keys.ts";

const HOST = "registry.example.com";
const REAL = "made-up-real-key-0123456789abcdef";
const STAND_IN = "made-up-stand-in-0123456789abcdef";
const N = Number(process.argv[2] ?? 2000);
const LANES = Number(process.argv[3] ?? 16);
const SIZE = 1_200_000;
const ring = x25519Ring("k1");
const PLACE: KeyPlace.Place = {
  hosts: [HOST],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: [{ name: "any read", method: "GET", path: "/**" }],
};

// The service: a body made from its path's seed, sent in uneven chunks, some after a pause.
const SERVICE = `
function bodyOf(seed) {
  const b = new Uint8Array(${SIZE});
  let x = seed >>> 0 || 1;
  for (let i = 0; i < b.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; b[i] = x & 255; }
  return b;
}
export default {
  async fetch(request) {
    const seed = Number(new URL(request.url).pathname.slice(1));
    const b = bodyOf(seed);
    let at = 0, n = 0;
    const stream = new ReadableStream({
      async pull(c) {
        if (at >= b.length) { c.close(); return; }
        const size = [4096, 1000, 16384, 7, 65536, 4095][n++ % 6];
        if (n % 5 === 0) await new Promise((r) => setTimeout(r, 1));
        c.enqueue(b.slice(at, at + size)); at += size;
      },
    });
    return new Response(stream, { headers: { "content-length": String(b.length), "content-type": "application/octet-stream" } });
  },
};`;

function bodyOf(seed: number): Uint8Array {
  const b = new Uint8Array(SIZE);
  let x = seed >>> 0 === 0 ? 1 : seed >>> 0;
  for (let i = 0; i < b.length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    b[i] = x & 255;
  }
  return b;
}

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
          return await keyEgress(request, {
            who: "agent 7",
            host: ${JSON.stringify(HOST)},
            standIns: [{ key: "r1.k1", standIn: ${JSON.stringify(STAND_IN)} }],
            opens: ${JSON.stringify(JSON.stringify(ring.ring))},
            ask: async () => ({ may: true, box: ${JSON.stringify(box)}, where: ${JSON.stringify(PLACE)} }),
            send: egressSend,
            sized: (n) => new FixedLengthStream(n),
          });
        },
      };`,
    resolveDir: fileURLToPath(new URL("../../src", import.meta.url)),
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
const mf = new Miniflare({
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

const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
let next = 0;
let bad = 0;
let done = 0;
async function lane(): Promise<void> {
  while (next < N) {
    const seed = (next++ % 97) + 1;
    const want = hex(bodyOf(seed));
    const r = await mf.dispatchFetch(`https://${HOST}/${seed}`, {
      headers: { authorization: "Bearer " + STAND_IN },
    });
    const got = new Uint8Array(await r.arrayBuffer());
    done++;
    if (got.length !== SIZE || hex(got) !== want) {
      bad++;
      console.log(`bad: seed ${seed}, ${got.length} bytes`);
    }
  }
}
const t = Date.now();
await Promise.all(Array.from({ length: LANES }, lane));
console.log(JSON.stringify({ done, bad, lanes: LANES, ms: Date.now() - t }));
await mf.dispose();
