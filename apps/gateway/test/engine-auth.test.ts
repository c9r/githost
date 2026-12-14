// The engine's credentials (src/engine-auth.ts) and what /internal lets an egress token do
// (src/internal.ts): finding L12, the engine never holds INTERNAL_SECRET.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  EGRESS_TOKEN_MS,
  engineInbound,
  engineProxyKey,
  grantsHeader,
  mintEgress,
  readsNamed,
  verifyEgressToken,
  verifyGrant,
} from "../src/engine-auth";
import { internal } from "../src/internal";
import { packKey } from "../src/packstore";

const E = { INTERNAL_SECRET: "k".repeat(64) };

describe("egress tokens", () => {
  it("verify with their claims until they expire, under this secret only", async () => {
    const t0 = 1_000_000;
    const { token: tok } = (await mintEgress(E, "r1", ["r9", "bad/x"], t0))!;
    expect(tok.startsWith("gee_")).toBe(true);
    expect(await verifyEgressToken(E, tok, t0 + 1)).toMatchObject({
      v: 2,
      w: "r1",
      exp: t0 + EGRESS_TOKEN_MS,
    });
    expect(
      await verifyEgressToken(E, tok, t0 + EGRESS_TOKEN_MS),
    ).toBeUndefined();
    expect(
      await verifyEgressToken({ INTERNAL_SECRET: "j".repeat(64) }, tok, t0 + 1),
    ).toBeUndefined();
    expect(await verifyEgressToken({}, tok, t0 + 1)).toBeUndefined();
    // Any edit to the claims or the mac.
    const [body, mac] = tok.split(".");
    const other = (await mintEgress(E, "r2", [], t0))!.token.split(".")[0];
    expect(
      await verifyEgressToken(E, `${other}.${mac}`, t0 + 1),
    ).toBeUndefined();
    expect(
      await verifyEgressToken(E, `${body}.${mac}A`, t0 + 1),
    ).toBeUndefined();
    expect(await verifyEgressToken(E, body!, t0 + 1)).toBeUndefined();
  });

  it("aren't minted without a secret or for a key that isn't one", async () => {
    expect(await mintEgress({}, "r1", [])).toBeUndefined();
    expect(await mintEgress(E, "a/b", [])).toBeUndefined();
    expect(await mintEgress(E, "", [])).toBeUndefined();
  });

  it("grant each named prefix, at any count, bound to the call and the prefix", async () => {
    // Past the 256 the token once carried: 1,000 prefixes, as a fork 1,000 deep would name.
    const many = Array.from({ length: 1000 }, (_, i) => `r${i + 2}`);
    const a = (await mintEgress(E, "r1", [...many, "r1", "bad/x"]))!;
    const b = (await mintEgress(E, "r1", many))!;
    // The token's size doesn't grow with them; its own prefix needs no grant.
    expect(a.token.length).toBe((await mintEgress(E, "r1", []))!.token.length);
    expect(a.grants.size).toBe(1000);
    expect(a.grants.has("r1")).toBe(false);
    const ca = (await verifyEgressToken(E, a.token))!;
    for (const p of [many[0]!, many[499]!, many[999]!])
      expect(await verifyGrant(E, ca, p, a.grants.get(p)!)).toBe(true);
    // A grant is for its prefix, and for its call: not another prefix, not another call's.
    expect(await verifyGrant(E, ca, many[1]!, a.grants.get(many[0]!)!)).toBe(
      false,
    );
    expect(await verifyGrant(E, ca, many[0]!, b.grants.get(many[0]!)!)).toBe(
      false,
    );
    expect(await verifyGrant(E, ca, many[0]!, "")).toBe(false);
    expect(grantsHeader(a.grants).split(",")).toHaveLength(1000);
  });
});

describe("the engine's keys", () => {
  it("are derived, distinct, and not the secret", async () => {
    const inbound = await engineInbound(E);
    const proxy = await engineProxyKey(E);
    expect(inbound).not.toContain(E.INTERNAL_SECRET);
    expect(proxy).toMatch(/^[0-9a-f]{64}$/);
    expect(proxy).not.toBe(inbound);
    expect(await engineInbound({})).toBe("");
    expect(await engineProxyKey({})).toBe("");
    // The proxy key is what src/imageproxy.ts signs with: HMAC(secret, its label).
    const k = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(E.INTERNAL_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        k,
        new TextEncoder().encode("githost/image-proxy/v1"),
      ),
    );
    expect(proxy).toBe(
      [...mac].map((b) => b.toString(16).padStart(2, "0")).join(""),
    );
  });
});

