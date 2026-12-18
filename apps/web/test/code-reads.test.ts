// web's code reads over repo's RepoService POST /code/:action (src/lib/code/reads.ts): what each
// sends, how it shapes the answer into what the pages read, its fixed joins, and its refusals.
// The client is a fake CodeClient answering plat-pack's fixtures (apps/repo/test/fixtures/packs)
// or answers built here in the engine contract's types.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "@githost/lib/http-error";
import type {
  CodeActions,
  CodeBranches,
  CodeCommit,
} from "@githost/engine/contract";
import type {
  CodeAnswered,
  CodeClient,
  CodeFailed,
  CodeReadRequest,
  CodeStreamRequest,
  CodeStreamed,
  Refused,
  SurfaceAccess,
} from "@githost/repo/packs";
import { ApiError } from "../src/lib/api-error.ts";
import {
  GrantStale,
  codeReads,
  readmeLinks,
  repoName,
  type CodeJoins,
} from "../src/lib/code/reads.ts";
import { INLINE, intParam, parseRanges } from "../src/lib/code/shape.ts";
import type { Person } from "../src/lib/directory/people.ts";

const fixtures = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../repo/test/fixtures/packs",
);
interface Fixture {
  request: CodeReadRequest | CodeStreamRequest;
  response: Answer;
}
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(join(fixtures, `${name}.json`), "utf8")) as Fixture;

const ACCESS = {
  RepoService: {} as SurfaceAccess["RepoService"],
  claim: "web-claim",
};

type Sent = CodeReadRequest | CodeStreamRequest;
type Answer = CodeAnswered<unknown> | CodeStreamed | CodeFailed | Refused;

/**
 * A CodeClient that answers each read with `answer(req)`, and records what it was sent. The test
 * picks each answer for the action it asks, so it stands for the action's type here.
 */
function fakeClient(answer: (req: Sent) => Answer) {
  const sent: Sent[] = [];
  const reply = <T>(access: SurfaceAccess, req: Sent): Promise<T> => {
    assert.equal(access.claim, "web-claim");
    sent.push(req);
    return Promise.resolve(answer(req) as T);
  };
  const client: CodeClient = {
    read: (access, req) => reply(access, req),
    stream: (access, req) => reply(access, req),
  };
  return { client, sent };
}

/** Joins that record their calls; each answers what it's given. */
function fakeJoins(
  over: Partial<{
    people: Record<string, Person>;
    pulls: Awaited<ReturnType<CodeJoins["pullsForHeads"]>>;
    releases: Awaited<ReturnType<CodeJoins["releasesForTags"]>>;
  }> = {},
) {
  const calls: string[] = [];
  const joins: CodeJoins = {
    people: (emails) => {
      calls.push(`people:${emails.join(",")}`);
      return Promise.resolve((e: string) => over.people?.[e] ?? null);
    },
    pullsForHeads: (repo, heads) => {
      calls.push(`pulls:${repo}:${heads.join(",")}`);
      return Promise.resolve(over.pulls ?? []);
    },
    releasesForTags: (repo, tags) => {
      calls.push(`releases:${repo}:${tags.join(",")}`);
      return Promise.resolve(over.releases ?? []);
    },
  };
  return { joins, calls };
}

const json = <A extends keyof CodeActions>(
  value: CodeActions[A]["answer"],
): Answer => ({ ok: true, value });

function bytesStream(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const x of chunks) c.enqueue(x);
      c.close();
    },
  });
}
const streamed = (
  body: ReadableStream<Uint8Array> | null,
  over: Partial<{
    oid: string;
    size: number | null;
    ref: string | null;
    type: string;
  }> = {},
): Answer => ({
  ok: true,
  status: 200,
  type: over.type ?? "application/octet-stream",
  body,
  oid: over.oid ?? "b".repeat(40),
  size: over.size ?? null,
  ref: over.ref ?? null,
});

const sig = (email: string) => ({ name: "N", email, at: 1 });
const commit = (oid: string, email = "a@example.com"): CodeCommit => ({
  oid,
  parents: [],
  author: sig(email),
  committer: sig(email),
  message: "m",
  pushedBy: null,
  provenance: { pushed_by: null, chain: [], chain_ids: [], sessions: [] },
});

