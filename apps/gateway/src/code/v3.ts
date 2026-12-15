// GitHub v3-shaped code endpoints (docs/api/code.md, "GitHub-shaped API: code"): contents, git trees
// and blobs, commits (history by path, Link-paginated), a commit, compare, tarball and zipball.
// Mounted by platform's /api/v3 router (api/v3.ts, through `codeRoutes()`). Each request: authorize()
// (at most 3 DO calls, in parallel) + Repo 1 (state) + engine 1, plus Repo 1 (pushedBy) where
// commits are listed, plus R2 1 for archives.
import { publicOrigin } from "../env";
import { repoHtmlUrl } from "../accounts/names";
import { conditional, ghFail as v3fail } from "../api/v3";
import { param } from "../api/param";
import { type Route, type V3Ctx, v3json } from "../v3mount";

const V3_BASE = "/api/v3";
import { type ArchiveFormat, archiveResponse } from "./archive";
import {
  codeEngine,
  codeJson,
  bytesOf,
  EngineError,
  noRef,
  type RepoState,
  resolveRef,
  shortRef,
} from "./engine";
import {
  type Commit,
  parseRanges,
  readmeLinks,
  withBlameProvenance,
  withPushedBy,
} from "./routes";
import { commitPeople, type Person } from "../pulls/people";

const HEX40 = /^[0-9a-f]{40}$/;

type Sig = { name: string; email: string; at: number };
type EngineCommit = Commit & { author: Sig; committer: Sig; tree: string };
/**
 * One changed file as the engine's diff budget returns it: counts are null where the file wasn't
 * read (a side past 4 MiB, or past the response's read budget), and `omitted` says why the patch
 * is left out ("budget", "large", "binary" or "generated"), null when it's inline.
 */
type EngineFile = {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number | null;
  deletions: number | null;
  changes: number | null;
  binary: boolean;
  patch: string | null;
  sha: string;
  omitted?: "budget" | "large" | "binary" | "generated" | null;
};

/**
 * Content-addressed reads answer 304 before their expensive calls: the version is what the answer
 * is a pure function of (resolved commit or object ids, plus the Accept header, since raw, JSON
 * and HTML answers differ), and `conditional` adds the caller and the URL. A poll with
 * If-None-Match then costs what resolving costs: auth and Repo state, or auth alone for an
 * object named by its sha. No engine call.
 */
async function cached(
  c: V3Ctx,
  version: string,
  build: () => Promise<Response>,
): Promise<Response> {
  const k = await conditional(
    { req: c.req, url: c.url, subject: c.auth.subject },
    `${version}\n${c.req.headers.get("accept") ?? ""}`,
  );
  if (k.notModified !== null) return k.notModified;
  const res = await build();
  if (res.status === 200)
    for (const [h, v] of Object.entries(k.headers)) res.headers.set(h, v);
  return res;
}

const iso = (ms: number) =>
  new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function links(c: V3Ctx) {
  const origin = publicOrigin(c.env, c.url);
  return {
    api: `${origin}${V3_BASE}/repos/${c.repo.full}`,
    html: repoHtmlUrl(origin, c.repo),
  };
}

async function engineCall<T>(
  c: V3Ctx,
  s: RepoState,
  action: string,
  payload: Record<string, unknown>,
): Promise<T> {
  try {
    return await codeJson<T>(c.env, c.repo.key, action, s.packs, payload);
  } catch (e) {
    if (e instanceof EngineError)
      return v3fail(
        e.status === 404 ? 404 : e.status >= 500 ? 502 : 422,
        e.status === 404 ? "Not Found" : e.message,
      );
    throw e;
  }
}

function resolve(
  s: RepoState,
  ref: string | null,
): { ref: string; oid: string } {
  if (noRef(ref) && s.head === null)
    return v3fail(409, "Git Repository is empty.");
  return (
    resolveRef(s, noRef(ref) ? undefined : ref) ??
    v3fail(404, `No commit found for the ref ${ref}`)
  );
}

