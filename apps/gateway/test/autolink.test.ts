import { describe, expect, it } from "vitest";
import { candidates, link, type Resolved } from "../src/releases/autolink";

const r: Resolved = {
  full: "acme/atlas",
  origin: "",
  issues: new Map([
    [12, false],
    [14, true],
  ]),
  accounts: new Map([["rhea", "User"]]),
  commits: new Map([["abcdef1", "abcdef1234567890abcdef1234567890abcdef12"]]),
};

describe("release-notes autolinks", () => {
  it("links #n, a commit id and @login in text", () => {
    expect(
      link("<p>Fixes #12 and #14, see abcdef1, thanks @rhea.</p>", r),
    ).toBe(
      '<p>Fixes <a href="/acme/atlas/issues/12" class="issue-link">#12</a> and <a href="/acme/atlas/pull/14" class="issue-link">#14</a>, see <a href="/acme/atlas/commit/abcdef1234567890abcdef1234567890abcdef12" class="commit-link"><code>abcdef1</code></a>, thanks <a href="/rhea" class="user-mention">@rhea</a>.</p>',
    );
  });
  it("leaves unknown numbers and logins as text; links foreign references unchecked", () => {
    expect(link("<p>#99 @nobody other/repo#3</p>", r)).toBe(
      '<p>#99 @nobody <a href="/other/repo/issues/3" class="issue-link">other/repo#3</a></p>',
    );
  });
  it("never touches attributes, even with > inside a quoted value", () => {
    const html =
      '<p><img src="/i.png" alt="a>#12 @rhea" title="b>#12 abcdef1"> after #12</p>';
    expect(link(html, r)).toBe(
      '<p><img src="/i.png" alt="a>#12 @rhea" title="b>#12 abcdef1"> after <a href="/acme/atlas/issues/12" class="issue-link">#12</a></p>',
    );
    expect(link("<p><a href=\"/x\" title='c>@rhea'>#12</a></p>", r)).toBe(
      "<p><a href=\"/x\" title='c>@rhea'>#12</a></p>",
    );
  });
  it("skips a, code, pre, kbd and samp", () => {
    const html =
      '<pre><code>x >#12 @rhea abcdef1</code></pre><p><code>#12</code> <a href="/y">#14</a> <kbd>#12</kbd> <samp>@rhea</samp></p>';
    expect(link(html, r)).toBe(html);
  });
  it("takes candidates from prose only (code spans and blocks don't use lookup slots)", () => {
    expect(
      candidates(
        "`#1 @a abcdef9` #2 @b\n```\n#3 @c 1234567\n```\nabcdef1",
        "acme/atlas",
      ),
    ).toEqual({ numbers: [2], logins: ["b"], shas: ["abcdef1"] });
  });
});
