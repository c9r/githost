// Text past a limit (issue limits-text-cut-unmarked): a display cut ends in "…", a long `remote:`
// line goes on in more packets, and a tenant's write past its limit is refused with the reason.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cutText } from "../src/text-cut";
import { remoteLine } from "../src/git";
import { annotation } from "../src/ci/annotations";

describe("cutText", () => {
  it("leaves what fits, and marks what it cuts within the limit", () => {
    expect(cutText("short", 10)).toBe("short");
    expect(cutText("x".repeat(10), 10)).toBe("x".repeat(10));
    const c = cutText("y".repeat(600), 500);
    expect(c).toHaveLength(500);
    expect(c.endsWith("…")).toBe(true);
    // Never half a surrogate pair: "😀" is two code units.
    const e = cutText(`${"a".repeat(8)}😀😀`, 10);
    expect(e).toBe(`${"a".repeat(8)}…`);
  });

  it("a runner's annotation past 64 KB ends in the mark; the API's is refused", () => {
    const a = {
      path: "a.ts",
      start_line: 1,
      annotation_level: "warning",
      message: "m".repeat(70_000),
    };
    const r = annotation(a, false);
    if (typeof r === "string") throw new Error(r);
    expect(r.message).toHaveLength(65_535);
    expect(r.message.endsWith("… (cut at 65,535 characters)")).toBe(true);
    expect(annotation({ ...a, end_line: 1 }, true)).toBe(
      "annotation message must be at most 64 KB",
    );
  });
});

/** The `remote:` lines git would print from side-band packets. */
function lines(bytes: Uint8Array, sideband: number): string[] {
  const dec = new TextDecoder();
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const len = parseInt(dec.decode(bytes.subarray(i, i + 4)), 16);
    expect(len - 4).toBeLessThanOrEqual(sideband);
    expect(bytes[i + 4]).toBe(2);
    out.push(dec.decode(bytes.subarray(i + 5, i + len)).replace(/\n$/, ""));
    i += len;
  }
  return out;
}

describe("remoteLine", () => {
  it("sends a line longer than a packet whole, over several packets", () => {
    const long = `${"é".repeat(700)}${"z".repeat(900)}`;
    const got = lines(remoteLine(`first\n${long}`, 995), 995);
    expect(got[0]).toBe("first");
    expect(got.length).toBeGreaterThan(2);
    expect(got.slice(1).join("")).toBe(long);
    expect(got.every((l) => !l.includes("�"))).toBe(true);
  });
});

describe("writes past a limit are refused, not cut", () => {
  it("an agent's name past 255 characters", async () => {
    const admin = {
      authorization: "Bearer test-admin",
      "content-type": "application/json",
    };
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ login: "tc-user" }),
    });
    const { token } = await u.json<{ token: string }>();
    const mine = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const r = await SELF.fetch("http://h/api/v3/user/agents", {
      method: "POST",
      headers: mine,
      body: JSON.stringify({ login: "tc-bot", name: "n".repeat(256) }),
    });
    expect(r.status).toBe(422);
    expect(JSON.stringify(await r.json())).toContain(
      "name is at most 255 characters",
    );
    const fine = await SELF.fetch("http://h/api/v3/user/agents", {
      method: "POST",
      headers: mine,
      body: JSON.stringify({ login: "tc-bot", name: "n".repeat(255) }),
    });
    expect(fine.status).toBeLessThan(300);
  });
});