function reads(
  answer: (req: Sent) => Answer,
  joins = fakeJoins(),
  session = false,
) {
  const c = fakeClient(answer);
  return {
    ...c,
    calls: joins.calls,
    code: codeReads({
      client: c.client,
      access: ACCESS,
      joins: joins.joins,
      session,
      viewer: session ? { accountId: 1 } : undefined,
    }),
  };
}

void describe("search", () => {
  void test("a repository's search asks it, then each repository the query names, once each", async () => {
    const r = reads(() =>
      json<"search">({
        total_count: 0,
        incomplete_results: false,
        items: [],
        indexed: "a".repeat(40),
        behind: false,
      }),
    );
    await r.code.searchCode(
      "acme/widgets",
      { q: "x repo:acme/gears repo:Acme/Widgets", page: 1, per_page: 20 },
      "https://githost.example",
    );
    assert.deepEqual(
      r.sent.map((s) => [s.repo, s.params]),
      [
        [
          { owner: "acme", name: "widgets" },
          { q: "x", page: 1, per_page: 20 },
        ],
        [
          { owner: "acme", name: "gears" },
          { q: "x", page: 1, per_page: 20 },
        ],
      ],
    );
  });
});

void describe("requests", () => {
  void test("a repository handle becomes the RepoName /code takes; a bare name is the acceptance org's", () => {
    assert.deepEqual(repoName("acme/widgets"), {
      owner: "acme",
      name: "widgets",
    });
    assert.deepEqual(repoName("w"), { owner: "acceptance", name: "w" });
  });

  void test("tree names the ref and path as given, and the answer is the page's Tree", async () => {
    const f = fixture("code-tree");
    const r = reads(() => f.response);
    const t = await r.code.tree("acme/widgets", { ref: "main", path: "" });
    assert.deepEqual(r.sent, [
      {
        repo: f.request.repo,
        action: "tree",
        params: { ref: "main", path: "", limit: 10_000 },
      },
    ]);
    assert.equal(t.ref, "refs/heads/main");
    assert.equal(t.entries[0]?.name, "README.md");
  });

  void test("a pull request's files and commits name the pull, so a fork's head is found; other reads don't", async () => {
    // Each answers not-found: what's checked is what was sent.
    const missing = fixture("code-not-found").response;
    const r = reads(() => missing);
    const pull = { base: "main", head: "h", page: 1, pull: 7 };
    await r.code.pullFiles("acme/widgets", pull).catch(() => null);
    await r.code.pullCommits("acme/widgets", pull).catch(() => null);
    await r.code.commits("acme/widgets").catch(() => null);
    assert.deepEqual(
      r.sent.map((x) => x.pull),
      [7, 7, undefined],
    );
  });

  void test("an absent ref isn't sent: the Repo DO reads HEAD", async () => {
    const r = reads(() => json<"log">([]));
    await r.code.commits("acme/widgets");
    assert.deepEqual(r.sent[0]?.params, { limit: 50 });
  });

  void test("every read is one /code call; blame, branches and tags add only their fixed joins", async () => {
    const joins = fakeJoins();
    const r = reads((req) => {
      if (req.action === "blame")
        return json<"blame">({
          ref: "main",
          commit: "c",
          path: "a",
          lines: 1,
          ranges: [],
          commits: { c: { ...commit("c", "1+ines@noreply.githost.example") } },
          stats: { commitsTraversed: 1, blobsDiffed: 0, ms: 1 },
          cached: false,
        });
      const page: CodeBranches = {
        default: "main",
        total: 2,
        page: 1,
        perPage: 30,
        branches: [
          {
            name: "main",
            oid: "1",
            author: sig("x@example.com"),
            committedAt: 1,
            ahead: 0,
            behind: 0,
            countsCapped: false,
            aheadCapped: false,
            behindCapped: false,
            protected: true,
          },
          {
            name: "dev",
            oid: "2",
            author: sig("2+bot@noreply.githost.example"),
            committedAt: 1,
            ahead: 1,
            behind: 0,
            countsCapped: false,
            aheadCapped: false,
            behindCapped: false,
            protected: false,
          },
        ],
      };
      return json<"branches">(page);
    }, joins);
    await r.code.blame("acme/widgets", { path: "a" });
    assert.equal(r.sent.length, 1);
    assert.deepEqual(joins.calls, ["people:1+ines@noreply.githost.example"]);
    await r.code.branches("acme/widgets");
    assert.equal(r.sent.length, 2);
    assert.deepEqual(joins.calls.slice(1).sort(), [
      "people:x@example.com,2+bot@noreply.githost.example",
      "pulls:acme/widgets:main,dev",
    ]);
    await r.code.tags("acme/widgets");
    assert.equal(r.sent.length, 3);
    assert.deepEqual(joins.calls.slice(3), ["releases:acme/widgets:main,dev"]);
  });
});

