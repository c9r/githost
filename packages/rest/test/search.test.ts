import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import {
  BOUNDS,
  CANNOT,
  chargeOf,
  MAX_REPO_QUALIFIERS,
  searchCode,
  searchCommits,
  searchIssues,
  searchRepositories,
  type CodeSearchQuery,
  type CommitSearchQuery,
  type MetaSearchQuery,
} from "../src/search.ts";
import { HEAD, PARENT, TREE } from "./code-fake.ts";
import {
  AGENT,
  KIOSK,
  ORIGIN,
  READS_ASKED,
  WEB,
  mona,
  total,
  world,
} from "./fakes.ts";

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

/** An HttpError of `status` whose message, or one of its field errors' (GitHub's `errors[]`), holds `text`. */
const refused = (status: number, text: string) => (e: unknown) =>
  e instanceof HttpError &&
  e.status === status &&
  [e.message, ...(e.errors ?? []).map((f) => f.message ?? "")].some((m) =>
    m.toLowerCase().includes(text.toLowerCase()),
  );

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
        line: 3,
        matches: [{ text: "wrap", indices: [16, 20] }],
      },
    ]);
  });

  void it("says what its index left out: files matched by path alone, and matching lines not listed", async () => {
    const { deps } = world(mona);
    const body = await searchCode(
      deps,
      query("wrap repo:mona/kiosk", { textMatch: true }),
    );
    assert.equal(body["path_only_files"], 2);
    const items = body["items"];
    assert.ok(Array.isArray(items));
    assert.deepEqual(
      items.map((it: Readonly<Record<string, unknown>>) => [
        it["path_only"],
        it["text_matches_omitted"],
      ]),
      [
        [undefined, undefined],
        [undefined, 3],
        [true, undefined],
      ],
    );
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

  void it("asks each repository for fork:only, and refuses a fork: it doesn't know", async () => {
    const asked: unknown[] = [];
    const { deps } = world(mona);
    const client: Parameters<typeof searchCode>[2] = {
      read: (access, req) => {
        asked.push(req.params);
        return codeClient.read(access, req);
      },
    };
    await searchCode(
      deps,
      query('"two  words" repo:mona/kiosk fork:only REPO:Mona/Kiosk'),
      client,
    );
    // A phrase keeps its spaces, and a repository named in two cases is one.
    assert.deepEqual(asked, [
      { q: '"two  words"', fork: "only", page: 1, per_page: 30 },
    ]);
    await searchCode(deps, query("wrap repo:mona/kiosk"), client);
    assert.deepEqual(asked[1], { q: "wrap", page: 1, per_page: 30 });
    await assert.rejects(
      searchCode(deps, query("wrap repo:mona/kiosk fork:no"), client),
      refused(422, "fork: is true or only"),
    );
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

  void it("tells a stranger a private repository is missing, though the code read asks it to sign in", async () => {
    const client: Parameters<typeof searchCode>[2] = {
      read: () =>
        Promise.resolve({
          refused: "auth",
          message: "authentication required",
        }),
    };
    await assert.rejects(
      searchCode(world().deps, query("wrap repo:mona/secret"), client),
      refused(404, "Not Found"),
    );
    // A caller with a credential the read didn't take is told to fix it.
    await assert.rejects(
      searchCode(world(mona).deps, query("wrap repo:mona/secret"), client),
      refused(401, "authentication required"),
    );
  });

  void it("says what's wrong with the query as GitHub's Validation Failed, naming the field", async () => {
    const { deps } = world(mona);
    const e: unknown = await searchCode(deps, query("wrap")).then(
      () => undefined,
      (x: unknown) => x,
    );
    assert.ok(e instanceof HttpError);
    assert.equal(e.status, 422);
    assert.equal(e.message, "Validation Failed");
    assert.deepEqual(e.errors, [
      {
        resource: "Search",
        field: "q",
        code: "missing",
        message:
          "Code search needs a repository: add repo:owner/name (up to 5).",
      },
    ]);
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

void describe("search issues and repositories", () => {
  const meta = (q: string, more: Partial<MetaSearchQuery> = {}) => ({
    q,
    page: null,
    perPage: null,
    sort: null,
    order: null,
    ...more,
  });
  /** The last merged read's query params. */
  const lastAsked = (): URLSearchParams => {
    const u = READS_ASKED.at(-1);
    assert.ok(u !== undefined);
    return u.searchParams;
  };

  void it("gives issues and pull requests as GitHub's issue search items, gh's repository_url included", async () => {
    const { deps } = world(mona);
    const body = await searchIssues(deps, meta("header"));
    assert.equal(body["total_count"], 2);
    const api = ORIGIN + "/api/v3/repos/hubber/web";
    const pull = first(body);
    assert.equal(pull["repository_url"], api);
    assert.equal(pull["html_url"], ORIGIN + "/hubber/web/pull/7");
    // A Bot's owner, as GET /users/:login shows it (githost/githost#19).
    assert.deepEqual(pull["user"], {
      login: "mona/helper",
      id: AGENT,
      type: "Bot",
      agent_owner: { login: "mona", type: "User" },
    });
    assert.deepEqual(pull["pull_request"], {
      url: api + "/pulls/7",
      html_url: ORIGIN + "/hubber/web/pull/7",
      merged_at: "2026-01-10T00:00:00Z",
    });
    assert.equal(pull["state"], "closed");
    assert.deepEqual(pull["labels"], [{ name: "bug", color: "d73a4a" }]);
    assert.equal(lastAsked().get("q"), "header");
  });

  void it("narrows by the query's qualifiers, @me as the caller, and a login nobody has matches nothing", async () => {
    const { deps, counts } = world(mona);
    await searchIssues(deps, meta("is:issue is:open author:@me header"));
    const p = lastAsked();
    assert.equal(p.get("kind"), "issue");
    assert.equal(p.get("state"), "open");
    const before = counts.reads;
    const none = await searchIssues(deps, meta("author:nobody-here header"));
    assert.deepEqual(none, {
      total_count: 0,
      incomplete_results: false,
      items: [],
    });
    assert.equal(counts.reads, before);
    // user: and org: (gh search --owner) narrow to the owner's repositories.
    await searchIssues(deps, meta("header user:@me"));
    assert.equal(lastAsked().get("ownerId"), String(mona.accountId));
    assert.deepEqual(
      await searchIssues(deps, meta("org:nobody-here header")),
      none,
    );
  });

  void it("orders the window by created or comments when asked, and says a larger set is cut", async () => {
    const { deps } = world(mona);
    const byComments = await searchIssues(
      deps,
      meta("header", { sort: "comments" }),
    );
    const numbers = (b: Readonly<Record<string, unknown>>) => {
      const items = b["items"];
      assert.ok(Array.isArray(items));
      return items.map((it: unknown) =>
        typeof it === "object" && it !== null && "number" in it
          ? it.number
          : null,
      );
    };
    assert.deepEqual(numbers(byComments), [3, 7]);
    const oldest = await searchIssues(
      deps,
      meta("header", { sort: "created", order: "asc" }),
    );
    assert.deepEqual(numbers(oldest), [3, 7]);
    // A second page reads the window to its end and cuts it.
    const second = await searchIssues(
      deps,
      meta("header", { page: "2", perPage: "1" }),
    );
    assert.deepEqual(numbers(second), [3]);
    assert.equal(lastAsked().get("limit"), "2");
    // A sort of its own reads every result a page can reach, so one per page is still the
    // most commented, not the newest updated.
    const top = await searchIssues(
      deps,
      meta("header", { sort: "comments", perPage: "1" }),
    );
    assert.deepEqual(numbers(top), numbers(byComments).slice(0, 1));
    assert.equal(lastAsked().get("limit"), "100");
  });

  void it("searches one repo: the caller reads, and refuses one it doesn't as code search does", async () => {
    const { deps } = world(mona);
    await searchIssues(deps, meta("header repo:hubber/web"));
    assert.equal(lastAsked().get("repoId"), String(WEB));
    await assert.rejects(
      searchIssues(deps, meta("header repo:hubber/secret")),
      refused(422, CANNOT),
    );
    await assert.rejects(
      searchIssues(world().deps, meta("header repo:hubber/secret")),
      refused(404, "Not Found"),
    );
    await assert.rejects(
      searchIssues(deps, meta("header", { sort: "reactions" })),
      refused(422, "sort must be"),
    );
    await assert.rejects(
      searchIssues(deps, meta("header", { page: "2", perPage: "100" })),
      refused(422, "first 100 results"),
    );
  });

  void it("searches up to two repositories, each read once to the page's end and merged newest first", async () => {
    const { deps, counts } = world(mona);
    const asked = READS_ASKED.length;
    const before = total(counts);
    const body = await searchIssues(
      deps,
      // An old name and another case are the repositories they name.
      meta(
        "header repo:hubber/web repo:hubber/website repo:Mona/Kiosk repo:mona/kiosk",
        { page: "2", perPage: "1" },
      ),
    );
    const reads = READS_ASKED.slice(asked).map((u) => [
      u.searchParams.get("repoId"),
      u.searchParams.get("limit"),
    ]);
    assert.deepEqual(reads, [
      [String(WEB), "2"],
      [String(KIOSK), "2"],
    ]);
    // Both repositories' totals; the names, two accesses, two reads, and who and where (2).
    assert.equal(body["total_count"], 4);
    assert.equal(total(counts) - before, 7);
    assert.ok(Array.isArray(body["items"]) && body["items"].length === 1);
    await assert.rejects(
      searchIssues(deps, meta("header repo:mona/kiosk repo:hubber/secret")),
      refused(422, CANNOT),
    );
    // Three repositories are one too many for an issue search, whatever their names.
    await assert.rejects(
      searchIssues(
        deps,
        meta("header repo:hubber/web repo:mona/kiosk repo:hubber/secret"),
      ),
      refused(422, "at most 2 repositories"),
    );
    const six = [1, 2, 3, 4, 5, 6].map((n) => "repo:mona/r" + String(n));
    await assert.rejects(
      searchIssues(deps, meta("header " + six.join(" "))),
      refused(422, "at most 5 repo:"),
    );
  });

  void it("refuses a qualifier it can't apply, naming it, before reading anything", async () => {
    const { deps, counts } = world(mona);
    const before = total(counts);
    await assert.rejects(
      searchIssues(deps, meta("header in:title milestone:v1 is:open")),
      refused(422, "can't apply in:title, milestone:v1:"),
    );
    await assert.rejects(
      searchIssues(deps, meta("header state:open is:closed")),
      refused(422, "can't apply is:closed:"),
    );
    await assert.rejects(
      searchRepositories(deps, meta("web stars:>5")),
      refused(422, "can't apply stars:>5:"),
    );
    assert.equal(total(counts), before);
    // In quotes it's words; and gh's own spellings are read.
    await searchIssues(deps, meta('"fatal error:header" type:pr state:open'));
    const p = lastAsked();
    assert.equal(p.get("q"), '"fatal error:header"');
    assert.equal(p.get("kind"), "pull");
    assert.equal(p.get("state"), "open");
  });

  void it("gives repositories as GitHub's, ranked, narrowed by user: and in:, and sorted by the latest push", async () => {
    const { deps, counts } = world(mona);
    const before = counts.reads;
    const body = await searchRepositories(
      deps,
      meta("web user:hubber in:name"),
    );
    assert.equal(counts.reads - before, 1);
    const p = lastAsked();
    assert.equal(p.get("rank"), "bm25");
    assert.equal(p.get("q"), "web");
    assert.equal(body["total_count"], 3);
    const repo = first(body);
    assert.equal(repo["full_name"], "hubber/web");
    assert.equal(repo["private"], false);
    assert.equal(repo["default_branch"], "main");
    assert.equal(repo["fork"], false);
    assert.deepEqual(
      typeof repo["owner"] === "object" && repo["owner"] !== null
        ? Object.fromEntries(
            Object.entries(repo["owner"]).filter(([k]) =>
              ["login", "type"].includes(k),
            ),
          )
        : null,
      { login: "hubber", type: "User" },
    );
    await searchRepositories(deps, meta("web", { sort: "updated" }));
    assert.equal(lastAsked().get("sort"), "updated");
    // A sort there's nothing to order by: best match, said so.
    const stars = await searchRepositories(
      deps,
      meta("web", { sort: "stars" }),
    );
    assert.equal(stars["incomplete_results"], true);
    await assert.rejects(
      searchRepositories(deps, meta("web", { sort: "size" })),
      refused(422, "sort must be"),
    );
  });
});
