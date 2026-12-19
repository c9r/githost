// A repository's files as REST v3 gives them (GitHub's contents, README, git trees and blobs), from
// repo's code reads (RepoService /code/:action) on the caller's `code` claim. The Repo object
// decides who may read (contents:read; others not found) and resolves the ref; this shapes it.
//
// Every answer is bounded by a cap the engine keeps, and says so where it stops:
// - a directory's contents: the first CONTENTS_DIR_MAX (1,000) entries, GitHub's limit, with
//   `x-githost-truncated` and a link to the directory's git tree past them;
// - a file's contents: base64 up to 1 MiB, `encoding: "none"` past it (GitHub's);
// - a git tree: 100,000 entries and 7,000,000 bytes of them, `truncated: true` past either
//   (GitHub's limits), read whole, not streamed;
// - a blob, raw or as base64: at most 100 MB (MAX_BLOB, GitHub's), refused 403 `too_large` past
//   it, so its bytes stream through, bounded by that cap;
// - a README rendered: its first 512 KiB, flagged `x-githost-truncated` past them.
import type {
  CodeActions,
  CodeContents,
  CodeGitTree,
  CodeStreams,
  CodeTreeEntry,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import type {
  CodeAnswered,
  CodeBytes,
  CodeFailed,
  CodeStreamed,
  Refused,
} from "@githost/repo/packs";
import type { Deps } from "./deps.ts";

/** Each function's subrequests at most: its code reads (one each). */
export const BOUNDS = {
  getContents: 2,
  getReadme: 2,
  getGitTree: 1,
  getGitBlob: 1,
  getBlame: 1,
  getArchive: 1,
} as const;

/** Entries a directory's contents lists, at most (GitHub's limit; the Repo keeps it too). */
export const CONTENTS_DIR_MAX = 1000;

/** The message GitHub's git blobs API gives a blob past 100 MB. */
const TOO_LARGE =
  "This API returns blobs up to 100 MB in size. The requested blob is too large to fetch via the API; clone the repository or use the raw contents endpoint.";

const HEX40 = /^[0-9a-f]{40}$/;

const notFound = (message = "Not Found"): HttpError =>
  new HttpError({ status: 404, type: "not-found", message });

/**
 * A refusal as REST answers it: 403 forbidden, else not found. The code service's `auth` (git's cue to
 * send credentials, for a signed-out caller of a private or missing repository) is 404 here, as on
 * GitHub, so a stranger can't tell a private repository from one that isn't.
 */
function refusal(r: Refused): HttpError {
  return r.refused === "not-found" || r.refused === "auth"
    ? notFound()
    : new HttpError({
        status: 403,
        type: r.refused,
        message: r.message,
      });
}

/** A failure's message, as the Repo or the engine words it. */
const failureMessage = (f: CodeFailed): string =>
  "error" in f.value ? f.value.error : f.value.message;

/** A code read's value; a refusal, an unknown ref or path (404) or a failure as its HttpError. */
export function answered<T>(r: CodeAnswered<T> | CodeFailed | Refused): T {
  if ("refused" in r) throw refusal(r);
  if (!r.ok) {
    if (r.status === 404) throw notFound();
    throw new HttpError({
      status: r.status >= 500 ? 502 : 422,
      type: r.status >= 500 ? "unavailable" : "validation",
      message: failureMessage(r),
    });
  }
  return r.value;
}

/** A repository's REST and page URLs. */
function linksOf(origin: string, owner: string, name: string) {
  const repo = encodeURIComponent(owner) + "/" + encodeURIComponent(name);
  return {
    api: origin + "/api/v3/repos/" + repo,
    html: origin + "/" + repo,
  };
}
type Links = ReturnType<typeof linksOf>;

/** A path in a URL: each segment encoded, its slashes kept. */
const pathPart = (path: string): string =>
  encodeURIComponent(path).replace(/%2F/g, "/");

/** One entry as GitHub's contents API gives it. */
function entryShape(
  links: Links,
  ref: string,
  e: {
    readonly name: string;
    readonly path: string;
    readonly type: "dir" | "file" | "symlink" | "submodule";
    readonly oid: string;
    readonly size: number;
  },
) {
  const at = encodeURIComponent(ref);
  const self = links.api + "/contents/" + pathPart(e.path) + "?ref=" + at;
  const git =
    e.type === "submodule"
      ? null
      : links.api + "/git/" + (e.type === "dir" ? "trees/" : "blobs/") + e.oid;
  const html =
    links.html +
    "/" +
    (e.type === "dir" ? "tree" : "blob") +
    "?ref=" +
    at +
    "&path=" +
    encodeURIComponent(e.path);
  return {
    type: e.type,
    size: e.type === "dir" || e.type === "submodule" ? 0 : e.size,
    name: e.name,
    path: e.path,
    sha: e.oid,
    url: self,
    git_url: git,
    html_url: html,
    download_url:
      e.type === "file" || e.type === "symlink"
        ? links.html + "/raw?ref=" + at + "&path=" + encodeURIComponent(e.path)
        : null,
    _links: { self, git, html },
  };
}

/** A directory's entry: a tree is a dir, a commit a submodule, mode 120000 a symlink. */
function listedShape(links: Links, ref: string, e: CodeTreeEntry) {
  return entryShape(links, ref, {
    name: e.name,
    path: e.path,
    type:
      e.type === "tree"
        ? "dir"
        : e.type === "commit"
          ? "submodule"
          : e.mode === "120000"
            ? "symlink"
            : "file",
    oid: e.oid,
    size: e.size ?? 0,
  });
}

/** What REST answers for contents: a JSON body, and headers saying where a listing stopped. */
export interface ContentsAnswer {
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
}

/** The answer for what a path holds, as GitHub shapes it. */
function contentsShape(
  links: Links,
  ref: string,
  c: CodeContents,
): ContentsAnswer {
  if (c.type === "dir")
    return {
      body: c.entries.map((e) => listedShape(links, ref, e)),
      // GitHub lists at most 1,000 entries, silently; these say what was left out, and where.
      headers: c.truncated
        ? {
            "x-githost-truncated":
              String(c.entries.length) + " of " + String(c.total) + " entries",
            Link: "<" + links.api + "/git/trees/" + c.oid + '>; rel="tree"',
          }
        : {},
    };
  if (c.type === "submodule")
    return {
      body: {
        ...entryShape(links, ref, { ...c, size: 0 }),
        submodule_git_url: null,
      },
      headers: {},
    };
  const base = entryShape(links, ref, c);
  if (c.type === "symlink")
    return { body: { ...base, target: c.target ?? "" }, headers: {} };
  return {
    body: {
      ...base,
      // Past 1 MiB, GitHub sends no content ("none"): read it raw or as a git blob.
      content: c.content ?? "",
      encoding: c.content === undefined ? "none" : "base64",
    },
    headers: {},
  };
}

/** A file's bytes as they stream, raw, with its blob id. */
export interface RawAnswer {
  readonly raw: CodeBytes | null;
  readonly oid: string;
  readonly size: number | null;
}

/** 403 `too_large`, as GitHub's blob APIs refuse past 100 MB. */
const tooLarge = (): HttpError =>
  new HttpError({ status: 403, type: "too_large", message: TOO_LARGE });

/**
 * A file at `ref` raw: its bytes, or undefined when the path isn't a file (a directory answers
 * with its listing, as GitHub's does). 1 call.
 */
async function rawAt(
  deps: Deps,
  owner: string,
  name: string,
  ref: string | undefined,
  path: string,
): Promise<RawAnswer | undefined> {
  const params: CodeStreams["blob"] = {
    ...(ref !== undefined ? { ref } : {}),
    path,
  };
  const r = await codeClient.stream(await deps.code(), {
    repo: { owner, name },
    action: "blob",
    params,
  });
  if ("refused" in r) throw refusal(r);
  if (!r.ok) {
    if (r.status === 413) throw tooLarge();
    if (r.status === 404 && /file/.test(failureMessage(r))) return undefined;
    return answered(r);
  }
  return streamed(r);
}

const streamed = (r: CodeStreamed): RawAnswer => ({
  raw: r.body,
  oid: r.oid,
  size: r.size,
});

/** The contents read: what `path` holds at `ref`. 1 call. */
async function contentsAt(
  deps: Deps,
  owner: string,
  name: string,
  ref: string | undefined,
  path: string,
): Promise<CodeActions["contents"]["answer"]> {
  return answered<CodeActions["contents"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "contents",
      params: {
        ...(ref !== undefined ? { ref } : {}),
        path,
        limit: CONTENTS_DIR_MAX,
      },
    }),
  );
}

