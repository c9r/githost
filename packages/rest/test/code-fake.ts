// RepoService's /code/:action as rest's tests see it: one repository's commit at `main` (and by its
// sha), authored by mona at her noreply address, pushed by her agent with a chain known by id only;
// anything else not found, as the Repo object answers an unknown ref.
import type { CodeActions } from "@githost/engine/contract";
import { ACCOUNTS } from "@githost/auth/fixtures/fixture";

export const HEAD = "c".repeat(40);
export const PARENT = "b".repeat(40);
export const TREE = "d".repeat(40);

const SIGNATURE = {
  name: "Mona",
  email: String(ACCOUNTS.person) + "+mona@noreply.githost.test",
  at: Date.UTC(2026, 11, 14, 12),
};

const PROVENANCE: CodeActions["commit"]["answer"]["provenance"] = {
  pushed_by: { login: "mona/scout", id: null, type: "Bot", kind: "agent" },
  on_behalf_of: { login: "mona", id: ACCOUNTS.person },
  chain: null,
  chain_ids: [ACCOUNTS.person],
  sessions: [{ url: "https://claude.ai/code/session_01", via: "push" }],
};

/** 302 files: past the engine's 300, which it lists, `filesTruncated` and `totalFiles` saying so. */
export const COMMIT: CodeActions["commit"]["answer"] = {
  oid: HEAD,
  tree: TREE,
  parents: [PARENT],
  author: SIGNATURE,
  committer: SIGNATURE,
  message: "Wrap the header\n",
  pushedBy: {
    agent: "mona/scout",
    at: Date.UTC(2026, 11, 14, 13),
    seq: 4,
    ref: "refs/heads/main",
  },
  provenance: PROVENANCE,
  stats: { additions: 300, deletions: 1, total: 301 },
  files: Array.from({ length: 300 }, (_, i) => ({
    path: "src/f" + String(i).padStart(3, "0") + ".ts",
    oldPath: null,
    status: "modified" as const,
    additions: 1,
    deletions: 0,
    changes: 1,
    binary: false,
    // The first file's patch is past the engine's size: it made none.
    patch: i === 0 ? null : "@@ -1 +1,2 @@\n x\n+y",
    sha: "e".repeat(40),
  })),
  filesTruncated: true,
  totalFiles: 302,
};

type SearchItem = CodeActions["search"]["answer"]["items"][number];

/** A match of `wrap` on line 3 of `path`, at `score`. */
function hit(repo: string, path: string, score: number): SearchItem {
  return {
    repo,
    path,
    sha: "a".repeat(40),
    language: "TypeScript",
    score,
    matches: [
      { line: 3, text: "export function wrap() {", ranges: [[16, 20]] },
    ],
  };
}

/** Each searchable repository's index at `main` (HEAD), best first; kiosk's is behind its tip. */
export const SEARCHED: Readonly<
  Record<string, CodeActions["search"]["answer"]>
> = {
  "mona/kiosk": {
    total_count: 3,
    incomplete_results: false,
    items: [
      hit("mona/kiosk", "src/wrap.ts", 9),
      // Four lines match; the answer lists one.
      { ...hit("mona/kiosk", "src/header.ts", 5), match_lines: 4 },
      // Too large to index: found by its path.
      {
        ...hit("mona/kiosk", "docs/wrap.md", 1),
        matches: [],
        content_indexed: false,
      },
    ],
    indexed: HEAD,
    behind: false,
    path_only: 2,
  },
  "mona/notes": {
    total_count: 2,
    incomplete_results: true,
    items: [hit("mona/notes", "wrap.md", 7), hit("mona/notes", "a b.md", 3)],
    indexed: PARENT,
    behind: true,
  },
  // Pushed, and not indexed yet.
  "mona/fresh": {
    total_count: 0,
    incomplete_results: true,
    items: [],
    indexed: null,
    behind: true,
  },
};

type CommitItem = CodeActions["searchCommits"]["answer"]["items"][number];

/** Commit `n` (its id made of n) on December n, 2026, by Mona, at `score`. */
function found(n: number, score: number, message: string): CommitItem {
  const sig = { ...SIGNATURE, at: Date.UTC(2026, 11, n, 12) };
  return {
    oid: String(n).repeat(40).slice(0, 40),
    tree: TREE,
    parents: [PARENT],
    author: sig,
    committer: sig,
    message,
    score,
  };
}

/** Each repository's commit index: kiosk's whole, notes' still being walked. */
export const COMMITS_FOUND: Readonly<
  Record<string, CodeActions["searchCommits"]["answer"]>
> = {
  "mona/kiosk": {
    total_count: 2,
    incomplete_results: false,
    items: [found(3, 4, "Wrap the header\n"), found(1, 2, "Wrap it again\n")],
    indexed: HEAD,
  },
  "mona/notes": {
    total_count: 1,
    incomplete_results: true,
    items: [found(2, 3, "Wrap notes\n")],
    indexed: null,
  },
};