function commitOut(
  c: V3Ctx,
  x: EngineCommit & { pushedBy?: unknown; provenance?: unknown },
  people: (email: string) => Person = () => null,
) {
  const l = links(c);
  const person = (p: Sig) => ({
    name: p.name,
    email: p.email,
    date: iso(p.at),
  });
  return {
    sha: x.oid,
    node_id: x.oid,
    commit: {
      author: person(x.author),
      committer: person(x.committer),
      message: x.message.replace(/\n$/, ""),
      tree: { sha: x.tree, url: `${l.api}/git/trees/${x.tree}` },
      url: `${l.api}/git/commits/${x.oid}`,
      comment_count: 0,
      verification: {
        verified: false,
        reason: "unsigned",
        signature: null,
        payload: null,
        verified_at: null,
      },
    },
    url: `${l.api}/commits/${x.oid}`,
    html_url: `${l.html}/commit/${x.oid}`,
    comments_url: `${l.api}/commits/${x.oid}/comments`,
    author: people(x.author.email),
    committer: people(x.committer.email),
    parents: x.parents.map((p) => ({
      sha: p,
      url: `${l.api}/commits/${p}`,
      html_url: `${l.html}/commit/${p}`,
    })),
    // Ours: who pushed it (the authenticated principal), beside who authored it.
    pushed_by: x.pushedBy ?? null,
    // Ours: provenance (docs/api/record.md "Provenance"): who pushed it, for whom, and its sessions.
    provenance: x.provenance ?? null,
  };
}

/** Engine commits (no tree field after withPushedBy) keep their tree: attribute separately. */
async function commitsOut(c: V3Ctx, commits: EngineCommit[]) {
  // GitHub's author/committer accounts from noreply emails (pulls/people.ts): D1 1, in parallel.
  const [by, people] = await Promise.all([
    withPushedBy(c, commits),
    commitPeople(
      c.env,
      publicOrigin(c.env, c.url),
      commits.flatMap((x) => [x.author.email, x.committer.email]),
    ),
  ]);
  return commits.map((x, i) => {
    const b = by[i];
    if (b === undefined)
      throw new Error("withPushedBy answers one row per commit");
    return commitOut(
      c,
      { ...x, pushedBy: b.pushedBy, provenance: b.provenance },
      people,
    );
  });
}

function fileOut(c: V3Ctx, head: string, f: EngineFile) {
  const l = links(c);
  const p = encodeURIComponent(f.path).replace(/%2F/g, "/");
  return {
    sha: f.sha,
    filename: f.path,
    status: f.status === "deleted" ? "removed" : f.status,
    additions: f.additions ?? 0,
    deletions: f.deletions ?? 0,
    changes: f.changes ?? 0,
    blob_url: `${l.html}/blob?ref=${head}&path=${encodeURIComponent(f.path)}`,
    raw_url: `${origin(c)}/api/repos/${encodeURIComponent(c.repo.handle)}/raw?ref=${head}&path=${encodeURIComponent(f.path)}`,
    contents_url: `${l.api}/contents/${p}?ref=${head}`,
    ...(f.patch !== null ? { patch: f.patch } : {}),
    ...(f.oldPath !== null ? { previous_filename: f.oldPath } : {}),
  };
}
const origin = (c: V3Ctx) => publicOrigin(c.env, c.url);

function contentEntry(
  c: V3Ctx,
  ref: string,
  e: {
    name: string;
    path: string;
    type: string;
    oid: string;
    size: number | null;
    mode?: string | undefined;
  },
) {
  const l = links(c);
  const type =
    e.type === "tree"
      ? "dir"
      : e.type === "commit"
        ? "submodule"
        : e.mode === "120000"
          ? "symlink"
          : "file";
  const p = encodeURIComponent(e.path).replace(/%2F/g, "/");
  const self = `${l.api}/contents/${p}?ref=${encodeURIComponent(ref)}`;
  const git = `${l.api}/git/${type === "dir" ? "trees" : "blobs"}/${e.oid}`;
  const html = `${l.html}/${type === "dir" ? "tree" : "blob"}?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(e.path)}`;
  const download =
    type === "file" || type === "symlink"
      ? `${origin(c)}/api/repos/${encodeURIComponent(c.repo.handle)}/raw?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(e.path)}`
      : null;
  return {
    type,
    size: type === "dir" || type === "submodule" ? 0 : (e.size ?? 0),
    name: e.name,
    path: e.path,
    sha: e.oid,
    url: self,
    git_url: type === "submodule" ? null : git,
    html_url: html,
    download_url: download,
    _links: { self, git: type === "submodule" ? null : git, html },
  };
}

