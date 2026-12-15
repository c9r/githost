// The image proxy (src/lib/image-proxy): how web signs the renderer's markers as it serves rendered
// Markdown, what `/-/img/` verifies, what it fetches and sends upstream, its KV cache, and the
// subrequests each request makes. Upstream is a stand-in Fetcher answering for public names, so no
// test needs a private address let through.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  imageProxy,
  MAX_BYTES,
  MAX_HOPS,
  type AssetStore,
  type Fetcher,
} from "../src/lib/image-proxy/serve.ts";
import {
  expiryFor,
  imageMarkerSigner,
  importImageProxyRing,
  markerFor,
  safeCut,
  signImageMarkers,
  signedPath,
  verifyProxyPath,
  type ImageProxyRing,
} from "../src/lib/image-proxy/sign.ts";

const key = (fill: number) => Buffer.alloc(32, fill).toString("base64");
const RING_JSON = JSON.stringify([{ kid: "k1", key: key(1) }]);
const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const DAY = 86_400_000;
const ring = (json = RING_JSON) => importImageProxyRing(json);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The b64url URL of a marker. */
const b64Of = (marker: string) => marker.slice("/-/img/-/".length);

async function signed(
  url: string,
  r?: ImageProxyRing,
  now = NOW,
): Promise<string> {
  const path = await signedPath(
    r ?? (await ring()),
    b64Of(markerFor(url)),
    now,
  );
  assert.ok(path !== undefined);
  return path;
}

void describe("markers and signing", () => {
  void test("the renderer's marker is the engine's vector", () => {
    // crates/engine/src/markdown.rs, after plat-pack's engine port (unsigned markers).
    assert.equal(
      markerFor("https://img.example/a.png"),
      "/-/img/-/aHR0cHM6Ly9pbWcuZXhhbXBsZS9hLnBuZw",
    );
  });

  void test("a signed path names its kid and the end of the day eight days on", async () => {
    const path = await signed("https://img.example/a.png");
    const exp = expiryFor(NOW);
    assert.match(
      path,
      new RegExp(
        `^/-/img/k1\\.${exp}\\.[A-Za-z0-9_-]{22}/aHR0cHM6Ly9pbWcuZXhhbXBsZS9hLnBuZw$`,
      ),
    );
    assert.equal(exp % 86_400, 0);
    assert.ok(exp * 1000 - NOW > 8 * DAY && exp * 1000 - NOW <= 9 * DAY);
    // The same all day: pages served on one day carry one URL per image.
    assert.equal(
      await signed("https://img.example/a.png", undefined, NOW + 8 * 3_600_000),
      path,
    );
  });

  void test("signs every marker in a page, in src and srcset, and nothing else", async () => {
    const a = markerFor("https://img.example/a.png");
    const b = markerFor("https://img.example/b.png?x=1");
    const html = `<p><img src="${a}" alt=""><img srcset="${a} 1x, ${b} 2x"></p><a href="/-/img/k1">x</a>`;
    const out = await signImageMarkers(html, await ring(), NOW);
    assert.ok(!out.includes("/-/img/-/"));
    assert.equal(out.match(/\/-\/img\/k1\./g)?.length, 3);
    assert.ok(out.endsWith(`<a href="/-/img/k1">x</a>`));
  });

  void test("without a key the markers stay as they are (and get the 403)", async () => {
    const html = `<img src="${markerFor("https://img.example/a.png")}">`;
    assert.equal(await signImageMarkers(html, await ring(""), NOW), html);
    assert.equal(
      await signImageMarkers(html, await ring("not json"), NOW),
      html,
    );
  });

  void test("a ring leaves out malformed and short keys, and kid '-'", async () => {
    const r = await ring(
      JSON.stringify([
        { kid: "short", key: Buffer.alloc(16, 1).toString("base64") },
        { kid: "-", key: key(2) },
        { kid: 7, key: key(3) },
        { kid: "ok", key: key(4) },
        { kid: "ok", key: key(5) },
      ]),
    );
    assert.deepEqual(
      r.map((k) => k.kid),
      ["ok"],
    );
  });

  void test("streamed in any chunks, a page signs as it does whole", async () => {
    const r = await ring();
    const html = `<p>a</p><img src="${markerFor("https://img.example/a.png")}"><img src="${markerFor("https://img.example/long/" + "x".repeat(200))}"><p>/-/im</p>`;
    const whole = await signImageMarkers(html, r, NOW);
    for (let size = 1; size <= 40; size += 3) {
      const chunks: string[] = [];
      for (let i = 0; i < html.length; i += size)
        chunks.push(html.slice(i, i + size));
      const stream = new ReadableStream<string>({
        start(c) {
          for (const x of chunks) c.enqueue(x);
          c.close();
        },
      }).pipeThrough(imageMarkerSigner(r, NOW));
      let out = "";
      for await (const part of stream) out += part;
      assert.equal(out, whole, `chunks of ${size}`);
    }
  });

  void test("safeCut holds back only what may be a marker", () => {
    assert.equal(safeCut("abc"), 3);
    assert.equal(safeCut("abc/-/i"), 3);
    assert.equal(safeCut("abc/-/img/-/aGk"), 3);
    assert.equal(safeCut('abc/-/img/-/aGk"'), 16);
    assert.equal(safeCut("abc/-/img/-/"), 3);
    assert.equal(safeCut('abc/-/img/-/aGk"/-/'), 16);
  });
});