void describe("refusals", () => {
  void test("not-found (missing and unreadable alike) is a 404 the pages already handle", async () => {
    const f = fixture("code-not-found");
    const r = reads(() => f.response);
    await assert.rejects(
      r.code.blob("acme/secret", { path: "x" }),
      (e) =>
        e instanceof ApiError &&
        e.status === 404 &&
        e.message === "repository not found",
    );
  });

  void test("grant-pending is lib's 503 with its Retry-After, for withGrant to wait out", async () => {
    const r = reads(() => ({
      refused: "grant-pending",
      message: "retry shortly",
      retryAfter: 2,
    }));
    await assert.rejects(r.code.tree("acme/widgets", {}), (e: unknown) => {
      assert.ok(e instanceof HttpError);
      assert.deepEqual(
        [e.status, e.type, e.retryAfter, e.message],
        [503, "grant-pending", 2, "retry shortly"],
      );
      return true;
    });
  });

  void test("grant-stale is its own error, for the caller to re-verify once", async () => {
    const r = reads(() => ({ refused: "grant-stale", message: "stale" }));
    await assert.rejects(r.code.tree("acme/widgets", {}), GrantStale);
  });

  void test("the engine's {error} and the Repo DO's {message} both become the error's message", async () => {
    const engine = reads(() => ({
      ok: false,
      status: 404,
      value: { error: "directory not found" },
    }));
    await assert.rejects(
      engine.code.tree("a/b", { path: "nope" }),
      (e) =>
        e instanceof ApiError &&
        e.status === 404 &&
        e.message === "directory not found",
    );
    const repo = reads(() => ({
      ok: false,
      status: 404,
      value: { message: "unknown ref x" },
    }));
    await assert.rejects(
      repo.code.tree("a/b", { ref: "x" }),
      (e) => e instanceof ApiError && e.message === "unknown ref x",
    );
  });

  void test("a timeout's 422 keeps its cap and counts in the error's body", async () => {
    const r = reads(() => ({
      ok: false,
      status: 422,
      value: {
        error: "Timeout: too long",
        cap: "time",
        commitsTraversed: 9,
        ms: 10_000,
      },
    }));
    await assert.rejects(
      r.code.compare("a/b", { base: "x", head: "y" }),
      (e) => e instanceof ApiError && e.status === 422 && e.body.cap === "time",
    );
  });

  void test("an empty repository has no commits; an unknown named ref is still a 404", async () => {
    const empty = {
      ok: false,
      status: 404,
      value: { message: "repository is empty" },
    } as const;
    assert.deepEqual(await reads(() => empty).code.commits("a/b"), []);
    await assert.rejects(
      reads(() => empty).code.commits("a/b", { ref: "main" }),
      ApiError,
    );
  });

  void test("a directory without a README is null; a missing directory is still an error", async () => {
    const none = reads(() => ({
      ok: false,
      status: 404,
      value: { error: "README not found" },
    }));
    assert.equal(await none.code.readme("a/b", {}), null);
    const gone = reads(() => ({
      ok: false,
      status: 404,
      value: { error: "directory not found" },
    }));
    await assert.rejects(gone.code.readme("a/b", { path: "x" }), ApiError);
  });
});