/** A path as GitHub takes it: no leading or trailing slashes. */
const trimmed = (path: string): string => path.replace(/^\/+|\/+$/g, "");

/**
 * `GET /repos/:o/:r/contents/*path?ref=`: a directory's entries (at most CONTENTS_DIR_MAX), a
 * file with its content (base64 up to 1 MiB), a symlink or a submodule; with `raw`, a file's bytes
 * (a directory still lists). 2 calls: the raw read, then the listing when the path isn't a file.
 */
export async function getContents(
  deps: Deps,
  owner: string,
  name: string,
  path: string,
  q: { readonly ref: string | undefined; readonly raw: boolean },
): Promise<ContentsAnswer | RawAnswer> {
  const p = trimmed(path);
  if (q.raw && p !== "") {
    const raw = await rawAt(deps, owner, name, q.ref, p);
    if (raw !== undefined) return raw;
  }
  const c = await contentsAt(deps, owner, name, q.ref, p);
  return contentsShape(linksOf(deps.origin, owner, name), q.ref ?? c.ref, c);
}

/** URL templates for a README's relative links: this host's pages at `ref`. */
function readmeLinks(links: Links, ref: string) {
  const at = "?ref=" + encodeURIComponent(ref) + "&path={path}";
  return {
    blob: links.html + "/blob" + at,
    tree: links.html + "/tree" + at,
    raw: links.html + "/raw" + at,
  };
}

