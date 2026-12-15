import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  CANNOT,
  chargeOf,
  MAX_REPO_QUALIFIERS,
  searchCode,
  searchCommits,
  type CodeSearchQuery,
  type CommitSearchQuery,
} from "../src/search.ts";
import { HEAD, PARENT, TREE } from "./code-fake.ts";
import { ORIGIN, mona, world } from "./fakes.ts";

/** A search for `q`, its first page as GitHub's default. */
function query(
  q: string,
  more: Partial<CodeSearchQuery> = {},
): CodeSearchQuery {
  return { q, page: null, perPage: null, textMatch: false, ...more };
}

/** The listed items' `repository.full_name` and `path`, in order. */
function listed(body: Readonly<Record<string, unknown>>): string[] {
  const items = body["items"];
  assert.ok(Array.isArray(items));
  return items.map((it: unknown) => {
    assert.ok(typeof it === "object" && it !== null);
    const r: Readonly<Record<string, unknown>> = Object.fromEntries(
      Object.entries(it),
    );
    const repo = r["repository"];
    assert.ok(typeof repo === "object" && repo !== null);
    const named: Readonly<Record<string, unknown>> = Object.fromEntries(
      Object.entries(repo),
    );
    return String(named["full_name"]) + ":" + String(r["path"]);
  });
}

/** The body's first item as a record. */
function first(
  body: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const items = body["items"];
  assert.ok(Array.isArray(items));
  const it: unknown = items[0];
  assert.ok(typeof it === "object" && it !== null);
  return Object.fromEntries(Object.entries(it));
}

/** An HttpError of `status` whose message holds `text`. */
const refused = (status: number, text: string) => (e: unknown) =>
  e instanceof HttpError && e.status === status && e.message.includes(text);