void describe("blobs and raw bytes", () => {
  const enc = new TextEncoder();

  void test("a small UTF-8 file is inline text; web asks for at most INLINE + 1 bytes", async () => {
    const r = reads(() =>
      streamed(bytesStream(enc.encode("hello\n")), {
        size: 6,
        oid: "o".repeat(40),
      }),
    );
    const b = await r.code.blob("a/b", { ref: "main", path: "/src/a.txt" });
    assert.deepEqual(r.sent[0]?.params, {
      ref: "main",
      path: "/src/a.txt",
      head: INLINE + 1,
    });
    assert.deepEqual(b, {
      path: "src/a.txt",
      oid: "o".repeat(40),
      size: 6,
      binary: false,
      content: "hello\n",
      encoding: "utf-8",
    });
  });

  void test("a file with a NUL is binary, as base64", async () => {
    const r = reads(() =>
      streamed(bytesStream(new Uint8Array([1, 0, 2])), { size: 3 }),
    );
    const b = await r.code.blob("a/b", { path: "x.bin" });
    assert.equal(b.binary, true);
    assert.equal(b.encoding, "base64");
    assert.equal(b.content, "AQAC");
  });

  void test("past INLINE the content is null and the size is the whole file's, not what was read", async () => {
    const big = new Uint8Array(INLINE + 1).fill(97);
    const r = reads(() => streamed(bytesStream(big), { size: 50_000_000 }));
    const b = await r.code.blob("a/b", { path: "big.txt" });
    assert.equal(b.content, null);
    assert.equal(b.size, 50_000_000);
  });

  void test("raw text never runs: text/plain whatever the extension, sandboxed, no sniffing", async () => {
    const r = reads(() =>
      streamed(bytesStream(enc.encode("<script>x</script>")), {
        oid: "f".repeat(40),
      }),
    );
    const res = await r.code.raw("a/b", { path: "evil.html" });
    assert.deepEqual(r.sent[0]?.params, { path: "evil.html" });
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.equal(res.headers.get("etag"), `"${"f".repeat(40)}"`);
    assert.equal(await res.text(), "<script>x</script>");
  });

  void test("raw images are what they are; other binaries are octet streams", async () => {
    const png = await reads(() =>
      streamed(bytesStream(new Uint8Array([137, 80]))),
    ).code.raw("a/b", { path: "logo.PNG" });
    assert.equal(png.headers.get("content-type"), "image/png");
    const bin = await reads(() =>
      streamed(bytesStream(new Uint8Array([0, 1]))),
    ).code.raw("a/b", { path: "a.dat" });
    assert.equal(bin.headers.get("content-type"), "application/octet-stream");
    assert.deepEqual([...new Uint8Array(await bin.arrayBuffer())], [0, 1]);
  });

  void test("repo's own stream reaches the response untouched, so the runtime pipes it", async () => {
    const image = bytesStream(new Uint8Array([137, 80]));
    const png = await reads(() => streamed(image)).code.raw("a/b", {
      path: "logo.png",
    });
    assert.equal(png.body, image);
    const tarball = bytesStream(new Uint8Array([31, 139]));
    const archive = await reads(() =>
      streamed(tarball, { ref: "refs/heads/main" }),
    ).code.archive("a/b", "main", "tar.gz");
    assert.equal(archive.body, tarball);
  });
});

void describe("raw bytes can't run on the page host", () => {
  const enc = new TextEncoder();
  const OID = "f".repeat(40);
  const CSP =
    "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
  const raw = async (path: string, bytes: Uint8Array, session = false) => {
    const res = await reads(
      () => streamed(bytesStream(bytes), { oid: OID }),
      fakeJoins(),
      session,
    ).code.raw("a/b", { path });
    return Object.fromEntries(res.headers);
  };
  const common = {
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": CSP,
    vary: "Cookie",
    etag: `"${OID}"`,
    "cache-control": "no-cache",
  };

  void test("an HTML file is text, in a sandbox that loads nothing", async () => {
    assert.deepEqual(
      await raw(
        "index.html",
        enc.encode("<html><script>alert(document.cookie)</script></html>"),
      ),
      { ...common, "content-type": "text/plain; charset=utf-8" },
    );
  });

  void test("an SVG with a script and an onload handler is an image only in that sandbox", async () => {
    assert.deepEqual(
      await raw(
        "logo.svg",
        enc.encode(
          '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>',
        ),
      ),
      { ...common, "content-type": "image/svg+xml" },
    );
  });

  void test("a .js file is text", async () => {
    assert.deepEqual(await raw("app.js", enc.encode("alert(1)")), {
      ...common,
      "content-type": "text/plain; charset=utf-8",
    });
  });

  void test("other binary bytes download as an attachment", async () => {
    assert.deepEqual(await raw("tool.exe", new Uint8Array([77, 90, 0, 0])), {
      ...common,
      "content-type": "application/octet-stream",
      "content-disposition": "attachment",
    });
  });

  void test("a signed-out read revalidates every time, so no cache outlives a change of visibility", async () => {
    assert.equal(
      (await raw("logo.png", enc.encode("x")))["cache-control"],
      "no-cache",
    );
  });

  void test("a signed-in read is private to the browser: no shared cache keeps it", async () => {
    assert.deepEqual(await raw("a.txt", enc.encode("x"), true), {
      ...common,
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private",
    });
  });

  void test("only a fixed list of extensions is an image, whatever the bytes say", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const [path, type] of [
      ["a.png", "image/png"],
      ["a.jpg", "image/jpeg"],
      ["a.jpeg", "image/jpeg"],
      ["a.gif", "image/gif"],
      ["a.webp", "image/webp"],
      ["a.avif", "image/avif"],
      ["a.ico", "image/x-icon"],
      ["a.svg", "image/svg+xml"],
      ["a.xhtml", "text/plain; charset=utf-8"],
      ["a.svgz", "text/plain; charset=utf-8"],
      ["a.png.html", "text/plain; charset=utf-8"],
      ["png", "text/plain; charset=utf-8"],
    ] as const)
      assert.equal(
        (await raw(path, enc.encode("x")))["content-type"],
        type,
        path,
      );
    // PNG bytes under a text name are still not an image.
    assert.equal(
      (await raw("a.txt", png))["content-type"],
      "text/plain; charset=utf-8",
    );
  });

  void test("a private file read signed out is a plain 404, as a missing one is", async () => {
    for (const refused of ["auth", "not-found"] as const)
      await assert.rejects(
        reads(() => ({ refused, message: "repository not found" })).code.raw(
          "acme/secret",
          { path: "a.txt" },
        ),
        (e) =>
          e instanceof ApiError &&
          e.status === 404 &&
          e.message === "repository not found",
      );
  });
});

