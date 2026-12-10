// The code stream's JSON API for the UI and agents: `/api/repos/:repo/{commits,compare,tree,blob,
// raw,blame,archive}` (docs/API.md, "Code"). api.ts has already authenticated the caller and
// checked it can read the repository. Each request: Registry 1 (access) + Repo 1 (state) +
// engine 1, plus Repo 1 for pushedBy where commits are listed, plus R2 1 for archives.
import { type Env, json, type repoStub } from "../env";
import { type ArchiveFormat, archiveResponse } from "./archive";
import { codeEngine, codeJson, EngineError, type RepoState, resolveRef, shortRef } from "./engine";

export interface CodeCtx {
  env: Env;
  /** The handle: `<name>` for acceptance repositories, else `owner/name` (names and links). */
  repo: string;
  /** Storage key for the engine and R2 (`r<id>`). */
  key: string;
  stub: ReturnType<typeof repoStub>;
  state(): Promise<RepoState>;
}

export interface Commit {
  oid: string;
  tree?: string;
  parents: string[];
  author: unknown;
  committer: unknown;
  message: string;
}

/** The areas this module answers under `/api/repos/:repo/`. */
export const CODE_AREAS = new Set(["commits", "compare", "tree", "blob", "raw", "blame", "archive", "highlight"]);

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
const intParam = (v: string | null, def: number, max: number): number => {
  const n = v === null ? def : Number(v);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fail(400, "bad integer parameter");
};

/** One Repo DO call: who pushed each commit (attribution beside authorship). */
export async function withPushedBy(c: { stub: CodeCtx["stub"] }, commits: Commit[]) {
  if (!commits.length) return [];
  const by = await c.stub.pushedBy(commits.map((x) => x.oid));
  return commits.map(({ tree: _tree, ...x }) => ({ ...x, pushedBy: by[x.oid] ?? null }));
}

async function resolve(c: CodeCtx, ref: string | null) {
  const s = await c.state();
  if (!ref && !s.head) fail(404, "repository is empty");
  return resolveRef(s, ref) ?? fail(404, `unknown ref ${ref}`);
}

/** Blobs up to this size are inlined in the JSON; past it, `content` is null (fetch `raw`). */
const INLINE = 1 << 20;

/**
 * Read at most `cap` + 1 bytes of a body and the body's size, without holding more: the size
 * comes from content-length (and the rest is cancelled), or by counting the rest unkept.
 */
async function readCapped(res: Response, cap: number): Promise<{ head: Uint8Array; size: number }> {
  const declared = Number(res.headers.get("content-length") ?? NaN);
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let size = 0;
  const reader = res.body!.getReader();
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
        content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
      } catch {
        // not UTF-8: fall back to base64
      }
    }
    if (content === null) {
      encoding = "base64";
      let s = "";
      for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
      content = btoa(s);
    }
  }
  return { path: path.replace(/^\/+|\/+$/g, ""), oid, size, binary, content, encoding };
}

/** Ranges as `1-10,20-30` → [[1,10],[20,30]]. */
export function parseRanges(v: string | null): [number, number][] | null {
  if (!v) return null;
  return v.split(",").map((r) => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(r.trim()) ?? fail(400, "ranges must look like 1-10,20-30");
    const a = Number(m![1]);
    const b = m![2] ? Number(m![2]) : a;
    return a >= 1 && b >= a ? ([a, b] as [number, number]) : fail(400, "ranges are 1-based, start <= end");
  });
}

/** Handles `rest` = [area, ...] under `/api/repos/:repo/`; null if not this module's. */
export async function codeApi(req: Request, c: CodeCtx, url: URL, rest: string[]): Promise<Response | null> {
  const [a, b, ...more] = rest;
  if (!CODE_AREAS.has(a) || (req.method !== "GET" && req.method !== "HEAD")) return null;
  try {
    return await route(req, c, url, a, b, more);
  } catch (e) {
    if (e instanceof Fail || e instanceof EngineError) return json({ error: e.message }, e.status);
    throw e;
  }
}

