// The image proxy (src/imageproxy.ts) end to end through the gateway, against the image host
// stand-in at https://images.test (tests/images/service.ts, through vitest.config.ts's
// outboundService): signatures, caps, types, redirects, what goes upstream, the cache, and the
// subrequests each request makes.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_HOPS, proxyPath } from "../src/imageproxy";

const SECRET = env.INTERNAL_SECRET ?? "";
const IMAGES = "https://images.test";

interface Seen {
  path: string;
  cookie: string | undefined;
  referer: string | undefined;
  authorization: string | undefined;
}

async function get(path: string, init?: RequestInit): Promise<Response> {
  return SELF.fetch(`http://h${path}`, init);
}
const used = (r: Response) => Number(r.headers.get("x-githost-subrequests"));
// Each test asks for a URL of its own, so the cache from one never answers another.
let n = 0;
const fresh = (path: string) => `${IMAGES}${path}?t=${Date.now()}-${n++}`;

describe("image proxy", () => {
  it("signs as the engine does", async () => {
    // The vector crates/engine/src/markdown.rs's external_images_go_through_the_proxy pins.
    expect(await proxyPath("s", "https://img.example/a.png")).toBe(
      "/-/img/EPOaq1Y7k63ZCm6Rt5tDYQ/aHR0cHM6Ly9pbWcuZXhhbXBsZS9hLnBuZw",
    );
  });

  it("serves a signed image, sends nothing of the viewer's, and caches it", async () => {
    const url = fresh("/dot.png");
    const path = await proxyPath(SECRET, url);
    const r = await get(path, {
      headers: {
        cookie: "session=secret",
        referer: "http://h/private/repo",
        authorization: "Bearer t",
      },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("public, max-age=600");
    expect(r.headers.get("set-cookie")).toBeNull();
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect([...bytes.slice(1, 4)]).toEqual([80, 78, 71]); // "PNG"
    // Miss: the cache match, one fetch, the cache put.
    expect(used(r)).toBe(3);
    const asked = async () =>
      (await (await fetch(`${IMAGES}/seen`)).json<Seen[]>()).filter(
        (s) => s.path !== "/seen",
      );
    const seen = (await asked()).filter(
      (s) => `${IMAGES}${s.path}` === url.split("?")[0],
    );
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen)
      expect([s.cookie, s.referer, s.authorization]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    // Hit: the cache match alone, and the host isn't asked again.
    const before = (await asked()).length;
    const again = await get(path);
    expect(again.status).toBe(200);
    expect(used(again)).toBe(1);
    await again.arrayBuffer();
    expect((await asked()).length).toBe(before);
  });

  it("isn't an open proxy: an unsigned or altered URL is refused without a fetch", async () => {
    const good = await proxyPath(SECRET, fresh("/dot.png"));
    const other = await proxyPath(SECRET, fresh("/logo.svg"));
    const [, , , mac] = good.split("/");
    const [, , , , url] = other.split("/");
    for (const p of [
      `/-/img/${mac}/${url}`, // one URL's MAC on another URL
      `/-/img/AAAAAAAAAAAAAAAAAAAAAA/${url}`,
      `/-/img/${mac}`,
      await proxyPath("another-secret", fresh("/dot.png")),
    ]) {
      const r = await get(p);
      expect(r.status, p).toBe(403);
      expect(r.headers.get("content-type")).toBe("image/svg+xml");
      expect(r.headers.get("x-githost-image-refused")).toBe(
        "not a signed image URL",
      );
      expect(used(r), p).toBe(0);
      await r.arrayBuffer();
    }
  });

  it("refuses what isn't an image, what's too large, and what's missing, with a placeholder", async () => {
    const cases: [string, number, string][] = [
      ["/page.html", 415, "not an image"],
      ["/huge.png", 413, "too large"],
      ["/gone", 404, "not found"],
      [`/redirect/${MAX_HOPS}/dot.png`, 502, "too many redirects"],
    ];
    for (const [p, status, why] of cases) {
      const r = await get(await proxyPath(SECRET, fresh(p)));
      expect(r.status, p).toBe(status);
      expect(r.headers.get("x-githost-image-refused"), p).toBe(why);
      expect(r.headers.get("content-type")).toBe("image/svg+xml");
      expect(await r.text()).toContain("Image unavailable");
      // At most the match and MAX_HOPS fetches; a refusal isn't put in the cache.
      expect(used(r), p).toBeLessThanOrEqual(1 + MAX_HOPS);
    }
  });

  it("follows two redirects, at its ceiling of subrequests", async () => {
    const r = await get(
      await proxyPath(SECRET, fresh(`/redirect/${MAX_HOPS - 1}/dot.png`)),
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    // The worst case: match, three fetches, put (tests/api/budget.ts's ceiling for the route).
    expect(used(r)).toBe(2 + MAX_HOPS);
    await r.arrayBuffer();
  });

  it("never fetches from a private address or another scheme", async () => {
    for (const u of [
      "http://127.0.0.1/a.png",
      "http://169.254.169.254/latest",
      "http://[::1]/a.png",
      "http://intranet/a.png",
      "ftp://images.test/a.png",
    ]) {
      const r = await get(await proxyPath(SECRET, u));
      expect(r.status, u).toBe(403);
      expect(used(r), u).toBe(1); // the cache match only
      await r.arrayBuffer();
    }
  });

  it("serves SVG sandboxed, so opened directly it runs nothing", async () => {
    const r = await get(await proxyPath(SECRET, fresh("/logo.svg")));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/svg+xml");
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    expect(r.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    await r.arrayBuffer();
  });

  it("answers HEAD without a body and refuses other methods", async () => {
    const path = await proxyPath(SECRET, fresh("/dot.png"));
    const h = await get(path, { method: "HEAD" });
    expect(h.status).toBe(200);
    expect((await h.arrayBuffer()).byteLength).toBe(0);
    const p = await get(path, { method: "POST" });
    expect(p.status).toBe(405);
    await p.arrayBuffer();
  });
});