void describe("joins", () => {
  void test("branches: default marked, an open pull per branch (the first per head), and noreply authors' accounts", async () => {
    const page: CodeBranches = {
      default: "main",
      total: 2,
      page: 1,
      perPage: 30,
      branches: [
        {
          name: "main",
          oid: "1",
          author: sig("x@example.com"),
          committedAt: 2,
          ahead: 0,
          behind: 0,
          countsCapped: false,
          aheadCapped: false,
          behindCapped: false,
          protected: true,
        },
        {
          name: "dev",
          oid: "2",
          author: sig("7+Bot-1@noreply.githost.example"),
          committedAt: 1,
          ahead: 1,
          behind: 0,
          countsCapped: false,
          aheadCapped: false,
          behindCapped: false,
          protected: false,
        },
      ],
    };
    const r = reads(
      () => json<"branches">(page),
      fakeJoins({
        people: {
          "7+Bot-1@noreply.githost.example": {
            login: "acme/Bot-1",
            id: 7,
            type: "Bot",
          },
        },
        pulls: [
          {
            head: "dev",
            number: 9,
            title: "newer",
            state: "open",
            draft: false,
          },
          {
            head: "dev",
            number: 3,
            title: "older",
            state: "open",
            draft: true,
          },
        ],
      }),
    );
    const b = await r.code.branches("a/b", { per_page: 30 });
    assert.deepEqual(r.sent[0]?.params, { page: 1, perPage: 30 });
    assert.deepEqual(
      b.branches.map((x) => [
        x.name,
        x.default,
        x.protected,
        x.account,
        x.pull?.number ?? null,
      ]),
      [
        ["main", true, true, null, null],
        ["dev", false, false, { login: "acme/Bot-1", id: 7, type: "Bot" }, 9],
      ],
    );
  });

  void test("one branch asks no pull requests", async () => {
    const joins = fakeJoins();
    const r = reads(
      () =>
        json<"branches">({
          default: "main",
          total: 1,
          page: 1,
          perPage: 30,
          branches: [
            {
              name: "main",
              oid: "1",
              author: sig("x@example.com"),
              committedAt: 1,
              ahead: 0,
              behind: 0,
              countsCapped: false,
              aheadCapped: false,
              behindCapped: false,
              protected: false,
            },
          ],
        }),
      joins,
    );
    await r.code.branches("a/b");
    // The people join asks the directory nothing when no email is this host's (directory/people.ts).
    assert.deepEqual(joins.calls, ["people:x@example.com"]);
  });

  void test("tags: short names and each one's release", async () => {
    const r = reads(
      () =>
        json<"tags">({
          default: null,
          total: 2,
          page: 1,
          perPage: 30,
          branches: [
            {
              name: "refs/tags/v2",
              oid: "2",
              author: sig("x@example.com"),
              committedAt: 2,
              ahead: null,
              behind: null,
              countsCapped: false,
              aheadCapped: false,
              behindCapped: false,
              protected: false,
            },
            {
              name: "refs/tags/v1",
              oid: "1",
              author: sig("x@example.com"),
              committedAt: 1,
              ahead: null,
              behind: null,
              countsCapped: false,
              aheadCapped: false,
              behindCapped: false,
              protected: false,
            },
          ],
        }),
      fakeJoins({
        releases: [{ tag: "v1", id: 4, name: "One", prerelease: false }],
      }),
    );
    const t = await r.code.tags("a/b");
    assert.deepEqual(
      t.tags.map((x) => [x.name, x.release]),
      [
        ["v2", null],
        ["v1", { id: 4, name: "One", prerelease: false }],
      ],
    );
  });

  void test("blame shows each commit's author account as the directory names it, or null", async () => {
    const r = reads(
      () =>
        json<"blame">({
          ref: "main",
          commit: "c",
          path: "a",
          lines: 1,
          ranges: [],
          commits: {
            a: commit("a", "1+ines@noreply.githost.example"),
            b: commit("b", "2+ines@noreply.githost.example"),
            c: commit("c", "ines@noreply.elsewhere.example"),
            d: commit("d", "acme@githost"),
            e: commit("e", "ines@example.com"),
          },
          stats: { commitsTraversed: 1, blobsDiffed: 0, ms: 1 },
          cached: false,
        }),
      fakeJoins({
        people: {
          "1+ines@noreply.githost.example": {
            login: "ines",
            id: 1,
            type: "User",
          },
        },
      }),
    );
    const b = await r.code.blame("a/b", { path: "a" });
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(b.commits).map(([k, v]) => [k, v.account]),
      ),
      {
        a: { login: "ines", id: 1, type: "User" },
        b: null,
        c: null,
        d: null,
        e: null,
      },
    );
  });
});

