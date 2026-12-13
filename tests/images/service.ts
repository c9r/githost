// An image host standing in for the web's (shields.io, a CDN, someone's server), for the image
// proxy (apps/gateway/src/imageproxy.ts). It serves a few images and the ways a host can go wrong,
// and records what each request carried, so a test can see that nothing of the viewer's went out.
//
// Used in two ways: the gateway's unit tests route `https://images.test` to `handle` through
// miniflare's outboundService (apps/gateway/vitest.config.ts), and `node tests/images/service.ts
// --port N` serves it natively for a local serve (with GITHOST's IMAGE_PROXY_PRIVATE_TARGETS=allow,
// since it's on loopback), for screenshots of READMEs with external images.
//
// Routes:
// - GET /dot.png, /light.png, /dark.png → small PNGs (a dot; a light and a dark swatch, for
//   <picture> following the theme), max-age=600
// - GET /logo.svg → an SVG (with a script, which must never run)
// - GET /page.html → text/html (not an image)
// - GET /huge.png → image/png past 5 MiB, with no Content-Length
// - GET /redirect/<n>/<path> → n redirects, then <path>
// - GET /gone → 404
// - GET /seen → what the requests so far carried: [{path, cookie, referer, authorization}]

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { fileURLToPath } from "node:url";

/** One request as the host saw it. */
export interface Seen {
  path: string;
  cookie: string | undefined;
  referer: string | undefined;
  authorization: string | undefined;
}

/** A 1×1 PNG of one color (RGB), built by hand: signature, IHDR, IDAT (stored deflate), IEND. */
function png(r: number, g: number, b: number, size = 1): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++)
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (const x of bytes) c = (crcTable[(c ^ x) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const u32 = (n: number) => [
    (n >>> 24) & 255,
    (n >>> 16) & 255,
    (n >>> 8) & 255,
    n & 255,
  ];
  const chunk = (type: string, data: number[]) => {
    const td = new Uint8Array([...new TextEncoder().encode(type), ...data]);
    return [...u32(data.length), ...td, ...u32(crc(td))];
  };
  // Raw scanlines: a filter byte (0) then RGB for each pixel.
  const raw: number[] = [];
  for (let y = 0; y < size; y++) {
    raw.push(0);
    for (let x = 0; x < size; x++) raw.push(r, g, b);
  }
  let a = 1;
  let bsum = 0;
  for (const x of raw) {
    a = (a + x) % 65521;
    bsum = (bsum + a) % 65521;
  }
  const len = raw.length;
  const deflate = [
    0x78,
    0x01,
    1,
    len & 255,
    len >>> 8,
    ~len & 255,
    (~len >>> 8) & 255,
    ...raw,
    ...u32((bsum << 16) | a),
  ];
  return new Uint8Array([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...chunk("IHDR", [...u32(size), ...u32(size), 8, 2, 0, 0, 0]),
    ...chunk("IDAT", deflate),
    ...chunk("IEND", []),
  ]);
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><script>parent.postMessage("svg ran", "*")</script><circle cx="20" cy="20" r="18" fill="#2f81f7"/></svg>`;

export class ImageHost {
  readonly seen: Seen[] = [];
  readonly origin: string;
  constructor(origin: string) {
    this.origin = origin;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    this.seen.push({
      path,
      cookie: req.headers.get("cookie") ?? undefined,
      referer: req.headers.get("referer") ?? undefined,
      authorization: req.headers.get("authorization") ?? undefined,
    });
    const image = (body: Uint8Array | string, type: string) =>
      new Response(body, {
        headers: {
          "content-type": type,
          "cache-control": "public, max-age=600",
        },
      });
    const redirect = /^\/redirect\/(\d+)(\/.*)$/.exec(path);
    if (redirect !== null) {
      const n = Number(redirect[1]);
      const rest = redirect[2] ?? "/";
      return new Response(null, {
        status: 302,
        headers: { location: n > 1 ? `/redirect/${n - 1}${rest}` : rest },
      });
    }
    switch (path) {
      case "/dot.png":
        return image(png(47, 129, 247), "image/png");
      case "/light.png":
        return image(png(240, 240, 240, 8), "image/png");
      case "/dark.png":
        return image(png(30, 30, 30, 8), "image/png");
      case "/logo.svg":
        return image(SVG, "image/svg+xml; charset=utf-8");
      case "/page.html":
        return new Response("<p>not an image</p>", {
          headers: { "content-type": "text/html" },
        });
      case "/huge.png": {
        // Past 5 MiB in 64 KiB pieces, and no Content-Length (a stream says nothing in advance).
        let left = 5 * 1024 * 1024 + 1;
        const body = new ReadableStream<Uint8Array>({
          pull(c) {
            if (left <= 0) return c.close();
            const n = Math.min(left, 65536);
            left -= n;
            c.enqueue(new Uint8Array(n));
          },
        });
        return new Response(body, { headers: { "content-type": "image/png" } });
      }
      case "/seen":
        return Response.json(this.seen);
      default:
        return new Response("not found", { status: 404 });
    }
  }
}

// `node tests/images/service.ts --port N`: serve it on loopback.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--port");
  const port = Number(i >= 0 ? process.argv[i + 1] : "0");
  const host = new ImageHost(`http://127.0.0.1:${port}`);
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const headers = new Headers();
    for (let k = 0; k + 1 < req.rawHeaders.length; k += 2)
      headers.append(req.rawHeaders[k] ?? "", req.rawHeaders[k + 1] ?? "");
    const r = await host.handle(
      new Request(`http://127.0.0.1${req.url ?? "/"}`, { headers }),
    );
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  };
  const server = createServer((req, res) => {
    serve(req, res).catch((e: unknown) => {
      res.writeHead(500);
      res.end(String(e));
    });
  });
  server.listen(port, "127.0.0.1", () => {
    const a = server.address();
    console.log(
      `images listening on ${typeof a === "object" && a !== null ? a.port : port}`,
    );
  });
}