/**
 * Most entries v3 contents lists of a directory (GitHub's documented limit). Each is ~880 B of
 * JSON with its URLs, so 1,000 is ~0.9 MB; uncapped, 50k entries was 44 MB and +212 MB of
 * workerd (#103), and ~25–30k reached 128 MB.
 */
export const CONTENTS_DIR_MAX = 1000;

const wantsRaw = (req: Request) =>
  /application\/vnd\.github(\.v3)?\.raw/.test(req.headers.get("accept") ?? "");

/** `?per_page` (≤100, default 30) and `?page` (1-based). */
function paging(url: URL) {
  const n = (k: string, d: number) => {
    const v = url.searchParams.get(k);
    const x = v === null ? d : Number(v);
    return Number.isInteger(x) && x > 0
      ? x
      : v3fail(422, `${k} must be a positive integer`);
  };
  return { perPage: Math.min(n("per_page", 30), 100), page: n("page", 1) };
}

async function contents(c: V3Ctx): Promise<Response> {
  const s = await c.stub.stateFor([c.url.searchParams.get("ref")]);
  const r = resolve(s, c.url.searchParams.get("ref"));
  const path = param(c, "path").replace(/^\/+|\/+$/g, "");
  return cached(c, `contents ${r.oid} ${path}`, () =>
    contentsAt(c, s, r, path),
  );
}

async function contentsAt(
  c: V3Ctx,
  s: RepoState,
  r: { ref: string; oid: string },
  path: string,
): Promise<Response> {
  if (wantsRaw(c.req) && path !== "") {
    const res = await codeEngine(c.env, c.repo.key, "blob", s.packs, {
      commit: r.oid,
      path,
    });
    if (res.ok) {
      const oid = res.headers.get("x-githost-oid") ?? "";
      return new Response(res.body, {
        headers: {
          "content-type": "application/vnd.github.raw; charset=utf-8",
          etag: `"${oid}"`,
        },
      });
    }
    await res.body?.cancel();
    // Past 100 MB (the engine's MAX_BLOB, from the object's header): refused, as GitHub refuses.
    if (res.status === 413)
      v3fail(
        403,
        "This API returns blobs up to 100 MB in size. The requested blob is too large to fetch via the API; clone the repository instead.",
        {
          errors: [{ resource: "Blob", field: "data", code: "too_large" }],
        },
      );
    if (res.status !== 404) v3fail(502, "engine error");
    // Not a file: a directory answers with its listing, as GitHub does.
  }
  const v = await engineCall<{
    type: string;
    name: string;
    path: string;
    oid: string;
    mode?: string;
    size?: number;
    content?: string;
    target?: string;
    entries?: {
      name: string;
      path: string;
      type: string;
      oid: string;
      size: number | null;
      mode: string;
    }[];
    truncated?: boolean;
    total?: number;
  }>(c, s, "contents", { commit: r.oid, path, limit: CONTENTS_DIR_MAX });
  if (v.type === "dir") {
    // GitHub lists at most 1,000 entries of a directory, silently; past that, git/trees. The
    // body stays GitHub's (a bare array), and these headers say what was left out and where.
    const entries = v.entries;
    if (entries === undefined)
      throw new Error("the engine's directory listing has no entries");
    const more: Record<string, string> =
      v.truncated === true
        ? {
            "x-githost-truncated": `${entries.length} of ${v.total} entries`,
            link: `<${links(c).api}/git/trees/${v.oid}>; rel="tree"`,
          }
        : {};
    return v3json(
      entries.map((e) => contentEntry(c, r.ref, e)),
      200,
      more,
    );
  }
  const base = contentEntry(c, r.ref, {
    name: v.name,
    path: v.path,
    type: v.type === "submodule" ? "commit" : "blob",
    oid: v.oid,
    size: v.size ?? 0,
    mode: v.mode,
  });
  if (v.type === "submodule")
    return v3json({ ...base, submodule_git_url: null });
  if (v.type === "symlink") return v3json({ ...base, target: v.target ?? "" });
  return v3json({
    ...base,
    // Past 1 MB, GitHub sends no content ("none"); fetch it raw or as a git blob.
    content: v.content ?? "",
    encoding: v.content === undefined ? "none" : "base64",
  });
}

