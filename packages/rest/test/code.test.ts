import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import type { CodeBytes } from "@githost/repo/packs";
import {
  BOUNDS,
  getArchive,
  getBlame,
  getContents,
  getGitBlob,
  getGitTree,
  getReadme,
} from "../src/code.ts";
import {
  BOUNDS as COMMITS,
  compareCommits,
  headIn,
  listCommits,
  MAX_WALK,
} from "../src/commits.ts";
import { BLOB, HEAD, HUGE, README, TREE } from "./code-fake.ts";
import { ORIGIN, mona, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

async function textOf(b: CodeBytes | null): Promise<string> {
  assert.ok(b !== null);
  const reader = b.getReader();
  let out = "";
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    if (value !== undefined) out += dec.decode(value, { stream: true });
  }
}

/** A listed commit's sha. */
const shaOf = (c: unknown): unknown =>
  typeof c === "object" && c !== null && "sha" in c ? c.sha : undefined;

const API = ORIGIN + "/api/v3/repos/mona/kiosk";

void describe("contents", () => {
  void it("lists a directory's first entries as GitHub's, and says where it stopped", async () => {
    const { deps, counts } = world(mona);
    const out = await getContents(deps, "mona", "kiosk", "/docs/", {
      ref: "main",
      raw: false,
    });
    assert.ok("body" in out);
    assert.ok(Array.isArray(out.body));
    assert.deepEqual(
      out.body.map((e: { type: string; path: string }) => [e.type, e.path]),
      [
        ["file", "docs/a.md"],
        ["dir", "docs/img"],
        ["symlink", "docs/link"],
      ],
    );
    assert.deepEqual(out.body[0], {
      type: "file",
      size: 8,
      name: "a.md",
      path: "docs/a.md",
      sha: BLOB,
      url: API + "/contents/docs/a.md?ref=main",
      git_url: API + "/git/blobs/" + BLOB,
      html_url: ORIGIN + "/mona/kiosk/blob?ref=main&path=docs%2Fa.md",
      download_url: ORIGIN + "/mona/kiosk/raw?ref=main&path=docs%2Fa.md",
      _links: {
        self: API + "/contents/docs/a.md?ref=main",
        git: API + "/git/blobs/" + BLOB,
        html: ORIGIN + "/mona/kiosk/blob?ref=main&path=docs%2Fa.md",
      },
    });
    assert.deepEqual(out.headers, {
      "x-githost-truncated": "3 of 1500 entries",
      Link: "<" + API + "/git/trees/" + TREE + '>; rel="tree"',
    });
    within(counts, BOUNDS.getContents, 1);
  });

  void it("gives a file with its content as base64, and raw its bytes; a directory asked raw still lists", async () => {
    const { deps, counts } = world(mona);
    const file = await getContents(deps, "mona", "kiosk", "README.md", {
      ref: undefined,
      raw: false,
    });
    assert.ok("body" in file);
    assert.deepEqual(
      [
        Reflect.get(Object(file.body), "content"),
        Reflect.get(Object(file.body), "encoding"),
        Reflect.get(Object(file.body), "url"),
      ],
      [
        btoa(README),
        "base64",
        API + "/contents/README.md?ref=refs%2Fheads%2Fmain",
      ],
    );
    const raw = await getContents(deps, "mona", "kiosk", "README.md", {
      ref: "main",
      raw: true,
    });
    assert.ok("raw" in raw);
    assert.equal(raw.oid, BLOB);
    assert.equal(await textOf(raw.raw), README);
    const dir = await getContents(deps, "mona", "kiosk", "docs", {
      ref: "main",
      raw: true,
    });
    assert.ok("body" in dir);
    // The README read whole (1), the raw read (1), then a directory's raw miss and its listing (2).
    assert.equal(counts.code, 4);
  });

  void it("answers 404 for an unknown ref or path, never the engine's words as a 422", async () => {
    const { deps } = world(mona);
    await assert.rejects(
      getContents(deps, "mona", "kiosk", "nope.md", {
        ref: "main",
        raw: false,
      }),
      status(404),
    );
    await assert.rejects(
      getContents(deps, "mona", "kiosk", "docs", { ref: "gone", raw: false }),
      status(404),
    );
  });
});

