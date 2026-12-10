import { describe, expect, it } from "vitest";
import { links } from "../src/search/api";
import { target } from "../src/search/message";
import { parseQuery, terms } from "../src/search/query";

describe("code search query", () => {
  it("keeps phrases and regexes whole", () => {
    expect(terms(`foo "a b" /x y/ path:/src/ bar`)).toEqual(["foo", `"a b"`, "/x y/", "path:/src/", "bar"]);
  });
  it("takes repo:, org: and user: out of the engine's query", () => {
    expect(parseQuery("needle repo:alpha repo:acceptance/beta org:Acceptance path:src")).toEqual({
      text: "needle path:src",
      repos: ["alpha", "beta"],
      owners: ["acceptance"],
    });
    expect(parseQuery("needle").repos).toBeNull();
  });
  it("marks a repo: under another owner as one that can't exist", () => {
    expect(parseQuery("x repo:someone/alpha").repos).toEqual(["\0someone/alpha"]);
  });
});

describe("Link header", () => {
  const url = new URL("http://h/api/v3/search/code?q=x");
  it("has next and last on the first page, all four in the middle, none for one page", () => {
    expect(links(url, 1, 10, 35)).toBe('<http://h/api/v3/search/code?q=x&page=2&per_page=10>; rel="next", <http://h/api/v3/search/code?q=x&page=4&per_page=10>; rel="last"');
    expect(links(url, 2, 10, 35)?.match(/rel="(\w+)"/g)).toEqual(['rel="prev"', 'rel="next"', 'rel="last"', 'rel="first"']);
    expect(links(url, 1, 10, 5)).toBeNull();
  });
});

describe("search queue messages", () => {
  const push = (ref: string, extra: Record<string, unknown> = {}) => ({
    type: "push",
    repo: { full_name: "acceptance/atlas", visibility: "private" },
    payload: { ref, after: "a".repeat(40), ...extra },
  });
  it("takes our own {repo}", () => {
    expect(target({ repo: "atlas" })).toBe("atlas");
  });
  it("takes a platform push envelope to the default branch, by its repository", () => {
    expect(target(push("refs/heads/main", { default_branch: "main" }))).toBe("atlas");
    expect(target(push("refs/heads/main", { default_branch: "refs/heads/main" }))).toBe("atlas");
    // Without default_branch, the consumer's own HEAD check decides.
    expect(target(push("refs/heads/topic"))).toBe("atlas");
    expect(target({ ...push("refs/heads/main"), repo: { full_name: "octo/atlas" } })).toBe("octo/atlas");
  });
  it("drops other branches, deletions, tags, other event types and junk", () => {
    expect(target(push("refs/heads/topic", { default_branch: "main" }))).toBeNull();
    expect(target(push("refs/heads/main", { default_branch: "main", after: "0".repeat(40) }))).toBeNull();
    expect(target(push("refs/tags/v1"))).toBeNull();
    expect(target({ ...push("refs/heads/main"), type: "issues" })).toBeNull();
    expect(target(null)).toBeNull();
    expect(target({ nope: 1 })).toBeNull();
  });
});