void describe("verifying", () => {
  void test("a signed path names its URL", async () => {
    const r = await ring();
    assert.deepEqual(
      await verifyProxyPath(r, await signed("https://img.example/a.png"), NOW),
      {
        url: "https://img.example/a.png",
      },
    );
  });

  void test("refuses markers, other URLs, other keys and past or far expiries", async () => {
    const r = await ring();
    const path = await signed("https://img.example/a.png");
    const [, , , head, url] = path.split("/");
    const [kid, exp, mac] = head!.split(".");
    const other = b64Of(markerFor("https://img.example/b.png"));
    const no = { refused: "unsigned" };
    assert.deepEqual(
      await verifyProxyPath(r, markerFor("https://img.example/a.png"), NOW),
      no,
    );
    assert.deepEqual(
      await verifyProxyPath(r, `/-/img/${kid}.${exp}.${mac}/${other}`, NOW),
      no,
    );
    assert.deepEqual(
      await verifyProxyPath(
        r,
        `/-/img/${kid}.${Number(exp) + 86_400}.${mac}/${url}`,
        NOW,
      ),
      no,
    );
    assert.deepEqual(
      await verifyProxyPath(
        await ring(JSON.stringify([{ kid: "k1", key: key(9) }])),
        path,
        NOW,
      ),
      no,
    );
    assert.deepEqual(await verifyProxyPath(r, path, Number(exp) * 1000), {
      refused: "expired",
    });
    // Signed honestly, but for further off than any URL is signed for.
    const far = await signedPath(r, url!, NOW + 30 * DAY);
    assert.deepEqual(await verifyProxyPath(r, far!, NOW), {
      refused: "expired",
    });
  });

  void test("a rotated ring still verifies the old key's URLs, and signs with the new", async () => {
    const old = await signed("https://img.example/a.png");
    const rotated = await ring(
      JSON.stringify([
        { kid: "k2", key: key(2) },
        { kid: "k1", key: key(1) },
      ]),
    );
    assert.deepEqual(await verifyProxyPath(rotated, old, NOW), {
      url: "https://img.example/a.png",
    });
    assert.match(
      await signed("https://img.example/a.png", rotated),
      /^\/-\/img\/k2\./,
    );
  });
});

/** A KV stand-in that counts its calls. */
function store(): AssetStore & {
  gets: number;
  puts: number;
  size: () => number;
} {
  const m = new Map<
    string,
    { value: ArrayBuffer; metadata: unknown; ttl: number }
  >();
  return {
    gets: 0,
    puts: 0,
    size: () => m.size,
    async getWithMetadata<M>(k: string) {
      this.gets++;
      const e = m.get(k);
      return { value: e?.value ?? null, metadata: (e?.metadata as M) ?? null };
    },
    async put(k, value, o) {
      this.puts++;
      assert.ok(o.expirationTtl >= 60);
      m.set(k, { value, metadata: o.metadata, ttl: o.expirationTtl });
    },
  };
}

interface Seen {
  url: string;
  headers: Headers;
}

/** An image host answering for public names: `routes` by URL. */
function host(
  routes: Record<string, () => Response>,
): Fetcher & { seen: Seen[] } {
  const seen: Seen[] = [];
  const f = async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers) });
    const r = routes[url];
    return r === undefined ? new Response("no", { status: 404 }) : r();
  };
  return Object.assign(f, { seen });
}

const png = (cc = "max-age=600") =>
  new Response(PNG, {
    headers: { "content-type": "image/png", "cache-control": cc },
  });

async function get(
  path: string,
  send: Fetcher,
  kv = store(),
  method = "GET",
): Promise<{ res: Response; used: string[]; kept: Promise<unknown>[] }> {
  const used: string[] = [];
  const kept: Promise<unknown>[] = [];
  const res = await imageProxy(method, path, {
    ring: await ring(),
    store: kv,
    send,
    now: NOW,
    spend: (w) => used.push(w),
    keep: (p) => kept.push(p),
  });
  await Promise.all(kept);
  return { res, used, kept };
}

