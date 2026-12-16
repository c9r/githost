// hidden.ts in the Workers runtime, on answers that come from the network: which compressed ones it can read,
// and that an answer's length is sent.
import assert from "node:assert/strict";
import {
  createServer,
  get,
  type IncomingMessage,
  type Server,
} from "node:http";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";

const KEY = "made-up-key-0123456789";
/** Long enough that each encoding compresses it, and doesn't just carry it. */
const TEXT = `{"you_sent":"Bearer ${KEY}"}`.repeat(50);
const HOW: Readonly<Record<string, (b: Buffer) => Buffer>> = {
  identity: (b) => b,
  gzip: gzipSync,
  br: brotliCompressSync,
  zstd: zstdCompressSync,
  deflate: deflateSync,
  "x-gzip": gzipSync,
  GZIP: gzipSync,
  "gzip, br": (b) => brotliCompressSync(gzipSync(b)),
};

let service: Server;
let mf: Miniflare;
let origin: URL;

before(async () => {
  service = createServer((req, res) => {
    const how = decodeURIComponent((req.url ?? "").slice(1));
    const body = HOW[how]?.(Buffer.from(TEXT)) ?? Buffer.from("?");
    res.writeHead(200, {
      "content-length": body.length,
      ...(how === "identity" ? {} : { "content-encoding": how }),
    });
    res.end(body);
  });
  await new Promise<void>((ok) => service.listen(0, "127.0.0.1", ok));
  const address = service.address();
  assert.ok(typeof address === "object" && address !== null);
  const built = await build({
    stdin: {
      contents: `import { hidden } from "./hidden.ts";
        export default {
          async fetch(request) {
            const { pathname } = new URL(request.url);
            const answer = await fetch("http://127.0.0.1:${String(address.port)}" + pathname);
            return hidden(answer, [${JSON.stringify(KEY)}], (n) => new FixedLengthStream(n)) ?? new Response("refused", { status: 502 });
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
          name: "hidden",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "hidden.js",
            modules: {
              "hidden.js": {
                type: "esm",
                contents: built.outputFiles[0]?.text ?? "",
              },
            },
          },
        },
      },
    ],
    cf: false,
    enableDevRegistry: false,
  });
  origin = await mf.ready;
});

after(async () => {
  await mf.dispose();
  service.close();
});

void describe("an answer from the network, in the Workers runtime", () => {
  for (const how of Object.keys(HOW))
    void it("never has the key when it's " + how, async () => {
      const answer = await mf.dispatchFetch(
        "http://hidden/" + encodeURIComponent(how),
      );
      const text = await answer.text();
      if (["identity", "gzip", "br"].includes(how)) {
        assert.equal(text, TEXT.replaceAll(KEY, "*".repeat(KEY.length)));
        assert.equal(answer.headers.get("content-encoding"), null);
      } else assert.equal(answer.status, 502);
    });

  void it("is sent with its length", async () => {
    // With node:http: fetch asks for a compressed answer, which has another length.
    const answer = await new Promise<IncomingMessage>((ok, no) => {
      get(new URL("/identity", origin), ok).on("error", no);
    });
    answer.resume();
    assert.equal(answer.headers["content-length"], String(TEXT.length));
  });
});
