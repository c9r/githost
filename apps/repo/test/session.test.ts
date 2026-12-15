// The session-URL rule (src/provenance/session.ts) over the vectors the engine and the gateway also
// run (tests/vectors/session-urls.json, crates/engine/src/session.rs).
import { describe, expect, it } from "vitest";
import { recordedSession, validateSession } from "../src/provenance/session.ts";
import vectors from "../../../tests/vectors/session-urls.json";

type Input =
  | string
  | { prefix?: string; repeat: string; times: number; suffix?: string };
const input = (i: Input) =>
  typeof i === "string"
    ? i
    : `${i.prefix ?? ""}${i.repeat.repeat(i.times)}${i.suffix ?? ""}`;

describe("session URLs: the shared vectors", () => {
  it("accepts each valid case, normalized", () => {
    expect(vectors.valid.length).toBeGreaterThan(10);
    for (const c of vectors.valid) {
      const i = input(c.input);
      expect(validateSession(i), i).toEqual({
        ok: true,
        href: c.href !== "" ? c.href : i,
      });
    }
  });
  it("refuses each invalid case, for its reason", () => {
    expect(vectors.invalid.length).toBeGreaterThan(20);
    for (const c of vectors.invalid) {
      const i = input(c.input);
      expect(validateSession(i), i).toEqual({ ok: false, reason: c.reason });
    }
  });
});

describe("recordedSession", () => {
  it("keeps a named session, falls back to the agent's own session page, and is null otherwise", () => {
    const named = "https://claude.ai/code/session_01AbCdEf";
    expect(
      recordedSession("https://githost.test", named, "acme/scout", "s1"),
    ).toBe(named);
    expect(
      recordedSession("https://githost.test", null, "acme/scout", "s1"),
    ).toMatch(/^https:\/\/githost\.test\/agents\/.+\/sessions\/s1$/);
    expect(
      recordedSession("https://githost.test", null, "acme", null),
    ).toBeNull();
    expect(
      recordedSession("https://githost.test", null, null, "s1"),
    ).toBeNull();
    expect(recordedSession("", null, "acme/scout", "s1")).toBeNull();
  });
});
