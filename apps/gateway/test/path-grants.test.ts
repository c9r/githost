// Path grants (program project/platform issues/path-grants.md), pure: the entries a grant may name
// (auth/paths.ts), whose limits apply to a write (auth/can.ts pathScopes), how a write's paths are
// judged (pathsAllowed, pathsWritable), and that an agent's grant narrows its creator's
// (accounts/grant.ts exceeds). Pushes are checked end to end in tests/api (path-grants).
import { describe, expect, it } from "vitest";
import type { Role } from "../src/auth/actions";
import {
  type AgentGrant,
  HOOKS_PATH,
  pathScopes,
  pathsAllowed,
  pathsWritable,
  type RepoPolicy,
  type Subject,
} from "../src/auth/can";
import {
  entryWithin,
  inside,
  MAX_GRANT_PATHS,
  parsePaths,
  pathsExceed,
} from "../src/auth/paths";
import {
  exceeds,
  grantJson,
  parseGrant,
  storedGrant,
} from "../src/accounts/grant";

const subject = (login: string, extra: Partial<Subject> = {}): Subject => ({
  id: 1,
  login,
  type: "Bot",
  siteAdmin: false,
  owner: "Ada",
  orgs: {},
  chain: [],
  token: null,
  ...extra,
});
const repo = (
  collaborators: Record<
    string,
    { role: Role; refs: string[] | undefined; paths: string[] | undefined }
  >,
  extra: Partial<RepoPolicy> = {},
): RepoPolicy => ({
  id: 8,
  owner: "Ada",
  ownerType: "User",
  name: "notes",
  visibility: "private",
  baseRole: null,
  collaborators: new Map(Object.entries(collaborators)),
  teams: {},
  protected: [],
  ...extra,
});
const grant = (paths: string[] | undefined): AgentGrant => ({
  permissions: { contents: "write" },
  repositories: "all",
  expiresAt: null,
  ...(paths === undefined ? {} : { paths }),
});

describe("parsePaths: what a grant may name", () => {
  it("takes folders and files, and drops repeats", () => {
    expect(
      parsePaths(["projects/geocoding/", "AGENTS.md", "AGENTS.md"], "paths"),
    ).toEqual(["projects/geocoding/", "AGENTS.md"]);
  });
  it("refuses the root, wildcards, dot segments, control characters and empty lists", () => {
    for (const bad of [
      ["/"],
      ["/abs"],
      ["src/*.ts"],
      ["a/../b"],
      ["./a"],
      ["a//b"],
      ["a\nb"],
      [""],
    ])
      expect(typeof parsePaths(bad, "paths")).toBe("string");
    expect(typeof parsePaths([], "paths")).toBe("string");
    expect(typeof parsePaths("src/", "paths")).toBe("string");
    expect(typeof parsePaths([1], "paths")).toBe("string");
    expect(
      typeof parsePaths(
        Array.from({ length: MAX_GRANT_PATHS + 1 }, (_, i) => `f${i}`),
        "paths",
      ),
    ).toBe("string");
  });
  it("names the field and the entry in its refusal", () => {
    expect(parsePaths(["src/*"], "grant.paths")).toBe(
      'grant.paths: "src/*" has a wildcard; name the folder instead',
    );
  });
});

describe("inside: a folder holds what's under it, a file only itself", () => {
  it("matches by folder prefix and by exact file", () => {
    expect(inside("projects/geo/a.ts", "projects/geo/")).toBe(true);
    expect(inside("projects/geography/a.ts", "projects/geo/")).toBe(false);
    expect(inside("AGENTS.md", "AGENTS.md")).toBe(true);
    expect(inside("AGENTS.md.bak", "AGENTS.md")).toBe(false);
    expect(inside("docs/AGENTS.md", "AGENTS.md")).toBe(false);
  });
  it("judges one grant's entries within another's", () => {
    expect(entryWithin("projects/geo/sub/", ["projects/"])).toBe(true);
    expect(entryWithin("projects/geo/x.md", ["projects/geo/"])).toBe(true);
    expect(entryWithin("projects/", ["projects/geo/"])).toBe(false);
    expect(entryWithin("a.md/", ["a.md"])).toBe(false);
    expect(pathsExceed(["projects/geo/", "README.md"], ["projects/"])).toBe(
      "README.md",
    );
    expect(pathsExceed(["projects/geo/"], ["projects/"])).toBeNull();
  });
});

