// The code stream's JSON API for the UI and agents: `/api/repos/:repo/{commits,compare,tree,blob,
// raw,blame,archive}` (docs/api/pulls.md, "Code"). api.ts has already authenticated the caller and
// checked it can read the repository. Each request: D1 1 (access) + Repo 1 (state) +
// engine 1, plus Repo 1 for pushedBy where commits are listed, plus R2 1 for archives.
import { provenanceJson } from "../provenance/shape";
import { MAX_JOIN } from "../provenance/store";
import { parseRepo, repoHtmlUrl } from "../accounts/names";
import { type Env, json, publicOrigin, type repoStub } from "../env";
import { commitPeople } from "../pulls/people";
import { REF_SORT, type RefRow } from "../repo";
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

export interface CodeCtx {
  env: Env;
  /** The handle: `<name>` for acceptance repositories, else `owner/name` (names and links). */
  repo: string;
  /** Storage key for the engine and R2 (`r<id>`). */
  key: string;
  stub: ReturnType<typeof repoStub>;
  /**
   * The Repo state. With `names`, narrowed to what resolving them needs (Repo.stateFor: HEAD,
   * packs, the matching refs; indexed, flat in the number of refs); without, every ref (listings).
   */
  state(names?: (string | null)[]): Promise<RepoState>;
  /** Whether branch protection covers a ref (the caller's policy). */
  isProtected?(ref: string): boolean;
}

export interface Commit {
  oid: string;
  tree?: string;
  parents: string[];
  author: unknown;
  committer: unknown;
  message: string;
  /** The engine's Agent-Session trailer URLs (provenance; absent when none). */
  sessions?: string[];
}

/** The areas this module answers under `/api/repos/:repo/`. */
export const CODE_AREAS = new Set([
  "commits",
  "compare",
  "tree",
  "blob",
  "raw",
  "blame",
  "archive",
  "highlight",
  "readme",
  "branches",
  "tags",
]);

class Fail extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new Fail(status, message);
};

const HEX40 = /^[0-9a-f]{40}$/;
/**
 * Most entries `/tree` lists (#103). At the engine's 100,000 a recursive listing was 14 MB of
 * JSON and +62 MB of workerd; the UI asks for 1,000, and a whole big tree is v3 git/trees' job.
 */
const TREE_MAX = 10_000;
/** An integer parameter in 0..max; absent and 0 both mean `def`. */
const intParam = (v: string | null, def: number, max: number): number => {
  const n = v === null ? def : Number(v);
  if (!Number.isInteger(n) || n < 0) return fail(400, "bad integer parameter");
  return n === 0 ? def : Math.min(n, max);
};

/**
 * One Repo DO call: who pushed each commit (attribution beside authorship), and its provenance
 * (provenance/shape.ts: pusher and owner by id, and its sessions with the commit's trailers).
 */
export async function withPushedBy(
  c: { stub: CodeCtx["stub"] },
  commits: Commit[],
) {
  if (commits.length === 0) return [];
  const rows = await c.stub.provenance(commits.map((x) => x.oid));
  return commits.map(({ tree: _tree, sessions, ...x }) => {
    const r = rows[x.oid];
    return {
      ...x,
      pushedBy:
        r !== undefined ? { agent: r.agent, at: r.at, seq: r.seq } : null,
      provenance: provenanceJson(r, sessions),
    };
  });
}

/**
 * Blame's commits gain `provenance` (one Repo DO call over the distinct commits shown, at most
 * MAX_JOIN; past it `provenance_truncated`). `ranges` lets an agent ask for one line.
 */
export async function withBlameProvenance<
  T extends { commits: Record<string, object> },
>(stub: CodeCtx["stub"], out: T): Promise<T & { provenance_truncated?: true }> {
  const oids = Object.keys(out.commits);
  if (oids.length === 0) return out;
  // The commits object is edited in place: the caller returns `out` (or this) as the response.
  const rows = await stub.provenance(oids.slice(0, MAX_JOIN));
  for (const oid of oids.slice(0, MAX_JOIN)) {
    const x = out.commits[oid] as Record<string, unknown> & {
      sessions?: string[];
    };
    const { sessions } = x;
    delete x.sessions;
    x.provenance = provenanceJson(rows[oid], sessions);
  }
  // Past the cap the rest have no provenance, and drop their raw `sessions` too: one shape.
  for (const oid of oids.slice(MAX_JOIN))
    delete (out.commits[oid] as { sessions?: string[] }).sessions;
  return oids.length > MAX_JOIN
    ? { ...out, provenance_truncated: true as const }
    : out;
}