void describe("search code", () => {
  void it("gives one repository's page as GitHub's, each item linked at the indexed commit", async () => {
    const { deps, counts } = world(mona);
    const body = await searchCode(deps, query("wrap repo:mona/kiosk"));
    assert.equal(body["total_count"], 3);
    assert.equal(body["incomplete_results"], false);
    assert.equal("unindexed" in body, false);
    assert.deepEqual(listed(body), [
      "mona/kiosk:src/wrap.ts",
      "mona/kiosk:src/header.ts",
      "mona/kiosk:docs/wrap.md",
    ]);
    const api = ORIGIN + "/api/v3/repos/mona/kiosk";
    assert.deepEqual(first(body), {
      name: "wrap.ts",
      path: "src/wrap.ts",
      sha: "a".repeat(40),
      url: api + "/contents/src/wrap.ts?ref=" + HEAD,
      git_url: api + "/git/blobs/" + "a".repeat(40),
      html_url: ORIGIN + "/mona/kiosk/blob/" + HEAD + "/src/wrap.ts",
      score: 9,
      language: "TypeScript",
      repository: {
        name: "kiosk",
        full_name: "mona/kiosk",
        html_url: ORIGIN + "/mona/kiosk",
        url: api,
        owner: { login: "mona" },
      },
    });
    assert.equal(counts.code, 1);
  });

  void it("gives text matches only when asked, as GitHub's text-match media type", async () => {
    const { deps } = world(mona);
    const body = await searchCode(
      deps,
      query("wrap repo:mona/kiosk", { textMatch: true }),
    );
    assert.deepEqual(first(body)["text_matches"], [
      {
        object_url:
          ORIGIN + "/api/v3/repos/mona/kiosk/contents/src/wrap.ts?ref=" + HEAD,
        object_type: "FileContent",
        property: "content",
        fragment: "export function wrap() {",
        matches: [{ text: "wrap", indices: [16, 20] }],
      },
    ]);
  });

  void it("merges several repositories by score, pages the merge, and says when one is incomplete", async () => {
    const { deps, counts } = world(mona);
    const all = await searchCode(
      deps,
      query("wrap repo:mona/kiosk repo:mona/notes"),
    );
    assert.equal(all["total_count"], 5);
    assert.equal(all["incomplete_results"], true);
    assert.deepEqual(listed(all), [
      "mona/kiosk:src/wrap.ts",
      "mona/notes:wrap.md",
      "mona/kiosk:src/header.ts",
      "mona/notes:a b.md",
      "mona/kiosk:docs/wrap.md",
    ]);
    assert.equal(counts.code, 2);
    const second = await searchCode(
      deps,
      query("wrap repo:mona/kiosk repo:mona/notes", {
        page: "2",
        perPage: "2",
      }),
    );
    assert.deepEqual(listed(second), [
      "mona/kiosk:src/header.ts",
      "mona/notes:a b.md",
    ]);
    // A path's segments are escaped in its links; notes is indexed at its own commit.
    const items = second["items"];
    assert.ok(Array.isArray(items));
    const it: unknown = items[1];
    assert.ok(typeof it === "object" && it !== null);
    assert.equal(
      Object.fromEntries(Object.entries(it))["html_url"],
      ORIGIN + "/mona/notes/blob/" + PARENT + "/a%20b.md",
    );
  });

  void it("names a repository whose code isn't indexed yet, rather than calling it empty", async () => {
    const { deps } = world(mona);
    const body = await searchCode(
      deps,
      query("wrap repo:mona/kiosk repo:mona/fresh"),
    );
    assert.deepEqual(body["unindexed"], ["mona/fresh"]);
    assert.equal(body["incomplete_results"], true);
    assert.equal(body["total_count"], 3);
  });

  void it("searches a repository named twice once, and takes fork: as searching the named one", async () => {
    const { deps, counts } = world(mona);
    const body = await searchCode(
      deps,
      query("wrap repo:mona/kiosk fork:true repo:mona/kiosk"),
    );
    assert.equal(body["total_count"], 3);
    assert.equal(counts.code, 1);
  });

  void it("tells a signed-in caller GitHub's 422 for a repository it can't read, and a stranger 404", async () => {
    await assert.rejects(
      searchCode(world(mona).deps, query("wrap repo:mona/secret")),
      refused(422, CANNOT),
    );
    await assert.rejects(
      searchCode(world().deps, query("wrap repo:mona/secret")),
      refused(404, "Not Found"),
    );
    // One unreadable among readable ones refuses the whole search, as GitHub does.
    await assert.rejects(
      searchCode(
        world(mona).deps,
        query("wrap repo:mona/kiosk repo:mona/secret"),
      ),
      refused(422, CANNOT),
    );
    // A malformed name can't be read either, and is refused before any call.
    const { deps, counts } = world(mona);
    await assert.rejects(
      searchCode(deps, query("wrap repo:kiosk")),
      refused(422, CANNOT),
    );
    assert.equal(counts.code, 0);
  });

  void it("refuses what it can't answer with a 422 that says why, before any call", async () => {
    const { deps, counts } = world(mona);
    const cases: readonly (readonly [CodeSearchQuery, string])[] = [
      [query(""), "q is missing"],
      [query("repo:mona/kiosk"), "a search term is required"],
      [query("wrap"), "add repo:owner/name"],
      [
        query(
          "wrap " +
            Array.from(
              { length: MAX_REPO_QUALIFIERS + 1 },
              (_, i) => "repo:mona/r" + String(i),
            ).join(" "),
        ),
        "at most " + String(MAX_REPO_QUALIFIERS) + " repo: qualifiers",
      ],
      [query("wrap repo:mona/kiosk", { page: "0" }), "positive integers"],
      [query("wrap repo:mona/kiosk", { perPage: "x" }), "positive integers"],
      [
        query("wrap repo:mona/kiosk", { page: "11", perPage: "100" }),
        "first 1000 search results",
      ],
      [
        query("wrap repo:mona/kiosk repo:mona/notes", {
          page: "2",
          perPage: "60",
        }),
        "first 100 results",
      ],
    ];
    for (const [q, text] of cases)
      await assert.rejects(searchCode(deps, q), refused(422, text), q.q);
    assert.equal(counts.code, 0);
  });

  void it("charges one a distinct repository named, at least one and at most the most it searches", () => {
    assert.equal(chargeOf("wrap"), 1);
    assert.equal(chargeOf("wrap repo:a/b repo:a/c REPO:a/b"), 2);
    assert.equal(
      chargeOf("x repo:a/b repo:a/c repo:a/d repo:a/e repo:a/f repo:a/g"),
      MAX_REPO_QUALIFIERS,
    );
  });

  void it("makes at most one call a named repository", () => {
    assert.equal(BOUNDS.searchCode, MAX_REPO_QUALIFIERS);
  });
});