async function route(req: Request, c: CodeCtx, url: URL, a: string, b: string | undefined, more: string[]): Promise<Response | null> {
  const { env, repo, key } = c;
  const q = url.searchParams;

  if (a === "commits") {
    const s = await c.state();
    if (b) {
      if (!HEX40.test(b) || more.length) fail(404, "unknown commit");
      const commit = await codeJson<Commit & { files: unknown[] }>(env, key, "commit", s.packs, { oid: b });
      return json((await withPushedBy(c, [commit]))[0]);
    }
    if (!s.head && !q.get("ref")) return json([]);
    const { oid } = await resolve(c, q.get("ref"));
    const limit = intParam(q.get("limit"), 50, 500) || 50;
    const path = q.get("path");
    if (path !== null || q.get("cursor") !== null) {
      // History by path: bounded per request; the next page's cursor is in the Link header.
      const h = await codeJson<{ commits: Commit[]; next: string | null }>(env, key, "history", s.packs, {
        start: [oid],
        path: path ?? "",
        limit,
        cursor: q.get("cursor") ?? undefined,
      });
      const res = json(await withPushedBy(c, h.commits));
      if (h.next) {
        const next = new URL(url);
        next.searchParams.set("cursor", h.next);
        res.headers.set("link", `<${next.pathname}${next.search}>; rel="next"`);
      }
      return res;
    }
    const commits = await codeJson<Commit[]>(env, key, "log", s.packs, { start: [oid], limit, after: q.get("after") });
    return json(await withPushedBy(c, commits));
  }

  if (a === "compare" && !b) {
    const s = await c.state();
    const base = await resolve(c, q.get("base"));
    const head = await resolve(c, q.get("head") ?? fail(400, "head is required"));
    const cmp = await codeJson<{ commits: Commit[] } & Record<string, unknown>>(env, key, "compare", s.packs, {
      base: base.oid,
      head: head.oid,
      page: intParam(q.get("page"), 1, 1_000_000) || 1,
      perPage: intParam(q.get("per_page"), 250, 250) || 250,
    });
    return json({ ...cmp, baseRef: base.ref, headRef: head.ref, commits: await withPushedBy(c, cmp.commits) });
  }

  if ((a === "tree" || a === "blob" || a === "raw") && !b) {
    const s = await c.state();
    const { ref, oid } = await resolve(c, q.get("ref"));
    const path = q.get("path") ?? "";
    if (a === "tree") {
      const t = await codeJson<Record<string, unknown>>(env, key, "tree", s.packs, { commit: oid, path, recursive: q.get("recursive") === "1" });
      return json({ ref, ...t });
    }
    const res = await codeEngine(env, key, "blob", s.packs, { commit: oid, path });
    if (res.status === 404) fail(404, "file not found");
    if (!res.ok) fail(502, "engine error");
    const oidHdr = res.headers.get("x-githost-oid") ?? "";
    if (a === "raw") return new Response(res.body, { headers: { "content-type": "application/octet-stream", etag: `"${oidHdr}"` } });
    // Past INLINE, content is null: the Worker never holds more than INLINE + 1 bytes of a blob.
    const { head, size } = await readCapped(res, INLINE);
    return json(blobOut(path, oidHdr, head, size));
  }

  // code-lead's syntax highlighting: `{ref, path, oid, language, lines}` (lines null when the
  // file isn't highlighted; docs/API.md).
  if (a === "highlight" && !b) {
    const s = await c.state();
    const { ref, oid } = await resolve(c, q.get("ref"));
    const path = q.get("path") ?? "";
    const h = await codeJson<Record<string, unknown>>(env, key, "highlight", s.packs, { commit: oid, path });
    return json({ ref, path, ...h });
  }
  if (a === "blame" && !b) {
    const s = await c.state();
    const { ref, oid } = await resolve(c, q.get("ref"));
    const path = q.get("path") || fail(400, "path is required");
    const out = await codeJson<Record<string, unknown>>(env, key, "blame", s.packs, { commit: oid, path, ranges: parseRanges(q.get("ranges")) });
    return json({ ref, ...out });
  }

  if (a === "archive" && b && !more.length) {
    // /archive/<ref>.tar.gz | /archive/<ref>.zip (a ref with slashes: encode them as %2F)
    const m = /^(.+)\.(tar\.gz|zip)$/.exec(b) ?? fail(404, "use archive/<ref>.tar.gz or archive/<ref>.zip");
    const s = await c.state();
    const r = await resolve(c, m![1]);
    return archiveResponse(env, key, s.packs, r.oid, m![2] as ArchiveFormat, `${repo.replace("/", "-")}-${shortRef(r.ref, r.oid)}`, req.method);
  }
  return null;
}