function resolve(s: RepoState, ref: string | null) {
  if (noRef(ref) && s.head === null) fail(404, "repository is empty");
  return resolveRef(s, ref ?? undefined) ?? fail(404, `unknown ref ${ref}`);
}

/** Blobs up to this size are inlined in the JSON; past it, `content` is null (fetch `raw`). */
const INLINE = 1 << 20;

/**
 * Read at most `cap` + 1 bytes of a body and the body's size, without holding more: the size
 * comes from content-length (and the rest is cancelled), or by counting the rest unkept.
 */
async function readCapped(
  res: Response,
  cap: number,
): Promise<{ head: Uint8Array; size: number }> {
  // The engine states the whole size (x-githost-size) and, asked for `head`, sends no more.
  const declared = Number(
    res.headers.get("x-githost-size") ??
      res.headers.get("content-length") ??
      NaN,
  );
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let size = 0;
  if (res.body === null) throw new Error("the engine's answer has no body");
  const reader = bytesOf(res.body).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (kept <= cap) {
      const take = value.subarray(0, cap + 1 - kept);
      chunks.push(take);
      kept += take.length;
    }
    if (kept > cap && Number.isFinite(declared)) {
      await reader.cancel();
      size = declared;
      break;
    }
  }
  const head = new Uint8Array(kept);
  let at = 0;
  for (const c of chunks) {
    head.set(c, at);
    at += c.length;
  }
  return { head, size };
}

function blobOut(path: string, oid: string, data: Uint8Array, size: number) {
  const binary = data.subarray(0, 8000).includes(0);
  let content: string | null = null;
  let encoding = "utf-8";
  if (size <= INLINE) {
    if (!binary) {
      try {
        content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: false,
        }).decode(data);
      } catch {
        // not UTF-8: fall back to base64
      }
    }
    if (content === null) {
      encoding = "base64";
      let s = "";
      for (let i = 0; i < data.length; i += 0x8000)
        s += String.fromCharCode(...data.subarray(i, i + 0x8000));
      content = btoa(s);
    }
  }
  return {
    path: path.replace(/^\/+|\/+$/g, ""),
    oid,
    size,
    binary,
    content,
    encoding,
  };
}

/** Ranges as `1-10,20-30` → [[1,10],[20,30]]. */
export function parseRanges(v: string | null): [number, number][] | null {
  if (v === null || v === "") return null;
  return v.split(",").map((r) => {
    const m =
      /^(\d+)(?:-(\d+))?$/.exec(r.trim()) ??
      fail(400, "ranges must look like 1-10,20-30");
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : a;
    return a >= 1 && b >= a
      ? ([a, b] as [number, number])
      : fail(400, "ranges are 1-based, start <= end");
  });
}

/** Handles `rest` = [area, ...] under `/api/repos/:repo/`; null if not this module's. */
export async function codeApi(
  req: Request,
  c: CodeCtx,
  url: URL,
  rest: string[],
): Promise<Response | null> {
  const [a, first, ...more] = rest;
  // An empty segment (a trailing slash) names nothing.
  const b = first === "" ? undefined : first;
  if (
    a === undefined ||
    !CODE_AREAS.has(a) ||
    (req.method !== "GET" && req.method !== "HEAD")
  )
    return null;
  try {
    return await route(req, c, url, a, b, more);
  } catch (e) {
    if (e instanceof Fail || e instanceof EngineError)
      return json({ error: e.message }, e.status);
    throw e;
  }
}