void describe("search commits", () => {
  const commits = (q: string, more: Partial<CommitSearchQuery> = {}) => ({
    q,
    page: null,
    perPage: null,
    sort: null,
    order: null,
    ...more,
  });

  void it("gives a repository's commits as GitHub's commit search items", async () => {
    const { deps, counts } = world(mona);
    const body = await searchCommits(deps, commits("wrap repo:mona/kiosk"));
    assert.equal(body["total_count"], 2);
    assert.equal(body["incomplete_results"], false);
    const api = ORIGIN + "/api/v3/repos/mona/kiosk";
    const sha = "3".repeat(40);
    assert.deepEqual(first(body), {
      url: api + "/commits/" + sha,
      sha,
      html_url: ORIGIN + "/mona/kiosk/commit/" + sha,
      comments_url: api + "/commits/" + sha + "/comments",
      commit: {
        url: api + "/git/commits/" + sha,
        author: {
          name: "Mona",
          email: "101+mona@noreply.githost.test",
          date: "2026-12-03T12:00:00Z",
        },
        committer: {
          name: "Mona",
          email: "101+mona@noreply.githost.test",
          date: "2026-12-03T12:00:00Z",
        },
        message: "Wrap the header\n",
        tree: { url: api + "/git/trees/" + TREE, sha: TREE },
        comment_count: 0,
      },
      author: null,
      committer: null,
      parents: [
        {
          url: api + "/commits/" + PARENT,
          html_url: ORIGIN + "/mona/kiosk/commit/" + PARENT,
          sha: PARENT,
        },
      ],
      repository: {
        name: "kiosk",
        full_name: "mona/kiosk",
        html_url: ORIGIN + "/mona/kiosk",
        url: api,
        owner: { login: "mona" },
      },
      score: 4,
    });
    assert.equal(counts.code, 1);
  });

  void it("merges several repositories best first, or by a date, and is incomplete while one is still walked", async () => {
    const { deps } = world(mona);
    const both = "author:mona repo:mona/kiosk repo:mona/notes";
    const best = await searchCommits(deps, commits(both));
    assert.equal(best["total_count"], 3);
    assert.equal(best["incomplete_results"], true);
    const shas = (b: Readonly<Record<string, unknown>>) => {
      const items = b["items"];
      assert.ok(Array.isArray(items));
      return items.map((it: unknown) => {
        assert.ok(typeof it === "object" && it !== null && "sha" in it);
        return String(it.sha).slice(0, 1);
      });
    };
    assert.deepEqual(shas(best), ["3", "2", "1"]);
    const oldest = await searchCommits(
      deps,
      commits(both, { sort: "committer-date", order: "asc" }),
    );
    assert.deepEqual(shas(oldest), ["1", "2", "3"]);
  });

  void it("refuses a sort, an order or a scope it can't take, and an unreadable repository as code search does", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(
      searchCommits(deps, commits("wrap repo:mona/kiosk", { sort: "stars" })),
      refused(422, "sort must be"),
    );
    await assert.rejects(
      searchCommits(deps, commits("wrap repo:mona/kiosk", { order: "up" })),
      refused(422, "order must be"),
    );
    await assert.rejects(
      searchCommits(deps, commits("wrap")),
      refused(422, "commit search needs a repository"),
    );
    await assert.rejects(
      searchCommits(deps, commits("repo:mona/kiosk")),
      refused(422, "a search term or a qualifier"),
    );
    assert.equal(counts.code, 0);
    await assert.rejects(
      searchCommits(deps, commits("wrap repo:mona/secret")),
      refused(422, CANNOT),
    );
    await assert.rejects(
      searchCommits(world().deps, commits("wrap repo:mona/secret")),
      refused(404, "Not Found"),
    );
  });
});
