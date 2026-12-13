// Sealed values (signin/seal.ts): what the sign-in flow and OAuth consent trust from a cookie or a
// query parameter.
import { describe, expect, it } from "vitest";
import { b64url, seal, unseal } from "../src/signin/seal";

const SECRET = "s".repeat(44);

describe("seal and unseal", () => {
  it("round-trips for its own use and secret only", async () => {
    const s = await seal(SECRET, "flow", { p: "github" }, 60_000);
    expect((await unseal(SECRET, "flow", s))?.p).toBe("github");
    expect(await unseal(SECRET, "join", s)).toBeUndefined();
    expect(await unseal("t".repeat(44), "flow", s)).toBeUndefined();
    expect(await unseal(SECRET, "flow", undefined)).toBeUndefined();
    expect(await unseal(SECRET, "flow", "")).toBeUndefined();
  });

  it("trusts nothing without a secret: an HMAC under the empty key is anyone's", async () => {
    const body = b64url(
      new TextEncoder().encode(
        JSON.stringify({ p: "github", use: "flow", exp: Date.now() + 60_000 }),
      ),
    );
    const key = await crypto.subtle.importKey(
      "raw",
      // What seal.ts would key with for an empty secret: public knowledge.
      new TextEncoder().encode("githost-signin:"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    );
    expect(await unseal("", "flow", `${body}.${b64url(sig)}`)).toBeUndefined();
    await expect(seal("", "flow", {}, 60_000)).rejects.toThrow(/no secret/);
  });
});