void describe("/-/img/", () => {
  void test("serves a signed image, sends nothing of the viewer's, and keeps it in KV", async () => {
    const url = "https://img.example/dot.png";
    const up = host({ [url]: () => png() });
    const kv = store();
    const { res, used } = await get(await signed(url), up, kv);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("cache-control"), "public, max-age=600");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
    // Miss: the KV read, one fetch, the KV write.
    assert.equal(used.length, 3);
    assert.equal(up.seen.length, 1);
    const h = up.seen[0]!.headers;
    assert.equal(h.get("cookie"), null);
    assert.equal(h.get("authorization"), null);
    assert.equal(h.get("referer"), null);
    assert.equal(h.get("user-agent"), "githost-image-proxy");
    // A hit, under the URL a page signed yesterday: one KV read, no fetch.
    const again = await get(await signed(url, undefined, NOW - DAY), up, kv);
    assert.equal(again.res.status, 200);
    assert.deepEqual(new Uint8Array(await again.res.arrayBuffer()), PNG);
    assert.equal(again.used.length, 1);
    assert.equal(up.seen.length, 1);
    assert.equal(kv.size(), 1);
  });

  void test("refuses what isn't signed with a placeholder, and fetches nothing", async () => {
    const up = host({});
    const marker = await get(markerFor("https://img.example/a.png"), up);
    assert.equal(marker.res.status, 403);
    assert.equal(marker.res.headers.get("content-type"), "image/svg+xml");
    assert.equal(
      marker.res.headers.get("x-githost-image-refused"),
      "not a signed image URL",
    );
    assert.deepEqual(marker.used, []);
    const exp = expiryFor(NOW);
    const late = await imageProxy(
      "GET",
      await signed("https://img.example/a.png"),
      {
        ring: await ring(),
        store: store(),
        send: up,
        now: exp * 1000,
        spend: () => undefined,
        keep: () => undefined,
      },
    );
    assert.equal(late.status, 410);
    assert.equal(up.seen.length, 0);
  });

  void test("HEAD answers without a body; other methods are refused", async () => {
    const url = "https://img.example/h.png";
    const { res } = await get(
      await signed(url),
      host({ [url]: () => png() }),
      store(),
      "HEAD",
    );
    assert.equal(res.status, 200);
    assert.equal(res.body, null);
    const post = await get(await signed(url), host({}), store(), "POST");
    assert.equal(post.res.status, 405);
  });

  void test("never fetches a private address, however it's written", async () => {
    for (const url of [
      "http://127.0.0.1/a.png",
      "http://2130706433/a.png",
      "http://[::1]/a.png",
      "http://169.254.169.254/latest",
      "http://intranet/a.png",
      "http://printer.local/a.png",
      "file:///etc/passwd",
    ]) {
      const up = host({});
      const { res } = await get(await signed(url), up);
      assert.ok(res.status === 403 || res.status === 400, url);
      assert.equal(up.seen.length, 0, url);
    }
  });

  void test("follows at most two redirects, each checked and counted", async () => {
    const a = "https://img.example/r1";
    const b = "https://img.example/r2";
    const c = "https://img.example/r3.png";
    const to = (l: string) => () =>
      new Response(null, { status: 302, headers: { location: l } });
    const ok = await get(
      await signed(a),
      host({ [a]: to(b), [b]: to(c), [c]: () => png() }),
    );
    assert.equal(ok.res.status, 200);
    // The KV read, three hops, the KV write.
    assert.equal(ok.used.length, 2 + MAX_HOPS);
    const d = "https://img.example/r4.png";
    const many = await get(
      await signed(a),
      host({ [a]: to(b), [b]: to(c), [c]: to(d), [d]: () => png() }),
    );
    assert.equal(many.res.status, 502);
    assert.equal(many.used.length, 1 + MAX_HOPS);
    const inside = host({ [a]: to("http://10.0.0.1/x.png") });
    const priv = await get(await signed(a), inside);
    assert.equal(priv.res.status, 403);
    assert.equal(inside.seen.length, 1);
  });

  void test("serves images only, within the size cap", async () => {
    const html = "https://img.example/page";
    const big = "https://img.example/big.png";
    const lying = "https://img.example/lying.png";
    const up = host({
      [html]: () =>
        new Response("<p>", { headers: { "content-type": "text/html" } }),
      [big]: () =>
        new Response(PNG, {
          headers: {
            "content-type": "image/png",
            "content-length": String(MAX_BYTES + 1),
          },
        }),
      [lying]: () =>
        new Response(new Uint8Array(MAX_BYTES + 1), {
          headers: { "content-type": "image/png" },
        }),
    });
    const kv = store();
    assert.equal((await get(await signed(html), up, kv)).res.status, 415);
    assert.equal((await get(await signed(big), up, kv)).res.status, 413);
    assert.equal((await get(await signed(lying), up, kv)).res.status, 413);
    assert.equal(kv.puts, 0);
  });

  void test("keeps an image as long as its own max-age, within a minute and a day", async () => {
    const url = (n: string) => `https://img.example/${n}.png`;
    const cases: [string, string][] = [
      ["no-store", "public, max-age=60"],
      ["max-age=5", "public, max-age=60"],
      ["max-age=999999", "public, max-age=86400"],
    ];
    for (const [cc, want] of cases) {
      const { res } = await get(
        await signed(url(cc)),
        host({ [url(cc)]: () => png(cc) }),
      );
      assert.equal(res.headers.get("cache-control"), want, cc);
    }
  });
});
