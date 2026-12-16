import { describe, expect, it } from "vitest";
import {
  engineScopes,
  HOOKS_PATH,
  JOB_SCOPE,
  pathGate,
} from "../src/repo/path-gate.ts";

describe("pathGate", () => {
  it("lets an unrestricted writer change any file, the hooks among them", () => {
    const gate = pathGate([]);
    expect(gate.limited).toBe(false);
    expect(gate.check([HOOKS_PATH, "README.md"], true)).toEqual({ ok: true });
    expect(gate.check([], false)).toEqual({ ok: true });
  });

  it("holds the hooks to a limit as it does any file", () => {
    const gate = pathGate([{ source: "this token", paths: ["docs/"] }]);
    expect(gate.limited).toBe(true);
    expect(gate.check([HOOKS_PATH], true)).toMatchObject({
      ok: false,
      path: HOOKS_PATH,
      source: "this token",
    });
  });
});

describe("pathGate: a CI job", () => {
  const CI = ".github/workflows/ci.yml";

  it("may change anything but the workflows and the hooks", () => {
    const gate = pathGate([JOB_SCOPE]);
    expect(gate.limited).toBe(true);
    expect(gate.check(["src/a.ts", ".github/dependabot.yml"], true)).toEqual({
      ok: true,
    });
    for (const path of [CI, HOOKS_PATH])
      expect(gate.check(["src/a.ts", path], true)).toMatchObject({
        ok: false,
        path,
        reason:
          "a workflow's GITHUB_TOKEN can't create or change .github/workflows/ or .githost/register.ts; this changes " +
          path,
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
