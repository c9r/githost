import { describe, expect, it } from "vitest";
import {
  engineScopes,
  HOOKS_PATH,
  JOB_SCOPE,
  pathGate,
} from "../src/repo/path-gate.ts";

const MAIN = "refs/heads/main";
const toDefault = (ref: string): boolean => ref === MAIN;

describe("pathGate: a CI job", () => {
  const CI = ".github/workflows/ci.yml";

  it("may change anything but the workflows, on any branch", () => {
    const gate = pathGate([JOB_SCOPE], "write", toDefault, false);
    for (const ref of [MAIN, "refs/heads/topic"]) {
      expect(gate.needed(ref)).toBe(true);
      expect(
        gate.check(ref, ["src/a.ts", ".github/dependabot.yml"], true),
      ).toEqual({ ok: true });
      expect(gate.check(ref, ["src/a.ts", CI], true)).toMatchObject({
        ok: false,
        path: CI,
        reason:
          "a workflow's GITHUB_TOKEN can't create or change .github/workflows/ or .githost/register.ts; this changes " +
          CI,
      });
    }
  });

  it("may not change the hooks, on any branch", () => {
    const gate = pathGate([JOB_SCOPE], "write", toDefault, false);
    expect(gate.hooksGranted).toBe(false);
    for (const ref of [MAIN, "refs/heads/topic"])
      expect(gate.check(ref, [HOOKS_PATH], true)).toMatchObject({
        ok: false,
        path: HOOKS_PATH,
      });
  });

  it("reaches the engine as what may not change, apart from what may", () => {
    expect(engineScopes([])).toBeNull();
    expect(engineScopes([JOB_SCOPE])).toEqual({
      s: [],
      n: [".github/workflows/", ".githost/register.ts"],
    });
    expect(
      engineScopes([{ source: "this token", paths: ["docs/"] }, JOB_SCOPE]),
    ).toEqual({
      s: [["docs/"]],
      n: [".github/workflows/", ".githost/register.ts"],
    });
  });
});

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