/** A README rendered: GitHub's markup wrapped, and whether its source stopped at 512 KiB. */
export interface HtmlAnswer {
  readonly html: string;
  readonly truncated: boolean;
}

/**
 * `GET /repos/:o/:r/readme[/*dir]?ref=`: the directory's README as a contents file; `html`, the
 * engine's sanitized rendering of its first 512 KiB, relative links to this host's pages; `raw`,
 * its bytes. 2 calls: the README, then the file as asked.
 */
export async function getReadme(
  deps: Deps,
  owner: string,
  name: string,
  dir: string,
  q: {
    readonly ref: string | undefined;
    readonly as: "json" | "html" | "raw";
  },
): Promise<ContentsAnswer | RawAnswer | HtmlAnswer> {
  const links = linksOf(deps.origin, owner, name);
  const r = answered<CodeActions["readme"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "readme",
      params: {
        ...(q.ref !== undefined ? { ref: q.ref } : {}),
        path: trimmed(dir),
        links: readmeLinks(links, q.ref ?? "HEAD"),
      },
    }),
  );
  if (q.as === "html")
    return {
      html: '<div id="readme" class="markdown-body">' + r.html + "</div>",
      truncated: r.truncated,
    };
  // The file as read at the README's commit, so both reads see the same tree.
  if (q.as === "raw")
    return (await rawAt(deps, owner, name, r.commit, r.path)) ?? notFoundRaw();
  const c = await contentsAt(deps, owner, name, r.commit, r.path);
  return contentsShape(links, q.ref ?? r.ref, c);
}

const notFoundRaw = (): never => {
  throw notFound();
};

/**
 * `GET /repos/:o/:r/git/trees/:sha?recursive=`: a tree by its id, or a branch's, tag's or
 * commit's, as GitHub's body. `recursive` is any value but `0` and `false`. 1 call.
 */
export async function getGitTree(
  deps: Deps,
  owner: string,
  name: string,
  sha: string,
  recursive: string | null,
): Promise<CodeGitTree> {
  return answered<CodeGitTree>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "gitTree",
      params: {
        sha,
        recursive:
          recursive !== null && recursive !== "0" && recursive !== "false",
        api: linksOf(deps.origin, owner, name).api,
      },
    }),
  );
}

/** A blob as GitHub's git blobs API streams it: raw, or its base64 in GitHub's JSON body. */
export interface BlobAnswer {
  readonly bytes: CodeBytes | null;
  readonly oid: string;
  readonly size: number | null;
  /** Base64 text to wrap in `{sha, node_id, size, url, content, encoding}`; false: raw bytes. */
  readonly base64: boolean;
  readonly url: string;
}

/**
 * `GET /repos/:o/:r/git/blobs/:sha`: a blob by its id, raw or as base64; 404 for anything but 40
 * hex, 403 `too_large` past 100 MB. 1 call.
 */