async function route(
  req: Request,
  c: CodeCtx,
  url: URL,
  a: string,
  b: string | undefined,
  more: string[],
): Promise<Response | null> {
  const { env, repo, key } = c;
  const q = url.searchParams;

  if (a === "commits") {
    const s = await c.state(b !== undefined ? [] : [q.get("ref")]);
    if (b !== undefined) {
      if (!HEX40.test(b) || more.length > 0) fail(404, "unknown commit");
      const commit = await codeJson<Commit & { files: unknown[] }>(
        env,
        key,
        "commit",
        s.packs,
        // hl=1: files[] carry per-line highlighting tokens, as compare's do.
        { oid: b, hl: q.get("hl") === "1" },
      );
      return json((await withPushedBy(c, [commit]))[0]);
    }
    if (s.head === null && noRef(q.get("ref"))) return json([]);
    const { oid } = resolve(s, q.get("ref"));
    const limit = intParam(q.get("limit"), 50, 500);
    const path = q.get("path");
    if (path !== null || q.get("cursor") !== null) {
      // History by path: bounded per request; the next page's cursor is in the Link header.
      const h = await codeJson<{ commits: Commit[]; next: string | null }>(
        env,
        key,
        "history",
        s.packs,
        {
          start: [oid],
          path: path ?? "",
          limit,
          cursor: q.get("cursor") ?? undefined,
        },
      );
      const res = json(await withPushedBy(c, h.commits));
      if (h.next !== null) {
        const next = new URL(url);
        next.searchParams.set("cursor", h.next);
        res.headers.set("link", `<${next.pathname}${next.search}>; rel="next"`);
      }
      return res;
    }
    const commits = await codeJson<Commit[]>(env, key, "log", s.packs, {
      start: [oid],
      limit,
      after: q.get("after"),
    });
    return json(await withPushedBy(c, commits));
  }

  if (a === "compare" && b === undefined) {
    const s = await c.state([q.get("base"), q.get("head")]);
    const base = resolve(s, q.get("base"));
    const head = resolve(s, q.get("head") ?? fail(400, "head is required"));
    const cmp = await codeJson<{ commits: Commit[] } & Record<string, unknown>>(
      env,
      key,
      "compare",
      s.packs,
      {
        base: base.oid,
        head: head.oid,
        page: intParam(q.get("page"), 1, 1_000_000),
        perPage: intParam(q.get("per_page"), 250, 250),
        // hl=1: files[] carry per-line highlighting tokens (docs/api/repositories.md, "Compare").
        hl: q.get("hl") === "1",
      },
    );
    return json({
      ...cmp,
      baseRef: base.ref,
      headRef: head.ref,
      commits: await withPushedBy(c, cmp.commits),
    });
  }

  // The Code page's file list: each row's last commit, in one bounded engine walk (code.rs
  // tree_commits). Rows past the walk's cap are absent and `complete` is false; each of them last
  // changed before `before` (ms).
  if (a === "tree" && b === "commits") {
    const s = await c.state([q.get("ref")]);
    const { ref, oid } = resolve(s, q.get("ref"));
    const names = q.getAll("name");
    const t = await codeJson<{
      entries: Record<string, string>;
      commits: Record<string, Commit>;
      complete: boolean;
      scanned: number;
      before: number | null;
    }>(env, key, "tree-commits", s.packs, {
      commit: oid,
      path: q.get("path") ?? "",
      ...(names.length > 0 ? { names } : {}),
    });
    const commits = await withPushedBy(c, Object.values(t.commits));
    return json({
      ref,
      commit: oid,
      entries: t.entries,
      commits: Object.fromEntries(commits.map((x) => [x.oid, x])),
      complete: t.complete,
      before: t.before,
    });
  }

  if ((a === "tree" || a === "blob" || a === "raw") && b === undefined) {
    const s = await c.state([q.get("ref")]);
    const { ref, oid } = resolve(s, q.get("ref"));
    const path = q.get("path") ?? "";
    if (a === "tree") {
      // At most `limit` entries (default and most TREE_MAX); past it `truncated` (#103).
      const limit = intParam(q.get("limit"), TREE_MAX, TREE_MAX);
      const t = await codeJson<Record<string, unknown>>(
        env,
        key,
        "tree",
        s.packs,
        { commit: oid, path, recursive: q.get("recursive") === "1", limit },
      );
      return json({ ref, ...t });
    }
    // /api blob needs only INLINE + 1 bytes and the size; raw streams the whole file (#104).
    const res = await codeEngine(env, key, "blob", s.packs, {
      commit: oid,
      path,
      ...(a === "blob" ? { head: INLINE + 1 } : {}),
    });
    if (res.status === 404) fail(404, "file not found");
    // Past 100 MB (from the object's header, never inflated): raw refuses; blob has no content.
    if (res.status === 413) {
      const big = await res.json<{ size: number; oid: string }>();
      if (a === "raw")
        fail(413, "file too large: raw reads files up to 100 MB");
      return json(blobOut(path, big.oid, new Uint8Array(), big.size));
    }
    if (!res.ok) fail(502, "engine error");
    const oidHdr = res.headers.get("x-githost-oid") ?? "";
    if (a === "raw") return rawResponse(res.body, path, oidHdr);
    // Past INLINE, content is null: the Worker never holds more than INLINE + 1 bytes of a blob.
    const { head, size } = await readCapped(res, INLINE);
    return json(blobOut(path, oidHdr, head, size));
  }

  // code-lead's syntax highlighting: `{ref, path, oid, language, lines}` (lines null when the
  // file isn't highlighted; docs/API.md).
  if (a === "highlight" && b === undefined) {
    const s = await c.state([q.get("ref")]);
    const { ref, oid } = resolve(s, q.get("ref"));
    const path = q.get("path") ?? "";
    const h = await codeJson<Record<string, unknown>>(
      env,
      key,
      "highlight",
      s.packs,
      { commit: oid, path },
    );
    return json({ ref, path, ...h });
  }

  if (a === "readme" && b === undefined) {
    const s = await c.state([q.get("ref")]);
    const { ref, oid } = resolve(s, q.get("ref"));
    const out = await codeJson<Record<string, unknown>>(
      env,
      key,
      "readme",
      s.packs,
      {
        commit: oid,
        path: q.get("path") ?? "",
        file: true,
        links: readmeLinks(repo, ref),
      },
    );
    return json({ ref, commit: oid, ...out });
  }
  if (a === "blame" && b === undefined) {
    const s = await c.state([q.get("ref")]);
    const { ref, oid } = resolve(s, q.get("ref"));
    const path = q.get("path");
    if (path === null || path === "") return fail(400, "path is required");
    const out = await codeJson<
      { commits: Record<string, { author: { email: string } }> } & Record<
        string,
        unknown
      >
    >(env, key, "blame", s.packs, {
      commit: oid,
      path,
      ranges: parseRanges(q.get("ranges")),
    });
    // Each commit's author account where its email names one (noreply addresses): one D1
    // query, none when no email does. A claim, as on GitHub; provenance is the verified field
    // (one Repo DO call, beside it).
    const [person, joined] = await Promise.all([
      commitPeople(
        env,
        publicOrigin(env, url),
        Object.values(out.commits).map((x) => x.author.email),
      ),
      withBlameProvenance(c.stub, out),
    ]);
    for (const x of Object.values(out.commits)) {
      const p = person(x.author.email);
      (x as Record<string, unknown>).account =
        p !== null ? { login: p.login, type: p.type } : null;
    }
    return json({ ref, ...joined });
  }

  if (a === "branches" && b === undefined) {
    // A page of branches (the default first, then the most recently committed; by name past
    // REF_SORT branches) with ahead/behind against the default, the tip's author, protection, and
    // the open pull request from each: Repo state 1, Repo refs 1 or 2 (tips), engine 1, Repo
    // pulls 1 (the 100 most recently updated open pull requests), D1 1 for the tip authors'
    // accounts (none when no email is a noreply address).
    const s = await c.state([null]);
    const perPage = intParam(q.get("per_page"), 30, 100);
    const page = intParam(q.get("page"), 1, 100_000);
    const t = await tips(c.stub, "refs/heads/", page, perPage);
    const base =
      s.head !== null
        ? (s.refs.find((r) => r.name === s.head)?.oid ?? null)
        : null;
    const out = byName(
      t,
      await codeJson<{
        total: number;
        branches: { name: string; author: { email: string } }[];
      }>(env, key, "branches", s.packs, {
        base,
        default: s.head ?? null,
        tips: t.refs.map((r) => [r.name, r.oid]),
        page: t.order === "name" ? 1 : page,
        perPage,
      }),
    );
    // The open pull requests from this page's branches (≤ 100 of them), whatever their age: one
    // Repo DO read after the engine's, so an old pull request still shows on its branch.
    const pulls =
      out.total > 1 && out.branches.length > 0
        ? await c.stub.pulls({
            state: "open",
            head: undefined,
            heads: out.branches.map((b) => b.name),
            base: undefined,
            sort: "updated",
            direction: "desc",
            page: 1,
            perPage: 100,
          })
        : { items: [], total: 0 };
    const byHead = new Map<
      string,
      { number: number; title: string; state: string; draft: boolean }
    >();
    for (const p of pulls.items)
      if (
        p.pull.headRef !== null &&
        p.pull.headRepo === null &&
        !byHead.has(p.pull.headRef)
      )
        byHead.set(p.pull.headRef, {
          number: p.pull.id,
          title: p.issue.title,
          state: p.pull.state,
          draft: p.pull.draft !== 0,
        });
    const person = await commitPeople(
      env,
      publicOrigin(env, url),
      out.branches.map((x) => x.author.email),
    );
    const pages = Math.max(1, Math.ceil(out.total / perPage));
    const res = json({
      default: s.head ?? null,
      total: out.total,
      order: t.order,
      page,
      perPage,
      branches: out.branches.map((x) => ({
        ...x,
        default: x.name === s.head,
        protected: c.isProtected?.(x.name) ?? false,
        account: ((p) =>
          p !== null ? { login: p.login, type: p.type } : null)(
          person(x.author.email),
        ),
        pull: byHead.get(x.name) ?? null,
      })),
    });
    if (page < pages)
      res.headers.set(
        "link",
        `<${url.pathname}?page=${page + 1}&per_page=${perPage}>; rel="next"`,
      );
    return res;
  }

  if (a === "tags" && b === undefined) {
    // A page of tags, newest commit first, each with its commit's author and time and its
    // published release (by name, newest first, past REF_SORT tags): Repo state 1, Repo refs 1
    // or 2 (tips), engine 1 (the branches action over the tags, no base), Repo 1 (releases of the
    // page's tags). Fixed, whatever the number of tags.
    const s = await c.state([]);
    const perPage = intParam(q.get("per_page"), 30, 100);
    const page = intParam(q.get("page"), 1, 100_000);
    const t = await tips(c.stub, "refs/tags/", page, perPage);
    const out = byName(
      t,
      await codeJson<{
        total: number;
        branches: {
          name: string;
          oid: string;
          author: { name: string; email: string; at: number };
          committedAt: number;
        }[];
      }>(env, key, "branches", s.packs, {
        base: null,
        default: null,
        tips: t.refs.map((r) => [r.name, r.peeled ?? r.oid]),
        page: t.order === "name" ? 1 : page,
        perPage,
      }),
    );
    const tagOf = (x: { name: string }) => x.name.slice("refs/tags/".length);
    const names = out.branches.map(tagOf);
    const rel = new Map(
      (await c.stub.releasesForTags(names)).map((r) => [r.tag, r]),
    );
    const pages = Math.max(1, Math.ceil(out.total / perPage));
    const res = json({
      total: out.total,
      order: t.order,
      page,
      perPage,
      tags: out.branches.map((x) => {
        const name = tagOf(x);
        const r = rel.get(name);
        return {
          name,
          oid: x.oid,
          author: x.author,
          committedAt: x.committedAt,
          release:
            r !== undefined
              ? { id: r.id, name: r.name, prerelease: r.prerelease !== 0 }
              : null,
        };
      }),
    });
    if (page < pages)
      res.headers.set(
        "link",
        `<${url.pathname}?page=${page + 1}&per_page=${perPage}>; rel="next"`,
      );
    return res;
  }

  if (a === "archive" && b !== undefined && more.length === 0) {
    // /archive/<ref>.tar.gz | /archive/<ref>.zip (a ref with slashes: encode them as %2F)
    const [, ref, ext] = /^(.+)\.(tar\.gz|zip)$/.exec(b) ?? [];
    if (ref === undefined || ext === undefined)
      return fail(404, "use archive/<ref>.tar.gz or archive/<ref>.zip");
    const format: ArchiveFormat = ext === "zip" ? "zip" : "tar.gz";
    const s = await c.state([ref]);
    const r = resolve(s, ref);
    return archiveResponse(
      env,
      key,
      s.packs,
      r.oid,
      format,
      `${repo.replace("/", "-")}-${shortRef(r.ref, r.oid)}`,
      req.method,
    );
  }
  return null;
}

