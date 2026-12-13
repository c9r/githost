import { describe, expect, it } from "vitest";
import { links } from "../src/search/api";
import { target, work } from "../src/search/message";
import { mentionsIn } from "../src/search/issues";
import {
  COMMIT_FIELDS,
  dateRange,
  ISSUE_FIELDS,
  numRange,
  parseMeta,
  REPO_FIELDS,
} from "../src/search/metaquery";
import { parseQuery, terms } from "../src/search/query";

describe("code search query", () => {
  it("keeps phrases and regexes whole", () => {
    expect(terms(`foo "a b" /x y/ path:/src/ bar`)).toEqual([
      "foo",
      `"a b"`,
      "/x y/",
      "path:/src/",
      "bar",
    ]);
  });
  it("takes repo:, org: and user: out of the engine's query", () => {
    expect(
      parseQuery(
        "needle repo:alpha repo:acceptance/beta org:Acceptance path:src",
      ),
    ).toEqual({
      text: "needle path:src",
      repos: ["alpha", "beta"],
      owners: ["acceptance"],
      fork: undefined,
    });
    expect(parseQuery("needle").repos).toBeUndefined();
  });
  it("takes fork:true and fork:only out too (fork:false is the default)", () => {
    expect(parseQuery("needle fork:only repo:a").fork).toBe("only");
    expect(parseQuery("needle fork:TRUE").fork).toBe("true");
    expect(parseQuery("needle fork:false")).toMatchObject({
      text: "needle",
      fork: undefined,
    });
  });
  it("keeps a repo: under another owner as its handle, and marks malformed names impossible", () => {
    expect(
      parseQuery("x repo:someone/alpha repo:acceptance/beta repo:a/b/c").repos,
    ).toEqual(["someone/alpha", "beta", "\0a/b/c"]);
  });
});

describe("Link header", () => {
  const url = new URL("http://h/api/v3/search/code?q=x");
  it("has next and last on the first page, all four in the middle, none for one page", () => {
    expect(links(url, 1, 10, 35)).toBe(
      '<http://h/api/v3/search/code?q=x&page=2&per_page=10>; rel="next", <http://h/api/v3/search/code?q=x&page=4&per_page=10>; rel="last"',
    );
    expect(links(url, 2, 10, 35)?.match(/rel="(\w+)"/g)).toEqual([
      'rel="prev"',
      'rel="next"',
      'rel="last"',
      'rel="first"',
    ]);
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
    expect(target(push("refs/heads/main", { default_branch: "main" }))).toBe(
      "atlas",
    );
    expect(
      target(push("refs/heads/main", { default_branch: "refs/heads/main" })),
    ).toBe("atlas");
    // Without default_branch, the consumer's own HEAD check decides.
    expect(target(push("refs/heads/topic"))).toBe("atlas");
    expect(
      target({ ...push("refs/heads/main"), repo: { full_name: "octo/atlas" } }),
    ).toBe("octo/atlas");
  });
  it("drops other branches, deletions, tags, other event types and junk", () => {
    expect(
      target(push("refs/heads/topic", { default_branch: "main" })),
    ).toBeNull();
    expect(
      target(
        push("refs/heads/main", {
          default_branch: "main",
          after: "0".repeat(40),
        }),
      ),
    ).toBeNull();
    expect(target(push("refs/tags/v1"))).toBeNull();
    expect(
      target({ ...push("refs/heads/main"), type: "milestone" }),
    ).toBeNull();
    expect(
      target({
        ...push("refs/heads/main"),
        type: "repository",
        action: "privatized",
      }),
    ).toBeNull();
    expect(target(null)).toBeNull();
    expect(target({ nope: 1 })).toBeNull();
  });
  it("drops issue and pull request events, deleted repositories and earlier releases' issue and deleted kinds; a created repository is an index", () => {
    const ev = (type: string, action: string | null = null) => ({
      type,
      action,
      at: "2026-12-10T09:00:00.000Z",
      repo: { full_name: "acceptance/atlas" },
      payload: { number: 3 },
    });
    for (const t of ["issues", "issue_comment", "pull_request", "label"])
      expect(work(ev(t, "opened"))).toBeNull();
    expect(work(ev("repository", "created"))).toEqual({
      repo: "atlas",
      at: Date.parse("2026-12-10T09:00:00.000Z"),
    });
    expect(work({ repo: "atlas", kind: "commits" })).toEqual({
      repo: "atlas",
      kind: "commits",
    });
    expect(work(ev("repository", "deleted"))).toBeNull();
    expect(work({ repo: "atlas", kind: "deleted" })).toBeNull();
    expect(work({ repo: "atlas", kind: "issues", full: true })).toBeNull();
  });
});