/** The repository a code read names, as `owner/name` ("" for none). */
function fullOf(body: unknown): string {
  const repo =
    typeof body === "object" && body !== null && "repo" in body
      ? body.repo
      : undefined;
  return typeof repo === "object" &&
    repo !== null &&
    "owner" in repo &&
    "name" in repo &&
    typeof repo.owner === "string" &&
    typeof repo.name === "string"
    ? repo.owner + "/" + repo.name
    : "";
}

/** The named repository's commit index, whole (its pages are repo's to cut); else refused unseen. */
function commitsAnswer(body: unknown): unknown {
  const index = COMMITS_FOUND[fullOf(body)];
  return index === undefined
    ? { refused: "not-found" }
    : { ok: true, value: index };
}

/** The page `params` asks of the named repository's index; any other repository refused unseen. */
function searchAnswer(body: unknown, params: unknown): unknown {
  const repo =
    typeof body === "object" && body !== null && "repo" in body
      ? body.repo
      : undefined;
  const full =
    typeof repo === "object" &&
    repo !== null &&
    "owner" in repo &&
    "name" in repo &&
    typeof repo.owner === "string" &&
    typeof repo.name === "string"
      ? repo.owner + "/" + repo.name
      : "";
  const index = SEARCHED[full];
  if (index === undefined) return { refused: "not-found" };
  const given: Readonly<Record<string, unknown>> =
    typeof params === "object" && params !== null
      ? Object.fromEntries(Object.entries(params))
      : {};
  const number = (key: string, def: number): number => {
    const v = given[key];
    return typeof v === "number" ? v : def;
  };
  const page = number("page", 1);
  const per = number("per_page", 30);
  return {
    ok: true,
    value: { ...index, items: index.items.slice((page - 1) * per, page * per) },
  };
}

/** A blob's id the fake has, one past 100 MB, and a README's bytes. */
export const BLOB = "a".repeat(40);
export const HUGE = "f".repeat(40);
export const README = "# Kiosk\n";

/** A commit of the log after HEAD: the i-th, its id made of i. */
const nth = (i: number): string => i.toString(16).padStart(40, "0");

/** Bytes as RepoService streams them: `x-githost-oid` says they're bytes, not a refusal. */
function bytes(text: string, oid: string, size: number): Response {
  return new Response(text, {
    headers: {
      "Content-Type": "application/octet-stream",
      "x-githost-oid": oid,
      "x-githost-size": String(size),
    },
  });
}

/** Reads named by an object's id rather than a ref: git trees and blobs. */
function byId(
  action: string,
  params: Readonly<Record<string, unknown>>,
): unknown {
  if (action === "gitTree")
    return params["sha"] === TREE || params["sha"] === "main"
      ? {
          ok: true,
          value: {
            sha: TREE,
            url: String(params["api"]) + "/git/trees/" + TREE,
            tree: [],
            truncated: params["recursive"] === true,
          },
        }
      : { ok: false, status: 404, value: { error: "tree not found" } };
  if (params["oid"] === HUGE)
    return { ok: false, status: 413, value: { error: "blob too large" } };
  if (params["oid"] === BLOB)
    return params["encoding"] === "base64"
      ? bytes(btoa(README), BLOB, README.length)
      : bytes(README, BLOB, README.length);
  return { ok: false, status: 404, value: { error: "object not found" } };
}

/** What a path holds at main: a big directory, the README, or nothing. */
function contentsAt(path: unknown): unknown {
  if (path === "docs")
    return {
      ok: true,
      value: {
        type: "dir",
        name: "docs",
        path: "docs",
        oid: TREE,
        entries: [
          {
            name: "a.md",
            path: "docs/a.md",
            type: "blob",
            mode: "100644",
            oid: BLOB,
            size: 8,
          },
          {
            name: "img",
            path: "docs/img",
            type: "tree",
            mode: "040000",
            oid: TREE,
            size: null,
          },
          {
            name: "link",
            path: "docs/link",
            type: "blob",
            mode: "120000",
            oid: BLOB,
            size: 4,
          },
        ],
        truncated: true,
        total: 1500,
        ref: "refs/heads/main",
        commit: HEAD,
      },
    };
  if (path === "README.md")
    return {
      ok: true,
      value: {
        type: "file",
        name: "README.md",
        path: "README.md",
        oid: BLOB,
        mode: "100644",
        size: README.length,
        content: btoa(README),
        ref: "refs/heads/main",
        commit: HEAD,
      },
    };
  return { ok: false, status: 404, value: { error: "path not found" } };
}

