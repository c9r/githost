import { describe, expect, it } from "vitest";
// Scoped agents' names (ARCHITECTURE.md "Agents"): the end-to-end checks are tests/api/scoped-agents.ts.
import {
  loginShaped,
  scopedLogin,
  scopedParts,
  USER_ENDPOINTS,
  validAccountLogin,
  validAgentName,
} from "../src/accounts/names";
import { ROUTES, scopedUserPath } from "../src/api/v3";

describe("scoped agents: names", () => {
  it("an owned agent's login is owner/name, split at its one slash", () => {
    expect(scopedLogin("acme", "reviewer")).toBe("acme/reviewer");
    expect(scopedParts("acme/reviewer")).toEqual({
      owner: "acme",
      name: "reviewer",
    });
    for (const bad of [
      "acme",
      "acme/",
      "/reviewer",
      "acme/re/v",
      "-a/b",
      "a/-b",
    ])
      expect(scopedParts(bad), bad).toBeNull();
  });

  it("names that are /users/{u}/… endpoints can't be an agent's", () => {
    for (const word of ["repos", "Orgs", "tokens", "events", "followers"])
      expect(validAgentName(word), word).toBe(false);
    expect(validAgentName("reviewer")).toBe(true);
  });

  it("a scoped login is an account login and login-shaped; a deeper path isn't", () => {
    expect(validAccountLogin("acme/reviewer")).toBe(true);
    expect(loginShaped("acme/reviewer")).toBe(true);
    expect(validAccountLogin("acme/reviewer/x")).toBe(false);
    expect(loginShaped("acme/reviewer/x")).toBe(false);
  });
});

describe("scoped agents: /users/owner/name", () => {
  it("is rewritten to the encoded login, unless its second segment is an endpoint", () => {
    expect(scopedUserPath("/users/acme/reviewer")).toBe(
      "/users/acme%2Freviewer",
    );
    expect(scopedUserPath("/users/acme/reviewer/tokens/3")).toBe(
      "/users/acme%2Freviewer/tokens/3",
    );
    expect(scopedUserPath("/users/acme/repos")).toBe("/users/acme/repos");
    expect(scopedUserPath("/users/acme/tokens")).toBe("/users/acme/tokens");
    expect(scopedUserPath("/users/acme")).toBe("/users/acme");
    expect(scopedUserPath("/users/acme%2Freviewer")).toBe(
      "/users/acme%2Freviewer",
    );
    expect(scopedUserPath("/repos/acme/reviewer")).toBe("/repos/acme/reviewer");
  });
});

describe("scoped agents: reserved names", () => {
  it("every /users/:login/<word> route's word is reserved, so /users/owner/<word> is never an agent", () => {
    const words = ROUTES.map(
      (r) => /^\/users\/:[^/]+\/([^/:]+)/.exec(r.pattern)?.[1],
    ).filter((w) => w !== undefined);
    expect(words.length).toBeGreaterThan(0);
    for (const w of words) expect(USER_ENDPOINTS.has(w), w).toBe(true);
  });
});
