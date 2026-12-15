import { describe, expect, it } from "vitest";
import { HOOKS_PATH, pathGate } from "../src/repo/path-gate.ts";

const MAIN = "refs/heads/main";
const toDefault = (ref: string): boolean => ref === MAIN;

describe("pathGate: grants add", () => {
  it("lets an unrestricted writer whose own grant names .githost/ change the hooks", () => {
    const gate = pathGate([], "write", toDefault, true);
    expect(gate).toMatchObject({ limited: false, hooksGranted: true });
    expect(gate.check(MAIN, [HOOKS_PATH, "README.md"], true)).toEqual({
      ok: true,
    });
  });

  it("refuses the hooks to an unrestricted writer without such a grant", () => {
    const gate = pathGate([], "write", toDefault, false);
    expect(gate.hooksGranted).toBe(false);
    expect(gate.check(MAIN, [HOOKS_PATH], true)).toMatchObject({
      ok: false,
      path: HOOKS_PATH,
    });
    // Off the default branch, the hooks judge nothing.
    expect(gate.check("refs/heads/topic", [HOOKS_PATH], true)).toEqual({
      ok: true,
    });
  });

  it("keeps every other limit binding: a token limited to docs/ can't change the hooks", () => {
    const gate = pathGate(
      [{ source: "this token", paths: ["docs/"] }],
      "write",
      toDefault,
      true,
    );
    expect(gate.check(MAIN, [HOOKS_PATH], true)).toMatchObject({
      ok: false,
      source: "this token",
    });
  });
});