void describe("readme", () => {
  void it("gives the README as a contents file, rendered as GitHub's markup with its truncation said, or raw", async () => {
    const { deps, counts } = world(mona);
    const json = await getReadme(deps, "mona", "kiosk", "", {
      ref: undefined,
      as: "json",
    });
    assert.ok("body" in json);
    assert.equal(Reflect.get(Object(json.body), "path"), "README.md");
    within(counts, BOUNDS.getReadme, 2);
    const html = await getReadme(deps, "mona", "kiosk", "", {
      ref: "main",
      as: "html",
    });
    assert.deepEqual(html, {
      html: '<div id="readme" class="markdown-body"><h1>Kiosk</h1></div>',
      truncated: true,
    });
    const raw = await getReadme(deps, "mona", "kiosk", "", {
      ref: "main",
      as: "raw",
    });
    assert.ok("raw" in raw);
    assert.equal(await textOf(raw.raw), README);
    await assert.rejects(
      getReadme(deps, "mona", "kiosk", "docs", { ref: "main", as: "json" }),
      status(404),
    );
  });
});

void describe("git trees and blobs", () => {
  void it("gives a tree by its id or a ref, recursive unless 0 or false, the engine's truncation passed on", async () => {
    const { deps, counts } = world(mona);
    const t = await getGitTree(deps, "mona", "kiosk", TREE, "1");
    assert.deepEqual(t, {
      sha: TREE,
      url: API + "/git/trees/" + TREE,
      tree: [],
      truncated: true,
    });
    within(counts, BOUNDS.getGitTree, 1);
    for (const flat of [null, "0", "false"])
      assert.equal(
        (await getGitTree(deps, "mona", "kiosk", "main", flat)).truncated,
        false,
      );
    await assert.rejects(
      getGitTree(deps, "mona", "kiosk", "e".repeat(40), null),
      status(404),
    );
  });

  void it("streams a blob by its id, base64 or raw; 404 for anything but 40 hex, 403 too_large past 100 MB", async () => {
    const { deps, counts } = world(mona);
    const b = await getGitBlob(deps, "mona", "kiosk", BLOB, false);
    assert.deepEqual(
      [b.oid, b.size, b.base64, b.url],
      [BLOB, README.length, true, API + "/git/blobs/" + BLOB],
    );
    assert.equal(await textOf(b.bytes), btoa(README));
    within(counts, BOUNDS.getGitBlob, 1);
    const raw = await getGitBlob(deps, "mona", "kiosk", BLOB, true);
    assert.equal(await textOf(raw.bytes), README);
    const before = counts.code;
    await assert.rejects(
      getGitBlob(deps, "mona", "kiosk", "main", false),
      status(404),
    );
    assert.equal(
      counts.code,
      before,
      "a malformed id is refused before any read",
    );
    await assert.rejects(
      getGitBlob(deps, "mona", "kiosk", HUGE, false),
      (e: unknown) =>
        e instanceof HttpError && e.status === 403 && e.type === "too_large",
    );
  });
});

void describe("the commits list", () => {
  void it("gives a page newest first as GitHub's, and the cursor after it", async () => {
    const { deps, counts } = world(mona);
    const page = await listCommits(deps, "mona", "kiosk", {
      sha: "main",
      path: undefined,
      perPage: 3,
      page: 1,
      cursor: undefined,
    });
    const shas = page.items.map(shaOf);
    assert.equal(shas.length, 3);
    assert.equal(shas[0], HEAD);
    assert.equal(page.next, shas[2]);
    // Its tree, as a single commit's: the list keeps it.
    assert.deepEqual(
      Reflect.get(Reflect.get(Object(page.items[0]), "commit"), "tree"),
      {
        sha: TREE,
        url: API + "/git/trees/" + TREE,
      },
    );
    within(counts, COMMITS.listCommits, 3);
    const after = await listCommits(deps, "mona", "kiosk", {
      sha: "main",
      path: undefined,
      perPage: 3,
      page: 1,
      cursor: page.next ?? undefined,
    });
    const page2 = await listCommits(deps, "mona", "kiosk", {
      sha: "main",
      path: undefined,
      perPage: 3,
      page: 2,
      cursor: undefined,
    });
    assert.deepEqual(after.items, page2.items);
    const last = await listCommits(deps, "mona", "kiosk", {
      sha: "main",
      path: undefined,
      perPage: 3,
      page: 3,
      cursor: undefined,
    });
    assert.equal(last.items.length, 1);
    assert.equal(last.next, null);
  });

  void it("follows a path's history with the engine's cursor, and refuses a page past MAX_WALK commits before any read", async () => {
    const { deps, counts } = world(mona);
    const h = await listCommits(deps, "mona", "kiosk", {
      sha: undefined,
      path: "src",
      perPage: 30,
      page: 1,
      cursor: undefined,
    });
    assert.equal(h.items.length, 2);
    assert.equal(h.next, "page-2");
    const before = counts.code;
    await assert.rejects(
      listCommits(deps, "mona", "kiosk", {
        sha: "main",
        path: undefined,
        perPage: 100,
        page: Math.ceil(MAX_WALK / 100) + 1,
        cursor: undefined,
      }),
      status(422),
    );
    await assert.rejects(
      listCommits(deps, "mona", "kiosk", {
        sha: "main",
        path: undefined,
        perPage: 30,
        page: 1,
        cursor: "not-a-commit",
      }),
      status(422),
    );
    assert.equal(counts.code, before);
    await assert.rejects(
      listCommits(deps, "mona", "kiosk", {
        sha: "gone",
        path: undefined,
        perPage: 30,
        page: 1,
        cursor: undefined,
      }),
      status(404),
    );
  });
});

