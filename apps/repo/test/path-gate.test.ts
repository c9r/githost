import { describe, expect, it } from "vitest";
import {
  engineScopes,
  HOOKS_PATH,
  JOB_SCOPE,
  WORKFLOW_PATHS,
  pathGate,
  heldScope,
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

  it("may change anything but the workflows, in either folder, the hooks and the config", () => {
    const gate = pathGate([JOB_SCOPE]);
    expect(gate.limited).toBe(true);
    expect(gate.check(["src/a.ts", ".github/dependabot.yml"], true)).toEqual({
      ok: true,
    });
    for (const path of [
      CI,
      ".githost/workflows/ci.yml",
      HOOKS_PATH,
      ".githost/config",
    ])
      expect(gate.check(["src/a.ts", path], true)).toMatchObject({
        ok: false,
        path,
        reason:
          "a workflow's GITHUB_TOKEN can't create or change .github/workflows/ or .githost/workflows/ or .githost/register.ts or .githost/config; this changes " +
          path,
      });
  });

  it("reaches the engine as what may not change, apart from what may", () => {
    expect(engineScopes([])).toBeNull();
    expect(engineScopes([JOB_SCOPE])).toEqual({
      s: [],
      n: [...WORKFLOW_PATHS, ".githost/config"],
    });
    expect(
      engineScopes([{ source: "this token", paths: ["docs/"] }, JOB_SCOPE]),
    ).toEqual({
      s: [["docs/"]],
      n: [...WORKFLOW_PATHS, ".githost/config"],
    });
  });
});

describe("pathGate: a credential without workflows: write", () => {
  const token = heldScope("workflows", "this token", "token");

  it("refuses each path that runs with secrets, naming the permission, who gives it, and GitHub's header", () => {
    const gate = pathGate([token]);
    expect(gate.check(["src/a.ts", ".github/dependabot.yml"], true)).toEqual({
      ok: true,
    });
    for (const path of [
      ".github/workflows/ci.yml",
      ".githost/workflows/ci.yml",
      HOOKS_PATH,
    ])
      expect(gate.check(["src/a.ts", path], true)).toEqual({
        ok: false,
        status: 403,
        path,
        source: "this token",
        reason: `this token lacks workflows: write, which changing ${path} takes (create a token with workflows: write)`,
        code: "token_limit",
        accepted: "workflows=write",
      });
  });

  it("fails closed on a change too large to read whole, saying what would let it through", () => {
    expect(pathGate([token]).check(["src/a.ts"], false)).toMatchObject({
      ok: false,
      path: null,
      code: "token_limit",
      accepted: "workflows=write",
      reason:
        "this change is larger than githost checks at once, so it can't tell whether it changes .github/workflows/ or .githost/workflows/ or .githost/register.ts, which this token may not (create a token with workflows: write, or make it smaller)",
    });
  });
});

describe("pathGate: a credential without administration: write", () => {
  const token = heldScope("administration", "this token", "token");
  const grant = heldScope("administration", "builder-7's agent grant", "grant");

  it("refuses .githost/config, the repository's policy, and nothing else, naming who gives it", () => {
    expect(
      pathGate([token]).check([".githost/README.md", "src/a.ts"], true),
    ).toEqual({
      ok: true,
    });
    expect(pathGate([token]).check([".githost/config"], true)).toEqual({
      ok: false,
      status: 403,
      path: ".githost/config",
      source: "this token",
      reason:
        "this token lacks administration: write, which changing .githost/config takes (create a token with administration: write)",
      code: "token_limit",
      accepted: "administration=write",
    });
    expect(pathGate([grant]).check([".githost/config"], true)).toMatchObject({
      ok: false,
      code: "agent_grant",
      accepted: "administration=write",
      reason:
        "builder-7's agent grant lacks administration: write, which changing .githost/config takes (the agent's creator can give its grant administration: write)",
    });
  });

  it("names both permissions on a change too large to read whole", () => {
    expect(
      pathGate([heldScope("workflows", "this token", "token"), token]).check(
        ["src/a.ts"],
        false,
      ),
    ).toMatchObject({
      ok: false,
      code: "token_limit",
      accepted: "workflows=write,administration=write",
      reason:
        "this change is larger than githost checks at once, so it can't tell whether it changes .github/workflows/ or .githost/workflows/ or .githost/register.ts or .githost/config, which this token may not (create a token with workflows: write; create a token with administration: write, or make it smaller)",
    });
  });
});
