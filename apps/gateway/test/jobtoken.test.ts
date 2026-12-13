// Job tokens (src/auth/jobtoken.ts): sign, verify, refuse tampering, expiry, unknown keys; cap permissions.
import { assert, describe, expect, it } from "vitest";
import { isJobToken, mintJobToken, verifyJobToken } from "../src/auth/jobtoken";

const key = (n: number) =>
  btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
const env = (keys: unknown) => ({ JOB_TOKEN_KEYS: JSON.stringify(keys) });
const claims = {
  r: "r7",
  repo: "acme/web",
  run: 3,
  job: 11,
  att: 1,
  perms: { contents: "write", checks: "read" } as const,
  exp: Date.now() + 60_000,
};

describe("job tokens", () => {
  it("round-trips and caps what a job may carry", async () => {
    const e = env([{ kid: "k1", key: key(1) }]);
    // More than a job may carry: a variable, so TypeScript's excess-property check lets it pass.
    const asked = {
      contents: "write",
      administration: "write",
      secrets: "read",
      bogus: "write",
    } as const;
    const t = (await mintJobToken(e, { ...claims, perms: asked }))!;
    expect(isJobToken(t)).toBe(true);
    const c = await verifyJobToken(e, t);
    expect(c).toMatchObject({
      v: 1,
      kid: "k1",
      r: "r7",
      repo: "acme/web",
      run: 3,
      job: 11,
      att: 1,
    });
    expect(c!.perms).toEqual({ contents: "write" });
  });

  it("refuses a changed payload, a changed mac, another key, expiry, and no keys", async () => {
    const e = env([{ kid: "k1", key: key(1) }]);
    const t = (await mintJobToken(e, claims))!;
    const [body, mac] = t.split(".");
    assert(body !== undefined && mac !== undefined, `not body.mac: ${t}`);
    const forged =
      "ghs_" +
      btoa(
        JSON.stringify({
          ...JSON.parse(
            atob(body.slice(4).replace(/-/g, "+").replace(/_/g, "/")),
          ),
          r: "r8",
        }),
      ).replace(/=+$/, "");
    expect(await verifyJobToken(e, `${forged}.${mac}`)).toBeUndefined();
    expect(
      await verifyJobToken(e, `${body}.${mac.slice(0, -2)}AA`),
    ).toBeUndefined();
    expect(
      await verifyJobToken(env([{ kid: "k1", key: key(2) }]), t),
    ).toBeUndefined();
    expect(await verifyJobToken(e, t, claims.exp + 1)).toBeUndefined();
    expect(await verifyJobToken(env([]), t)).toBeUndefined();
    expect(await mintJobToken(env([]), claims)).toBeUndefined();
    expect(await verifyJobToken(e, "ghp_x")).toBeUndefined();
    expect(await verifyJobToken(e, "ghs_..")).toBeUndefined();
  });

  it("rotates: the first key signs, every key verifies; expiry is capped at 24 h", async () => {
    const old = env([{ kid: "k1", key: key(1) }]);
    const both = env([
      { kid: "k2", key: key(2) },
      { kid: "k1", key: key(1) },
    ]);
    expect(
      await verifyJobToken(both, (await mintJobToken(old, claims))!),
    ).not.toBeUndefined();
    const t = (await mintJobToken(both, {
      ...claims,
      exp: Date.now() + 7 * 24 * 3600_000,
    }))!;
    const c = (await verifyJobToken(both, t))!;
    expect(c.kid).toBe("k2");
    expect(c.exp).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
    expect(await verifyJobToken(old, t)).toBeUndefined();
  });
});