/**
 * GET /repos/{owner}/{repo}/readme[/{dir}]: the directory's README as a contents file, or with
 * `Accept: application/vnd.github.html` the engine's sanitized rendering (relative links pointing
 * at this host's pages), or raw with `application/vnd.github.raw`.
 */
async function readme(c: V3Ctx): Promise<Response> {
  const s = await c.stub.stateFor([c.url.searchParams.get("ref")]);
  const r = resolve(s, c.url.searchParams.get("ref"));
  const dir = (c.params.dir ?? "").replace(/^\/+|\/+$/g, "");
  return cached(c, `readme ${r.oid} ${dir}`, () => readmeAt(c, s, r, dir));
}

async function readmeAt(
  c: V3Ctx,
  s: RepoState,
  r: { ref: string; oid: string },
  dir: string,
): Promise<Response> {
  let v: { path: string; html: string; truncated?: boolean };
  try {
    v = await codeJson<{ path: string; html: string; truncated?: boolean }>(
      c.env,
      c.repo.key,
      "readme",
      s.packs,
      { commit: r.oid, path: dir, links: readmeLinks(c.repo.handle, r.ref) },
    );
  } catch (e) {
    if (e instanceof EngineError && e.status === 404) v3fail(404, "Not Found");
    throw e;
  }
  if (
    /application\/vnd\.github(\.v3)?\.html/.test(
      c.req.headers.get("accept") ?? "",
    )
  ) {
    // Past 512 KiB the engine renders the first 512 KiB: the page says so, and so does a header.
    const cut = v.truncated === true;
    return new Response(
      `<div id="readme" class="markdown-body">${v.html}${cut ? `<p><em>This README is longer than githost renders (512 KiB): the rest is in the file.</em></p>` : ""}</div>`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          ...(cut
            ? { "x-githost-truncated": "the first 512 KiB rendered" }
            : {}),
        },
      },
    );
  }
  return contentsAt(c, s, r, v.path);
}

async function gitTree(c: V3Ctx): Promise<Response> {
  const sha = param(c, "sha");
  const rec = c.url.searchParams.get("recursive");
  // A tree named by its sha is the same tree forever: answer 304 before even reading state.
  if (HEX40.test(sha))
    return cached(c, `tree ${sha} ${rec}`, () => treeAt(c, sha, rec));
  const s = await c.stub.stateFor([sha]);
  const oid = resolve(s, sha).oid;
  return cached(c, `tree ${oid} ${rec}`, () => treeAt(c, oid, rec, s));
}

/**
 * The engine writes GitHub's body (entries with their URLs under `api`, at most 100,000, then
 * `truncated`) and the Worker streams it through unparsed: a recursive tree at the cap is ~23 MB
 * of JSON, which parsed, mapped and re-serialized here cost +34–99 MB of the isolate's 128 MB.
 * Errors are small JSON and map as engineCall's do.
 */
