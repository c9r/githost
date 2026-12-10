import { describe, expect, it } from "vitest";
import { links } from "../src/search/api";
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