describe("what a call names to read", () => {
  it("comes from its packs header and its body's packs, from and repos", () => {
    const h = new Headers({ "x-githost-packs": "r1/a.pack,r2/b.pack," });
    expect(readsNamed(h, undefined).sort()).toEqual(["r1", "r2"]);
    const body = JSON.stringify({
      packs: ["r3/c.pack"],
      from: ["r4/d.pack"],
      repos: [
        { repo: "r5", segments: ["search/r6/1.seg"], packs: ["r7/e.pack"] },
        { repo: "../x" },
      ],
    });
    expect(readsNamed(new Headers(), body).sort()).toEqual([
      "r3",
      "r4",
      "r5",
      "r6",
      "r7",
    ]);
    expect(readsNamed(new Headers(), "not json")).toEqual([]);
    expect(readsNamed(new Headers(), new ReadableStream())).toEqual([]);
  });
});

describe("/internal with an egress token", () => {
  const call = async (
    method: string,
    path: string,
    cred: Record<string, string>,
    body?: string,
  ) => {
    const url = new URL(`http://gateway.internal${path}`);
    const req = new Request(url, {
      method,
      headers: {
        ...cred,
        ...(body !== undefined
          ? { "content-length": String(body.length) }
          : {}),
      },
      ...(body !== undefined ? { body } : {}),
    });
    const res = await internal(req, env, url);
    await res.body?.cancel();
    return res.status;
  };

  it("reaches its own repository's storage and what it names, and nothing else", async () => {
    await env.packs.put(packKey("r1/a.pack"), "aaaa");
    await env.packs.put(packKey("r2/b.pack"), "bbbb");
    await env.packs.put(packKey("r3/c.pack"), "cccc");
    const eg = (await mintEgress(env, "r1", ["r2"]))!;
    const tok = eg.token;
    const egress = { "x-githost-egress": tok };
    const granted = { ...egress, "x-githost-grant": eg.grants.get("r2")! };
    // Reads: its own and the named; not another's.
    expect(await call("GET", "/internal/packs/r1/a.pack", egress)).toBe(200);
    expect(await call("GET", "/internal/packs/r2/b.pack", granted)).toBe(200);
    // Without its grant, or with r2's grant for r3: no.
    expect(await call("GET", "/internal/packs/r2/b.pack", egress)).toBe(403);
    expect(await call("GET", "/internal/packs/r3/c.pack", granted)).toBe(403);
    expect(await call("GET", "/internal/packs/r3/c.pack", egress)).toBe(403);
    expect(await call("GET", "/internal/search/r3/1.seg", egress)).toBe(403);
    // Writes: its own only, even where it may read.
    expect(await call("PUT", "/internal/packs/r1/n.pack", egress, "x")).toBe(
      201,
    );
    expect(await call("PUT", "/internal/packs/r2/n.pack", granted, "x")).toBe(
      403,
    );
    expect(await call("DELETE", "/internal/packs/r2/b.pack", granted)).toBe(
      403,
    );
    expect(
      await call("POST", "/internal/packs/r2/n.pack/uploads", granted),
    ).toBe(403);
    expect(await env.packs.head(packKey("r2/b.pack"))).not.toBeNull();
    // Nothing outside storage.
    expect(await call("POST", "/internal/mirror/sync", egress)).toBe(403);
    expect(await call("GET", "/internal/ci/anything", egress)).toBe(403);
    // A token that doesn't verify, and the engine's inbound key, open nothing.
    expect(
      await call("GET", "/internal/packs/r1/a.pack", {
        "x-githost-egress": `${tok}x`,
      }),
    ).toBe(403);
    expect(
      await call("GET", "/internal/packs/r1/a.pack", {
        "x-githost-secret": await engineInbound(env),
      }),
    ).toBe(403);
    // The gateway's own secret still opens it all (the gateway's own calls, local tools).
    expect(
      await call("GET", "/internal/packs/r3/c.pack", {
        "x-githost-secret": env.INTERNAL_SECRET ?? "",
      }),
    ).toBe(200);
  });
});