async function treeAt(
  c: V3Ctx,
  oid: string,
  rec: string | null,
  state?: RepoState,
): Promise<Response> {
  const s = state ?? (await c.stub.stateFor([]));
  const recursive = rec !== null && rec !== "0" && rec !== "false";
  const res = await codeEngine(c.env, c.repo.key, "object", s.packs, {
    oid,
    kind: "tree",
    recursive,
    api: links(c).api,
  });
  if (res.status !== 200 || res.body === null) {
    const v = await res
      .json<{ error?: string | undefined }>()
      .catch((): { error?: string | undefined } => ({}));
    if (res.status === 404) v3fail(404, "Not Found");
    if (res.status >= 400 && res.status < 500)
      v3fail(422, v.error ?? "not found");
    return v3fail(502, `engine: ${v.error ?? res.status}`);
  }
  return new Response(res.body, {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function gitBlob(c: V3Ctx): Promise<Response> {
  const sha = param(c, "sha");
  if (!HEX40.test(sha)) v3fail(404, "Not Found");
  return cached(c, `blob ${sha}`, () => blobAt(c, sha));
}

/**
 * A blob by id, as base64 JSON or raw with `Accept: application/vnd.github.raw`. The engine sends
 * the bytes (or their base64) and the Worker streams them through, so the Worker's memory doesn't
 * grow with the blob. Past 100 MB, 403 `too_large`, as GitHub's git blobs API does.
 * Accepted limit: the status is sent before the body, so if the engine fails mid-stream the
 * client gets a 200 with truncated JSON (or raw bytes) and a broken connection, not an error.
 */
async function blobAt(c: V3Ctx, sha: string): Promise<Response> {
  const s = await c.stub.stateFor([]);
  const raw = wantsRaw(c.req);
  const res = await codeEngine(c.env, c.repo.key, "object", s.packs, {
    oid: sha,
    kind: "blob",
    ...(raw ? {} : { encoding: "base64" }),
  });
  if (!res.ok || res.body === null) {
    await res.body?.cancel();
    if (res.status === 404) v3fail(404, "Not Found");
    if (res.status === 413)
      v3fail(
        403,
        "This API returns blobs up to 100 MB in size. The requested blob is too large to fetch via the API; clone the repository or use the raw contents endpoint.",
        {
          errors: [{ resource: "Blob", field: "data", code: "too_large" }],
        },
      );
    return v3fail(502, "engine error");
  }
  const oid = res.headers.get("x-githost-oid") ?? sha;
  if (raw)
    return new Response(res.body, {
      headers: { "content-type": "application/vnd.github.raw" },
    });
  const size = Number(res.headers.get("x-githost-size") ?? 0);
  const head = `${JSON.stringify({ sha: oid, node_id: oid, size, url: `${links(c).api}/git/blobs/${oid}` }).slice(0, -1)},"content":"`;
  return new Response(
    around(head, bytesOf(res.body), `","encoding":"base64"}`),
    {
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

/**
 * `head`, then `body` chunk by chunk, then `tail`, through workerd's native byte stream (no JS
 * transform, so nothing of `body` is held or copied in the isolate).
 */
function around(
  head: string,
  body: ReadableStream<Uint8Array>,
  tail: string,
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const { readable, writable } = new IdentityTransformStream();
  (async () => {
    const w = writable.getWriter();
    await w.write(enc.encode(head));
    w.releaseLock();
    await body.pipeTo(writable, { preventClose: true });
    const t = writable.getWriter();
    await t.write(enc.encode(tail));
    await t.close();
  })().catch((e) => writable.abort(e).catch(() => {}));
  return readable;
}

async function listCommits(c: V3Ctx): Promise<Response> {
  const q = c.url.searchParams;
  const s = await c.stub.stateFor([q.get("sha")]);
  if (s.head === null && noRef(q.get("sha"))) return v3json([]);
  const r = resolve(s, q.get("sha"));
  const { perPage, page } = paging(c.url);
  const cursor = q.get("cursor");
  // Pages past the first follow the cursor in the Link header (bounded: the engine resumes the
  // walk where it stopped); a bare `page=N` skips N-1 pages within one bounded walk.
  const h = await engineCall<{
    commits: EngineCommit[];
    next: string | null;
    skipped: number;
  }>(c, s, "history", {
    start: [r.oid],
    path: q.get("path") ?? "",
    limit: perPage,
    ...(cursor !== null ? { cursor } : { skip: (page - 1) * perPage }),
  });
  if (h.skipped > 0 && h.next !== null)
    v3fail(
      422,
      "page is too deep for one request; follow the Link header's next URL instead",
    );
  const headers: Record<string, string> = {};
  if (h.next !== null && h.commits.length === perPage) {
    const next = new URL(c.url);
    next.searchParams.set("cursor", h.next);
    next.searchParams.set("page", String(page + 1));
    headers.link = `<${next.href}>; rel="next"`;
  } else if (h.next !== null && h.commits.length < perPage) {
    // The walk hit its per-request cap before filling the page: more may follow.
    const next = new URL(c.url);
    next.searchParams.set("cursor", h.next);
    headers.link = `<${next.href}>; rel="next"`;
  }
  return v3json(await commitsOut(c, h.commits), 200, headers);
}

/** A commit's files GitHub lists at most, over all its pages. */
const COMMIT_FILES_MAX = 3000;
/** The engine's `diff` page, at most (crates/engine/src/api.rs MAX_DIFF_PAGE). */
const DIFF_PAGE = 100;

/**
 * GET a commit, as GitHub: its first 300 files without `page` or `per_page`, and with Link headers
 * to the rest (pages of at most 100) up to 3,000. `stats` count every file. Past 3,000 files
 * `x-githost-truncated` says how many there are. A cut commit is one more engine call (`diff`,
 * for the page asked or for the stats).
 */
async function oneCommit(c: V3Ctx): Promise<Response> {
  const ref = param(c, "ref");
  const q = c.url.searchParams;
  const paged = q.has("page") || q.has("per_page");
  const perPage = paged
    ? Math.min(Math.max(numberOr(q.get("per_page"), DIFF_PAGE), 1), DIFF_PAGE)
    : 300;
  const page = paged ? Math.max(numberOr(q.get("page"), 1), 1) : 1;
  const s = await c.stub.stateFor([ref]);
  const r = resolve(s, ref);
  return cached(c, `commit ${r.oid} ${page} ${perPage}`, async () => {
    const x = await engineCall<
      EngineCommit & {
        files: EngineFile[];
        stats: { additions: number; deletions: number; total: number };
        filesTruncated?: boolean;
        totalFiles?: number;
        totalFilesCapped?: boolean;
      }
    >(c, s, "commit", { oid: r.oid });
    const [out] = await commitsOut(c, [x]);
    let files = x.files;
    let stats = x.stats;
    const total = x.totalFiles ?? files.length;
    if (paged || x.filesTruncated === true) {
      // The page asked for (none past GitHub's 3,000), and the sums over every file.
      const from = (page - 1) * perPage;
      const want = Math.max(0, Math.min(perPage, COMMIT_FILES_MAX - from));
      const d = await engineCall<{
        files: EngineFile[];
        additions?: number;
        deletions?: number;
      }>(c, s, "diff", {
        head: r.oid,
        page: paged && want > 0 ? page : 1,
        perPage: paged ? want : 0,
        stats: true,
      });
      if (paged) files = want > 0 ? d.files : [];
      const additions = d.additions ?? stats.additions;
      const deletions = d.deletions ?? stats.deletions;
      stats = { additions, deletions, total: additions + deletions };
    }
    const headers: Record<string, string> = {};
    const listed = Math.min(total, COMMIT_FILES_MAX);
    const shown = paged ? page * perPage : perPage;
    if (shown < listed) {
      const at = (p: number, n: number) => {
        const u = new URL(c.url);
        u.searchParams.set("per_page", String(n));
        u.searchParams.set("page", String(p));
        return u.href;
      };
      // Without paging the first page is 300 files: the next is page 4 of 100.
      const n = paged ? perPage : DIFF_PAGE;
      const next = paged ? page + 1 : shown / DIFF_PAGE + 1;
      headers.link = `<${at(next, n)}>; rel="next", <${at(Math.ceil(listed / n), n)}>; rel="last"`;
    }
    // The engine lists at most 3,000 changes (its diff budget): past that the total is "more than".
    if (x.totalFilesCapped === true)
      headers["x-githost-truncated"] =
        `${COMMIT_FILES_MAX} of more than ${total} files listed`;
    else if (total > COMMIT_FILES_MAX)
      headers["x-githost-truncated"] =
        `${COMMIT_FILES_MAX} of ${total} files listed`;
    return v3json(
      {
        ...out,
        stats,
        files: files.map((f) => fileOut(c, x.oid, f)),
      },
      200,
      headers,
    );
  });
}

/** A query parameter as a number; absent, 0 and non-numbers give the default. */
function numberOr(raw: string | null, dflt: number): number {
  const n = Number(raw);
  return Number.isNaN(n) || n === 0 ? dflt : n;
}

async function compare(c: V3Ctx): Promise<Response> {
  const [, baseName, , headName] =
    /^(.+?)(\.\.\.?)(.+)$/.exec(param(c, "basehead")) ?? [];
  if (baseName === undefined || headName === undefined)
    return v3fail(404, "Not Found");
  // `owner:branch` names the branch in a fork on GitHub; repositories are flat here.
  const strip = (x: string) => x.replace(/^[^:]+:/, "");
  const s = await c.stub.stateFor([strip(baseName), strip(headName)]);
  const base = resolve(s, strip(baseName));
  const head = resolve(s, strip(headName));
  const { perPage, page } = {
    perPage: Math.min(numberOr(c.url.searchParams.get("per_page"), 250), 250),
    page: numberOr(c.url.searchParams.get("page"), 1),
  };
  return cached(c, `compare ${base.oid} ${head.oid} ${page} ${perPage}`, () =>
    compareAt(
      c,
      s,
      { base: baseName, head: headName },
      base,
      head,
      page,
      perPage,
    ),
  );
}

async function compareAt(
  c: V3Ctx,
  s: RepoState,
  names: { base: string; head: string },
  base: { ref: string; oid: string },
  head: { ref: string; oid: string },
  page: number,
  perPage: number,
): Promise<Response> {
  const v = await engineCall<{
    mergeBase: string | null;
    status: string;
    aheadBy: number;
    behindBy: number;
    totalCommits: number;
    commits: EngineCommit[];
    files: EngineFile[] | null;
    filesTruncated?: boolean;
    totalFiles?: number;
    countsCapped?: boolean;
  }>(c, s, "compare", { base: base.oid, head: head.oid, page, perPage });
  if (v.mergeBase === null && base.oid !== head.oid)
    v3fail(404, `No common ancestor between ${names.base} and ${names.head}.`);
  const l = links(c);
  // One more engine call would fetch the base commits; the list carries the merge base, so
  // base_commit and merge_base_commit are given as {sha, url} only when not in the page.
  const commits = await commitsOut(c, v.commits);
  const headers: Record<string, string> = {};
  if (page * perPage < v.totalCommits) {
    const next = new URL(c.url);
    next.searchParams.set("page", String(page + 1));
    next.searchParams.set("per_page", String(perPage));
    headers.link = `<${next.href}>; rel="next"`;
  }
  // GitHub lists a comparison's first 300 files and says nothing of the rest; githost says so.
  // Counting stops at 100,000 commits: the counts are then lower bounds.
  const cuts = [
    ...(v.filesTruncated === true && v.files !== null
      ? [`${v.files.length} of ${v.totalFiles ?? "more"} files listed`]
      : []),
    ...(v.countsCapped === true
      ? [
          "ahead_by, behind_by and total_commits are lower bounds (counting stops at 100,000)",
        ]
      : []),
  ];
  if (cuts.length > 0) headers["x-githost-truncated"] = cuts.join("; ");
  return v3json(
    {
      url: `${l.api}/compare/${c.params.basehead}`,
      html_url: `${l.html}/compare/${c.params.basehead}`,
      permalink_url: `${l.api}/compare/${base.oid}...${head.oid}`,
      diff_url: `${l.html}/compare/${c.params.basehead}.diff`,
      patch_url: `${l.html}/compare/${c.params.basehead}.patch`,
      base_commit: { sha: base.oid, url: `${l.api}/commits/${base.oid}` },
      merge_base_commit:
        v.mergeBase !== null
          ? { sha: v.mergeBase, url: `${l.api}/commits/${v.mergeBase}` }
          : null,
      status: v.status,
      ahead_by: v.aheadBy,
      behind_by: v.behindBy,
      total_commits: v.totalCommits,
      commits,
      ...(v.files !== null
        ? { files: v.files.map((f) => fileOut(c, head.oid, f)) }
        : {}),
    },
    200,
    headers,
  );
}

function archive(format: ArchiveFormat) {
  return async (c: V3Ctx): Promise<Response> => {
    const name =
      c.params.ref === undefined || c.params.ref === "" ? null : c.params.ref;
    const s = await c.stub.stateFor([name]);
    const r = resolve(s, name);
    try {
      return await archiveResponse(
        c.env,
        c.repo.key,
        s.packs,
        r.oid,
        format,
        `${c.repo.owner}-${c.repo.name}-${shortRef(r.ref, r.oid)}`,
        c.req.method,
      );
    } catch (e) {
      if (e instanceof EngineError)
        return v3fail(e.status === 404 ? 404 : 502, e.message);
      throw e;
    }
  };
}

async function blame(c: V3Ctx): Promise<Response> {
  // Ours (GitHub has blame only in GraphQL): `/repos/{o}/{r}/blame/{path}?ref=&ranges=1-10`.
  const s = await c.stub.stateFor([c.url.searchParams.get("ref")]);
  const r = resolve(s, c.url.searchParams.get("ref"));
  const path = param(c, "path").replace(/^\/+|\/+$/g, "");
  if (path === "") return v3fail(422, "path is required");
  let ranges: [number, number][] | null;
  try {
    ranges = parseRanges(c.url.searchParams.get("ranges"));
  } catch (e) {
    return v3fail(422, (e as Error).message);
  }
  const out = await engineCall<
    { commits: Record<string, { sessions?: string[] }> } & Record<
      string,
      unknown
    >
  >(c, s, "blame", { commit: r.oid, path, ranges });
  return v3json({ ref: r.ref, ...(await withBlameProvenance(c.stub, out)) });
}

const R = "/repos/:owner/:repo";
export const codeRoutes: Route[] = [
  {
    method: "GET",
    pattern: `${R}/contents/*path`,
    action: "contents:read",
    handler: contents,
  },
  {
    method: "GET",
    pattern: `${R}/git/trees/:sha`,
    action: "contents:read",
    handler: gitTree,
  },
  {
    method: "GET",
    pattern: `${R}/git/blobs/:sha`,
    action: "contents:read",
    handler: gitBlob,
  },
  {
    method: "GET",
    pattern: `${R}/commits`,
    action: "contents:read",
    handler: listCommits,
  },
  {
    method: "GET",
    pattern: `${R}/commits/*ref`,
    action: "contents:read",
    handler: oneCommit,
  },
  {
    method: "GET",
    pattern: `${R}/compare/*basehead`,
    action: "contents:read",
    handler: compare,
  },
  {
    method: "GET",
    pattern: `${R}/tarball/*ref`,
    action: "contents:read",
    handler: archive("tar.gz"),
  },
  {
    method: "GET",
    pattern: `${R}/zipball/*ref`,
    action: "contents:read",
    handler: archive("zip"),
  },
  {
    method: "GET",
    pattern: `${R}/blame/*path`,
    action: "contents:read",
    handler: blame,
  },
  {
    method: "GET",
    pattern: `${R}/readme`,
    action: "contents:read",
    handler: readme,
  },
  {
    method: "GET",
    pattern: `${R}/readme/*dir`,
    action: "contents:read",
    handler: readme,
  },
];