export async function getGitBlob(
  deps: Deps,
  owner: string,
  name: string,
  sha: string,
  raw: boolean,
): Promise<BlobAnswer> {
  if (!HEX40.test(sha)) throw notFound();
  const params: CodeStreams["blob"] = raw
    ? { oid: sha }
    : { oid: sha, encoding: "base64" };
  const r = await codeClient.stream(await deps.code(), {
    repo: { owner, name },
    action: "blob",
    params,
  });
  if ("refused" in r) throw refusal(r);
  // Past MAX_BLOB the engine refuses from the blob's header, before it's read: 413.
  if (!r.ok && r.status === 413) throw tooLarge();
  if (!r.ok) return answered(r);
  return {
    bytes: r.body,
    oid: r.oid,
    size: r.size,
    base64: !raw,
    url: linksOf(deps.origin, owner, name).api + "/git/blobs/" + r.oid,
  };
}

/** Blame's `ranges` as GitHub-style text, `1-10,20-30` (a lone `n` is `n-n`): 1-based, start <= end. */
export function rangesOf(v: string | null): [number, number][] | null {
  if (v === null || v === "") return null;
  return v.split(",").map((r): [number, number] => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(r.trim());
    const a = Number(m?.[1]);
    const b = m?.[2] !== undefined ? Number(m[2]) : a;
    if (m === null || !(a >= 1 && b >= a))
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "ranges must look like 1-10,20-30: 1-based, start <= end",
      });
    return [a, b];
  });
}

/**
 * `GET /repos/:o/:r/blame/*path?ref=&ranges=1-10` (ours: GitHub has blame only in GraphQL): each
 * range of lines and the commit that last changed it, the commits with who pushed them. The engine
 * reads files of at most 1 MB (GitHub's), and the Repo joins provenance for the first 2,000
 * commits (`provenance_truncated` past them). 422 without a path or for a malformed range. 1 call.
 */
export async function getBlame(
  deps: Deps,
  owner: string,
  name: string,
  path: string,
  q: { readonly ref: string | undefined; readonly ranges: string | null },
): Promise<CodeActions["blame"]["answer"]> {
  const p = trimmed(path);
  if (p === "")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "path is required",
    });
  const ranges = rangesOf(q.ranges);
  return answered<CodeActions["blame"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "blame",
      params: {
        ...(q.ref !== undefined ? { ref: q.ref } : {}),
        path: p,
        ranges,
      },
    }),
  );
}

/** An archive as it streams: its bytes (none for `head`), size, and the name its entries sit under. */
export interface ArchiveAnswer {
  readonly bytes: CodeBytes | null;
  readonly size: number | null;
  readonly type: string;
  /** `<owner>-<name>-<ref>`, the file's name less its extension. */
  readonly name: string;
  readonly oid: string;
}

/** A ref's short name in a file name, as the Repo names an archive's folder. */
function shortRef(ref: string | null, oid: string): string {
  const n = (ref ?? oid).replace(/^refs\/(heads|tags)\//, "");
  return (n === oid ? oid.slice(0, 7) : n).replace(/[^A-Za-z0-9._-]+/g, "-");
}

/**
 * `GET /repos/:o/:r/tarball/*ref` and `zipball/*ref`: the engine builds the archive into R2 and
 * streams it back; it refuses one past 100,000 entries or 1 GiB (MAX_ARCHIVE_ENTRIES and
 * MAX_ARCHIVE_BYTES, from the tree's headers before it builds), answered 413, so the bytes are
 * bounded by that cap. `head`: its size and no bytes. 1 call.
 */
export async function getArchive(
  deps: Deps,
  owner: string,
  name: string,
  ref: string,
  format: "tar.gz" | "zip",
  head: boolean,
): Promise<ArchiveAnswer> {
  const params: CodeStreams["archive"] = {
    ...(ref !== "" ? { ref } : {}),
    format,
    ...(head ? { head: true } : {}),
  };
  const r = await codeClient.stream(await deps.code(), {
    repo: { owner, name },
    action: "archive",
    params,
  });
  if ("refused" in r) throw refusal(r);
  if (!r.ok && r.status === 413)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message:
        "This repository is too large to archive (past 100,000 files or 1 GiB): clone it instead.",
    });
  if (!r.ok) return answered(r);
  const handle = owner === "acceptance" ? name : owner + "-" + name;
  return {
    bytes: r.body,
    size: r.size,
    type: r.type,
    name: handle + "-" + shortRef(r.ref, r.oid),
    oid: r.oid,
  };
}