describe("pathScopes: whose limits apply", () => {
  it("is empty for a writer with no path limit: nothing to check, nothing to pay", () => {
    const r = repo({ w: { role: "write", refs: undefined, paths: undefined } });
    expect(pathScopes(subject("w"), r)).toEqual([]);
  });
  it("takes the direct grant's, the token's and the agent grant's, each named", () => {
    const r = repo({
      w: { role: "write", refs: undefined, paths: ["projects/"] },
    });
    const s = subject("w", {
      grant: grant(["projects/geo/"]),
      token: {
        id: "t",
        permissions: { contents: "write" },
        repositories: "all",
        expiresAt: null,
        paths: ["projects/geo/data/"],
      },
    });
    expect(pathScopes(s, r)).toEqual([
      { source: "w's grant", paths: ["projects/"] },
      { source: "this token", paths: ["projects/geo/data/"] },
      { source: "w's agent grant", paths: ["projects/geo/"] },
    ]);
  });
  it("ignores a direct grant's paths when the owner gives write without them", () => {
    const r = repo({
      ada: { role: "write", refs: undefined, paths: ["projects/"] },
    });
    expect(
      pathScopes(subject("Ada", { type: "User", owner: null }), r),
    ).toEqual([]);
  });
  it("applies an ancestor's own path-limited grant to the agents it made", () => {
    const r = repo(
      {
        lead: { role: "write", refs: undefined, paths: ["projects/geo/"] },
        worker: { role: "write", refs: undefined, paths: undefined },
      },
      { chainOrgs: {} },
    );
    const s = subject("worker", {
      chain: [
        { id: 2, login: "lead", type: "Bot" },
        { id: 3, login: "Ada", type: "User" },
      ],
    });
    expect(pathScopes(s, r)).toEqual([
      { source: "lead's grant (worker's creator)", paths: ["projects/geo/"] },
    ]);
  });
  it("leaves the anonymous and jobs alone", () => {
    const r = repo({});
    expect(
      pathScopes(subject("", { type: "Anonymous", owner: null }), r),
    ).toEqual([]);
    expect(
      pathScopes(
        subject("w", { job: { repoKey: "k" }, grant: grant(["a/"]) }),
        r,
      ),
    ).toEqual([]);
  });
});

describe("pathsAllowed: every path inside every scope", () => {
  const scopes = [
    { source: "w's grant", paths: ["projects/"] },
    { source: "this token", paths: ["projects/geo/", "AGENTS.md"] },
  ];
  it("allows what lies inside all of them", () => {
    expect(pathsAllowed(scopes, ["projects/geo/a.ts"], true)).toEqual({
      ok: true,
    });
  });
  it("names the path and the limit that refuses it", () => {
    expect(
      pathsAllowed(scopes, ["projects/geo/a.ts", "projects/x/b.ts"], true),
    ).toEqual({
      ok: false,
      status: 403,
      reason:
        "this token allows writing projects/geo/, AGENTS.md only; this changes projects/x/b.ts",
      path: "projects/x/b.ts",
      source: "this token",
    });
    // AGENTS.md is the token's, but not the grant's: each scope must hold it.
    expect(pathsAllowed(scopes, ["AGENTS.md"], true)).toMatchObject({
      ok: false,
      source: "w's grant",
    });
  });
  it("fails closed on a list it couldn't read whole", () => {
    expect(pathsAllowed(scopes, ["projects/geo/a.ts"], false)).toMatchObject({
      ok: false,
      path: null,
    });
    expect(pathsAllowed([], ["anything"], false)).toEqual({ ok: true });
  });
});

describe("pathsWritable: a merge's or a server-side commit's paths", () => {
  const r = repo({
    w: { role: "write", refs: undefined, paths: undefined },
    g: { role: "write", refs: undefined, paths: [".githost/"] },
  });
  const opts = { complete: true, toDefault: true };
  it("keeps the hooks an admin's on the default branch, as pushes do", () => {
    expect(
      pathsWritable(subject("w"), r, "write", [HOOKS_PATH], opts),
    ).toMatchObject({ ok: false, path: HOOKS_PATH });
    expect(pathsWritable(subject("w"), r, "admin", [HOOKS_PATH], opts).ok).toBe(
      true,
    );
    expect(
      pathsWritable(subject("w"), r, "write", [HOOKS_PATH], {
        complete: true,
        toDefault: false,
      }).ok,
    ).toBe(true);
    expect(
      pathsWritable(subject("w"), r, "write", [".githost/config"], opts).ok,
    ).toBe(true);
  });
  it("lets a grant naming .githost/ change them", () => {
    expect(pathsWritable(subject("g"), r, "write", [HOOKS_PATH], opts).ok).toBe(
      true,
    );
    expect(
      pathsWritable(subject("g"), r, "write", ["README.md"], opts),
    ).toMatchObject({ ok: false, path: "README.md", source: "g's grant" });
  });
});

describe("an agent's grant narrows its creator's paths", () => {
  it("parses paths beside refs, and shows them", () => {
    const g = parseGrant({
      permissions: { contents: "write" },
      repositories: "all",
      paths: ["projects/geo/"],
    });
    expect(g).toMatchObject({ paths: ["projects/geo/"] });
    expect(
      parseGrant({ permissions: {}, repositories: "all", paths: ["*"] }),
    ).toBe('grant.paths: "*" has a wildcard; name the folder instead');
    expect(grantJson(grant(["a/"]), new Map())?.paths).toEqual(["a/"]);
    expect(grantJson(grant(undefined), new Map())?.paths).toBeNull();
  });
  it("refuses a child wider than its creator, or with no paths under a creator that has them", () => {
    expect(exceeds(grant(["projects/geo/"]), grant(["projects/"]))).toBeNull();
    expect(exceeds(grant(["projects/"]), grant(["projects/geo/"]))).toBe(
      "path projects/ is outside the creator's grant (projects/geo/)",
    );
    expect(exceeds(grant(undefined), grant(["projects/geo/"]))).toBe(
      "paths: the creator's grant is limited to projects/geo/",
    );
    expect(exceeds(grant(["a/"]), grant(undefined))).toBeNull();
  });
  it("reads stored null or absent paths as every path, and keeps a stored list", () => {
    const base = {
      permissions: { contents: "write" as const },
      repositories: "all" as const,
      expiresAt: null,
    };
    expect("paths" in storedGrant({ ...base, paths: null })).toBe(false);
    expect(storedGrant({ ...base, paths: ["a/"] }).paths).toEqual(["a/"]);
  });
});