void describe("compare, blame and archives", () => {
  void it("reads a side as GitHub names it: a ref here, owner:branch, owner:repo:branch", () => {
    const at = { owner: "mona", name: "kiosk" };
    assert.deepEqual(headIn("docs/a-b", at), { ref: "docs/a-b", repo: null });
    assert.deepEqual(headIn("Mona:main", at), { ref: "main", repo: null });
    assert.deepEqual(headIn("ada:docs/x", at), {
      ref: "docs/x",
      repo: { owner: "ada", name: "kiosk" },
    });
    assert.deepEqual(headIn("mona:kiosk-2:main", at), {
      ref: "main",
      repo: { owner: "mona", name: "kiosk-2" },
    });
  });

  void it("compares base...head as GitHub's, the repository's own owner: prefix dropped, per_page capped, the next page said", async () => {
    const { deps, counts } = world(mona);
    const out = await compareCommits(
      deps,
      "mona",
      "kiosk",
      "main...mona:main",
      {
        page: 1,
        perPage: 1000,
      },
    );
    assert.equal(out.body["status"], "ahead");
    assert.equal(out.body["total_commits"], 600);
    assert.equal(out.body["counts_capped"], false);
    assert.deepEqual(out.body["merge_base_commit"], {
      sha: HEAD,
      url: API + "/commits/" + HEAD,
    });
    assert.equal(out.next, true);
    within(counts, COMMITS.compareCommits, 3);
    // A fork's branch, as GitHub names it: read there, and its commits' links open there.
    for (const [spec, at] of [
      ["main...ada:main", { owner: "ada", name: "kiosk" }],
      ["main...ada:kiosk-2:main", { owner: "ada", name: "kiosk-2" }],
    ] as const) {
      const fork = await compareCommits(deps, "mona", "kiosk", spec, {
        page: 1,
        perPage: 30,
      });
      const [first] = fork.body["commits"] as { url: string }[];
      assert.ok(
        first?.url.includes(`/repos/${at.owner}/${at.name}/commits/`) === true,
        first?.url,
      );
    }
    await assert.rejects(
      compareCommits(deps, "mona", "kiosk", "ada:main...main", {
        page: 1,
        perPage: 30,
      }),
      status(422),
    );
    for (const bad of ["main", "main.."])
      await assert.rejects(
        compareCommits(deps, "mona", "kiosk", bad, { page: 1, perPage: 30 }),
        status(404),
      );
    await assert.rejects(
      compareCommits(deps, "mona", "kiosk", "main..lonely", {
        page: 1,
        perPage: 30,
      }),
      status(404),
    );
  });

  void it("blames a path's ranges, refusing no path or a malformed range before any read", async () => {
    const { deps, counts } = world(mona);
    const b = await getBlame(deps, "mona", "kiosk", "/a.md", {
      ref: "main",
      ranges: "1-2, 5",
    });
    assert.deepEqual("asked" in b ? b.asked : undefined, [
      [1, 2],
      [5, 5],
    ]);
    within(counts, BOUNDS.getBlame, 1);
    for (const ranges of ["0-2", "3-1", "x", "1-"])
      await assert.rejects(
        getBlame(deps, "mona", "kiosk", "a.md", { ref: "main", ranges }),
        status(422),
      );
    await assert.rejects(
      getBlame(deps, "mona", "kiosk", "/", { ref: "main", ranges: null }),
      status(422),
    );
    assert.equal(counts.code, 1);
  });

  void it("streams an archive named for its ref, its size alone for head, 413 past the engine's cap", async () => {
    const { deps } = world(mona);
    const a = await getArchive(deps, "mona", "kiosk", "main", "tar.gz", false);
    assert.deepEqual([a.name, a.size, a.oid], ["mona-kiosk-main", 3, HEAD]);
    assert.equal(await textOf(a.bytes), "tgz");
    const h = await getArchive(deps, "mona", "kiosk", "", "tar.gz", true);
    assert.equal(h.bytes, null);
    await assert.rejects(
      getArchive(deps, "mona", "kiosk", "main", "zip", false),
      status(413),
    );
  });
});
