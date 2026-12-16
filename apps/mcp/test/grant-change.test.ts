// set_grant's `change`: what it adds to and takes from the grant an agent has now (program#386:
// a deputy that can't restate a grant shouldn't have to).
import { describe, expect, it } from "vitest";
import type * as Agents from "@githost/auth/agents";
import { applyChange, parseChange } from "../src/tools/supervisor-tools.ts";

const HELD: Agents.Grant = {
  scopes: { contents: "write", issues: "read" },
  repos: [501, 502],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

const parsed = (v: unknown) => {
  const change = parseChange(v);
  if (typeof change === "string") throw new Error(change);
  return change;
};

describe("set_grant's change", () => {
  it("adds and removes permissions and repositories, and sets make_repositories, keeping the rest", () => {
    const change = parsed({
      add_permissions: { issues: "write", pull_requests: "read" },
      remove_permissions: ["contents"],
      add_repositories: ["octo/c", "octo/a"],
      remove_repositories: ["octo/b"],
      make_repositories: true,
    });
    expect(applyChange(HELD, change, [503, 501], [502])).toEqual({
      ...HELD,
      scopes: { issues: "write", pull_requests: "read" },
      repos: [501, 503],
      makesRepos: true,
    });
  });

  it("never lowers a permission it adds, and leaves make_repositories as it was when not said", () => {
    const change = parsed({ add_permissions: { contents: "read" } });
    expect(applyChange(HELD, change, [], [])).toEqual(HELD);
  });

  it("refuses what it can't say as a change", () => {
    expect(
      applyChange(
        { ...HELD, repos: "all" },
        parsed({ remove_repositories: ["octo/a"] }),
        [],
        [501],
      ),
    ).toMatch(/every repository/);
    expect(applyChange(null, parsed({}), [], [])).toMatch(/no grant/);
    expect(parseChange({ add: {} })).toMatch(/isn't a field here/);
    expect(parseChange({ add_permissions: { issues: "admin" } })).toMatch(
      /read or write/,
    );
    expect(parseChange({ make_repositories: "yes" })).toMatch(/true or false/);
  });
});