/** RepoService's answer to a code read: the commit, its log, or not found. */
export function codeHandler(
  _object: string,
  method: string,
  url: URL,
  body: unknown,
): unknown {
  const action = url.pathname.replace(/^\/code\//, "");
  const params =
    typeof body === "object" && body !== null && "params" in body
      ? body.params
      : undefined;
  if (action === "search") return searchAnswer(body, params);
  if (action === "searchCommits") return commitsAnswer(body);
  if (
    action === "markdown" &&
    typeof params === "object" &&
    params !== null &&
    "docs" in params &&
    Array.isArray(params.docs)
  )
    return {
      ok: true,
      value: { html: params.docs.map((d) => `<p>${String(d)}</p>`) },
    };
  const named: Readonly<Record<string, unknown>> =
    typeof params === "object" && params !== null ? { ...params } : {};
  if (action === "gitTree" || (action === "blob" && "oid" in named))
    return byId(action, named);
  const ref =
    typeof params === "object" && params !== null
      ? "oid" in params
        ? params.oid
        : "ref" in params
          ? params.ref
          : "head" in params && typeof params.head === "string"
            ? params.head
            : undefined
      : undefined;
  // No ref is the default branch, main, as the Repo object reads it.
  if (
    method !== "POST" ||
    (ref !== undefined && ref !== "main" && ref !== HEAD)
  )
    return { ok: false, status: 404, value: { error: "unknown ref" } };
  if (action === "commit") return { ok: true, value: COMMIT };
  if (action === "diff") {
    // The whole change, a page at a time (none with perPage 0), and its sums.
    const per = Number(named["perPage"] ?? 100);
    const from = (Number(named["page"] ?? 1) - 1) * per;
    const all = Array.from({ length: 302 }, (_, i) => ({
      ...COMMIT.files[1],
      path: "src/f" + String(i).padStart(3, "0") + ".ts",
    }));
    return {
      ok: true,
      value: {
        mergeBase: null,
        files: all.slice(from, from + per),
        totalFiles: all.length,
        additions: 302,
        deletions: 1,
        truncated: false,
      },
    };
  }
  const {
    stats: _s,
    files: _f,
    filesTruncated: _t,
    totalFiles: _n,
    ...one
  } = COMMIT;
  if (action === "log") {
    // Seven commits: HEAD, then the i-th; `after` resumes past the one it names.
    const all = [
      one,
      ...[1, 2, 3, 4, 5, 6].map((i) => ({ ...one, oid: nth(i) })),
    ];
    const after = named["after"];
    const from =
      after === undefined ? 0 : all.findIndex((c) => c.oid === after) + 1;
    const limit = typeof named["limit"] === "number" ? named["limit"] : 50;
    return { ok: true, value: all.slice(from, from + limit) };
  }
  if (action === "history")
    return {
      ok: true,
      value: {
        commits: [one, { ...one, oid: nth(1) }],
        next: "page-2",
        scanned: 2,
      },
    };
  if (action === "contents") return contentsAt(named["path"]);
  if (action === "compare")
    return {
      ok: true,
      value: {
        base: HEAD,
        head: nth(2),
        baseRef: "refs/heads/main",
        headRef: "refs/heads/main",
        mergeBase: named["head"] === "lonely" ? null : HEAD,
        status: "ahead",
        aheadBy: 600,
        behindBy: 0,
        countsCapped: false,
        totalCommits: 600,
        page: named["page"],
        perPage: named["perPage"],
        commits: [
          { ...one, oid: nth(1) },
          { ...one, oid: nth(2) },
        ],
        files: [],
        filesTruncated: false,
        totalFiles: 0,
      },
    };
  if (action === "blame")
    return {
      ok: true,
      value: {
        ref: "refs/heads/main",
        commit: HEAD,
        path: named["path"],
        lines: 2,
        ranges: [
          { start: 1, lines: 2, commit: HEAD, origStart: 1, origPath: "a.md" },
        ],
        commits: {},
        stats: { commitsTraversed: 1, blobsDiffed: 0, ms: 1 },
        cached: false,
        asked: named["ranges"],
      },
    };
  if (action === "archive")
    return named["format"] === "zip"
      ? { ok: false, status: 413, value: { error: "archive too large" } }
      : new Response(named["head"] === true ? null : "tgz", {
          headers: {
            "Content-Type": "application/gzip",
            "x-githost-oid": HEAD,
            "x-githost-size": "3",
            "x-githost-ref": "refs/heads/main",
          },
        });
  if (action === "readme")
    return named["path"] === ""
      ? {
          ok: true,
          value: {
            ref: "refs/heads/main",
            commit: HEAD,
            path: "README.md",
            name: "README.md",
            oid: BLOB,
            size: README.length,
            markup: "markdown",
            html: "<h1>Kiosk</h1>",
            truncated: true,
            links: named["links"],
          },
        }
      : { ok: false, status: 404, value: { error: "README not found" } };
  if (action === "blob")
    return named["path"] === "README.md"
      ? bytes(README, BLOB, README.length)
      : { ok: false, status: 404, value: { error: "file not found" } };
  return { ok: false, status: 404, value: { error: "no such action" } };
}