/**
 * Where a README's relative links go: the web UI's blob and tree pages at the ref, and raw bytes
 * for images. `{path}` is filled in by the engine.
 */
/**
 * The tips a branch or tag list hands the engine: up to REF_SORT refs, all of them, for it to sort
 * by latest commit and page; past REF_SORT, the page's refs by name (tags newest name first), and
 * the true total. One Repo read, two past REF_SORT.
 */
async function tips(
  stub: ReturnType<typeof repoStub>,
  prefix: "refs/heads/" | "refs/tags/",
  page: number,
  perPage: number,
): Promise<{ refs: RefRow[]; total: number; order: "committed" | "name" }> {
  const desc = prefix === "refs/tags/";
  const all = await stub.refsUnder({
    prefix,
    limit: REF_SORT + 1,
    offset: 0,
    desc,
    only: null,
  });
  if (all.total <= REF_SORT)
    return { refs: all.refs, total: all.total, order: "committed" };
  const one = await stub.refsUnder({
    prefix,
    limit: perPage,
    offset: (page - 1) * perPage,
    desc,
    only: null,
  });
  return { refs: one.refs, total: one.total, order: "name" };
}

/** The engine's page, in the tips' own order (by name) and with their total when paged by name. */
function byName<T extends { name: string }>(
  t: { refs: RefRow[]; total: number; order: "committed" | "name" },
  out: { total: number; branches: T[] },
): { total: number; branches: T[] } {
  if (t.order === "committed") return out;
  const at = new Map(t.refs.map((r, i) => [r.name, i]));
  return {
    total: t.total,
    branches: [...out.branches].sort(
      (a, b) => (at.get(a.name) ?? 0) - (at.get(b.name) ?? 0),
    ),
  };
}

