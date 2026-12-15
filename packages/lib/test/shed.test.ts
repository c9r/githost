// The shed: one limiter call per presented credential, keyed by its hash, failing open.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RateLimit } from "@cloudflare/workers-types";
import {
  SHED_PERIOD_S,
  credentialOf,
  shedResponse,
  underShed,
} from "../src/shed.ts";

/** A limiter that answers `success` and records the keys it was asked. */
function limiter(success: boolean | "throws"): RateLimit & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    limit(o: { key: string }) {
      keys.push(o.key);
      if (success === "throws") return Promise.reject(new Error("down"));
      return Promise.resolve({ success });
    },
  };
}

const basic = (user: string, pass: string): string =>
  `Basic ${btoa(`${user}:${pass}`)}`;

void describe("credentialOf", () => {
  void it("reads a bearer or token value, and Basic's password", () => {
    strictEqual(credentialOf("Bearer abc"), "abc");
    strictEqual(credentialOf("token abc"), "abc");
    strictEqual(credentialOf(basic("alice", "ghp_x")), "ghp_x");
  });
  void it("finds none where there's none to key by", () => {
    strictEqual(credentialOf(null), undefined);
    strictEqual(credentialOf(basic("alice", "")), undefined);
    strictEqual(credentialOf("Basic !!!"), undefined);
    strictEqual(credentialOf("Digest a=b, c=d"), undefined);
  });
});

void describe("underShed", () => {
  void it("asks once, by the credential's hash, never by the name it claims", async () => {
    const l = limiter(true);
    ok(await underShed(l, basic("victim", "bad-token")));
    strictEqual(l.keys.length, 1);
    ok(/^cred:[0-9a-f]{64}$/.test(l.keys[0] ?? ""));
    ok(!(l.keys[0] ?? "").includes("victim"));
    // The same credential under another name is the same key.
    await underShed(l, basic("someone", "bad-token"));
    strictEqual(l.keys[1], l.keys[0]);
  });
  void it("refuses past the limit", async () => {
    strictEqual(await underShed(limiter(false), "Bearer t"), false);
  });
  void it("lets through a request with no credential, no binding, or a failing limiter", async () => {
    const l = limiter(false);
    ok(await underShed(l, null));
    deepStrictEqual(l.keys, []);
    ok(await underShed(undefined, "Bearer t"));
    ok(await underShed(limiter("throws"), "Bearer t"));
  });
});

void describe("shedResponse", () => {
  void it("is a 429 with Retry-After: plain text for git, GitHub's JSON otherwise", async () => {
    const g = shedResponse(true);
    strictEqual(g.status, 429);
    strictEqual(g.headers.get("retry-after"), String(SHED_PERIOD_S));
    ok((await g.text()).endsWith("\n"));
    const j = shedResponse(false);
    const body: unknown = await j.json();
    ok(typeof body === "object" && body !== null && "message" in body);
  });
});