void describe("archive and README links", () => {
  void test("an archive downloads under the gateway's name, with an ETag per format", async () => {
    const r = reads(() =>
      streamed(bytesStream(new Uint8Array([80, 75])), {
        oid: "c".repeat(40),
        ref: "refs/heads/feature/x",
        size: 2,
        type: "application/zip",
      }),
    );
    const res = await r.code.archive("acme/widgets", "feature/x", "zip");
    assert.deepEqual(r.sent[0]?.params, { ref: "feature/x", format: "zip" });
    assert.equal(
      res.headers.get("content-disposition"),
      "attachment; filename=acme-widgets-feature-x.zip",
    );
    assert.equal(res.headers.get("etag"), `"${"c".repeat(40)}.zip"`);
    assert.equal(res.headers.get("content-length"), "2");
  });

  void test("HEAD asks the engine for no body; an acceptance repository's name has no owner", async () => {
    const r = reads(() =>
      streamed(null, { oid: "c".repeat(40), ref: "c".repeat(40), size: 9 }),
    );
    const res = await r.code.archive("w", "c".repeat(40), "tar.gz", "HEAD");
    assert.deepEqual(r.sent[0]?.params, {
      ref: "c".repeat(40),
      format: "tar.gz",
      head: true,
    });
    assert.equal(
      res.headers.get("content-disposition"),
      "attachment; filename=w-ccccccc.tar.gz",
    );
    assert.equal(res.body, null);
  });

  void test("a README's links go to the pages beside it, and raw bytes to the repository's raw path", () => {
    assert.deepEqual(readmeLinks("acme/widgets", "main"), {
      blob: "/acme/widgets/blob?ref=main&path={path}",
      tree: "/acme/widgets/tree?ref=main&path={path}",
      raw: "/acme/widgets/raw?ref=main&path={path}",
    });
  });
});

void describe("parameters", () => {
  void test("integers: absent or 0 is the default, capped at the max, else 400", () => {
    assert.equal(intParam(null, 30, 100), 30);
    assert.equal(intParam("0", 30, 100), 30);
    assert.equal(intParam("500", 30, 100), 100);
    assert.throws(() => intParam("-1", 30, 100));
    assert.throws(() => intParam("x", 30, 100));
  });

  void test("ranges: 1-based and inclusive", () => {
    assert.equal(parseRanges(null), null);
    assert.deepEqual(parseRanges("1-10, 20"), [
      [1, 10],
      [20, 20],
    ]);
    assert.throws(() => parseRanges("0-1"));
    assert.throws(() => parseRanges("5-2"));
    assert.throws(() => parseRanges("a"));
  });
});