export function readmeLinks(
  repo: string,
  ref: string,
): { blob: string; tree: string; raw: string } {
  // Pages are /<owner>/<name>/… (repoHtmlUrl without an origin); the API takes the handle as one
  // encoded segment.
  const page = repoHtmlUrl(
    "",
    parseRepo(repo) ?? fail(404, "repository not found"),
  );
  const api = encodeURIComponent(repo);
  const at = new URLSearchParams({ ref }).toString();
  return {
    blob: `${page}/blob?${at}&path={path}`,
    tree: `${page}/tree?${at}&path={path}`,
    raw: `/api/repos/${api}/raw?${at}&path={path}`,
  };
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

/** git's test for binary content: a NUL in the first 8000 bytes (xdiff's buffer_is_binary). */
const BINARY_PEEK = 8000;

/**
 * Raw bytes as GitHub serves them: images as what they are (so a README's images render), text as
 * `text/plain; charset=utf-8` whatever its extension (an .html or a .sh shows, never runs), and
 * other binaries as an octet stream. Nothing raw may run: no sniffing, and a sandboxing CSP (which
 * also keeps an SVG opened directly from running script).
 */
export function rawHeaders(
  path: string,
  oid: string,
  binary: boolean,
): HeadersInit {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return {
    "content-type":
      IMAGE_TYPES[ext] ??
      (binary ? "application/octet-stream" : "text/plain; charset=utf-8"),
    "x-content-type-options": "nosniff",
    // Other sites can't embed a private file through a signed-in viewer's cookie.
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    etag: `"${oid}"`,
  };
}

/**
 * A raw file's response: its first chunks are read until BINARY_PEEK bytes (or the end) to tell
 * text from binary, then given back ahead of the rest, which streams as it comes. So the Worker
 * holds at most BINARY_PEEK bytes plus one chunk, whatever the file's size. Images aren't peeked.
 */
export async function rawResponse(
  body: ReadableStream<Uint8Array> | null,
  path: string,
  oid: string,
): Promise<Response> {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (body === null || IMAGE_TYPES[ext] !== undefined)
    return new Response(body, { headers: rawHeaders(path, oid, false) });
  const reader = body.getReader();
  const head: Uint8Array[] = [];
  let seen = 0;
  let binary = false;
  let done = false;
  while (seen < BINARY_PEEK && !binary) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    head.push(r.value);
    binary = r.value.subarray(0, BINARY_PEEK - seen).includes(0);
    seen += r.value.byteLength;
  }
  const rest = new ReadableStream<Uint8Array>({
    start(ctl) {
      for (const c of head) ctl.enqueue(c);
      if (done) ctl.close();
    },
    async pull(ctl) {
      const r = await reader.read();
      if (r.done) ctl.close();
      else ctl.enqueue(r.value);
    },
    cancel: (why) => reader.cancel(why),
  });
  return new Response(rest, { headers: rawHeaders(path, oid, binary) });
}