describe("repository and commit queries", () => {
  it("quotes free text for FTS5 and scopes in:", () => {
    expect(
      parseMeta(`parser "x"y in:name`, REPO_FIELDS, ["name", "description"])
        .match,
    ).toBe(`{name} : "parser"* AND {name} : """x""y"*`);
    expect(parseMeta("fix NOT", COMMIT_FIELDS, []).match).toBe(
      `"fix"* AND "NOT"*`,
    );
  });
  it("reads GitHub's date ranges", () => {
    const d = Date.parse("2024-01-01");
    expect(dateRange(">2024-01-01")).toEqual({
      lo: d + 86_400_000,
      hi: undefined,
    });
    expect(dateRange(">=2024-01-01")).toEqual({ lo: d, hi: undefined });
    expect(dateRange("<2024-01-01")).toEqual({ lo: undefined, hi: d });
    expect(dateRange("2024-01-01..*")).toEqual({ lo: d, hi: undefined });
    expect(dateRange("2024-01-01")).toEqual({ lo: d, hi: d + 86_400_000 });
  });
  it("collects commit qualifiers and refuses what it can't read", () => {
    const q = parseMeta(
      "fix author-email:A@x.org merge:false hash:abc12 committer-date:<2030-01-01 repo:acceptance/r",
      COMMIT_FIELDS,
      [],
    );
    expect(q.eq).toEqual({ author_email: ["a@x.org"], sha: ["abc12"] });
    expect(q.merge).toBe(false);
    expect(q.repos).toEqual(["r"]);
    expect(q.ranges.committer_date).toEqual({
      lo: undefined,
      hi: Date.parse("2030-01-01"),
    });
    expect(
      parseMeta("x merge:maybe pushed:soon", REPO_FIELDS, []).invalid,
    ).toEqual(["merge:maybe", "pushed:soon"]);
  });
  it("collects issue qualifiers", () => {
    const q = parseMeta(
      'crash is:pr is:merged author:Ann involves:bob label:bug label:"good first" no:assignee comments:>2 in:title,comments',
      ISSUE_FIELDS,
      ["title", "body", "comments"],
    );
    expect(q.is).toEqual(["pr", "merged"]);
    expect(q.no).toEqual(["assignee"]);
    expect(q.people).toEqual([
      { roles: ["author"], login: "ann" },
      { roles: undefined, login: "bob" },
    ]);
    expect(q.labels).toEqual(["bug", "good first"]);
    expect(q.nums.comments).toEqual({ lo: 3, hi: undefined });
    expect(q.match).toBe(`{title comments} : "crash"*`);
    expect(
      parseMeta("is:maybe no:milestone comments:lots", ISSUE_FIELDS, [])
        .invalid,
    ).toEqual(["is:maybe", "no:milestone", "comments:lots"]);
  });
  it("reads number ranges and mentions", () => {
    expect(numRange("3")).toEqual({ lo: 3, hi: 4 });
    expect(numRange("<=3")).toEqual({ lo: undefined, hi: 4 });
    expect(numRange("1..*")).toEqual({ lo: 1, hi: undefined });
    expect(numRange("x")).toBeUndefined();
    expect(mentionsIn("hi @Ann-x1, cc @bob. not a@b.c or `@`")).toEqual([
      "ann-x1",
      "bob",
    ]);
  });
});

describe("UI URLs (search/names.ts)", () => {
  it("builds every html_url from accounts/names.ts repoHtmlUrl, as GitHub's /<owner>/<name>", async () => {
    const { blobUrl, htmlUrl } = await import("../src/search/names");
    expect(htmlUrl("http://h", "atlas")).toBe("http://h/acceptance/atlas");
    expect(htmlUrl("http://h", "una/lib")).toBe("http://h/una/lib");
    expect(blobUrl("http://h", "una/lib", "abc", "src/a b.ts")).toBe(
      "http://h/una/lib/blob?ref=abc&path=src%2Fa+b.ts",
    );
  });
});

describe("qualifiers that aren't ours", () => {
  it("are words, even a name every object has", () => {
    for (const fields of [REPO_FIELDS, COMMIT_FIELDS, ISSUE_FIELDS]) {
      const q = parseMeta("x constructor:y", fields, []);
      expect(q.words).toEqual(["x", "constructor:y"]);
      expect(q.invalid).toEqual([]);
    }
  });
});
