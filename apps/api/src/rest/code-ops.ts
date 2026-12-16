// The repository's code reads as REST v3 gives them (a commit; a commit's provenance), as
// @githost/rest/commits shapes them, on the caller's `code` claim. The Repo object decides who may
// read and resolves the ref.
//
// Subrequests: the caller (CALLER_CALLS), then rest's own (BOUNDS.getCommit 5, getProvenance 2,
// searchCode and searchCommits 5: one a named repository).
import * as Code from "@githost/rest/code";
import { linkHeader } from "@githost/github-shapes/paging";
import * as Commits from "@githost/rest/commits";
import * as Search from "@githost/rest/search";
import * as Tags from "@githost/rest/tags";
import type { CodeBytes } from "@githost/repo/packs";
import { HttpError } from "@githost/lib/http-error";
import { READ_METER, depsOf, type RestCall } from "./rest-ops.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";

/** A positive integer query parameter, or null when absent; 422 otherwise. */
function countOf(url: URL, key: string): number | null {
  const raw = url.searchParams.get(key);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: key + " must be a positive integer",
    });
  return n;
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref */
async function getCommit(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const { body, paging, beyond } = await Commits.getCommit(
    deps,
    owner,
    name,
    ref,
    {
      page: countOf(call.url, "page"),
      perPage: countOf(call.url, "per_page"),
    },
  );
  // Without ?page= or ?per_page= the answer is the first MAX_FILES, as GitHub's: no Link unless
  // the commit has more, and then only on to the rest.
  const paged =
    call.url.searchParams.has("page") || call.url.searchParams.has("per_page");
  const all = linkHeader(call.url, deps.origin, paging, false, paging.listed);
  const link = paged
    ? all
    : paging.listed <= Commits.MAX_FILES
      ? undefined
      : all
          ?.split(", ")
          .filter((l) => !/rel="(prev|first)"/.test(l))
          .join(", ");
  return json(body, 200, {
    ...(link === undefined ? {} : { link }),
    ...(beyond
      ? {
          "x-githost-truncated":
            "only the first " + String(Commits.FILES_MAX) + " files are listed",
        }
      : {}),
  });
}

/** @route GET /api/v3/repos/:owner/:repo/provenance/:ref */
async function getProvenance(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Commits.getProvenance(deps, owner, name, ref));
}

/**
 * A search's answer with GitHub's Link header (docs/api/code.md, "Paging"): its pages by number,
 * `last` at the last page it answers (Search.reachableOf), whatever `total_count` says beyond them.
 * The search has already refused a page or per_page it doesn't take.
 */
function searched(
  call: RestCall,
  origin: string,
  body: Readonly<Record<string, unknown>>,
  what: "code" | "commits" | "meta",
  q: string,
): Response {
  const p = call.url.searchParams;
  const given = (k: string, def: number): number => {
    const v = p.get(k);
    return v === null || v === "" ? def : Number(v);
  };
  const page = given("page", 1);
  const perPage = Math.min(
    given("per_page", Search.PER_PAGE),
    Search.MAX_PER_PAGE,
  );
  const total = typeof body.total_count === "number" ? body.total_count : 0;
  const link = linkHeader(
    call.url,
    origin,
    { page, perPage },
    false,
    Math.min(total, Search.reachableOf(what, q, perPage)),
  );
  return json(body, 200, link === undefined ? {} : { link });
}

/** GitHub's media type asking for each item's `text_matches`. */
const TEXT_MATCH = "application/vnd.github.text-match+json";

/** @route GET /api/v3/search/code */
async function searchCode(call: RestCall): Promise<Response> {
  const p = call.url.searchParams;
  const q = p.get("q") ?? "";
  // Each repository searched is charged, as main's did.
  const deps = await depsOf(call, { ...READ_METER, cost: Search.chargeOf(q) });
  return searched(
    call,
    deps.origin,
    await Search.searchCode(deps, {
      q,
      page: p.get("page"),
      perPage: p.get("per_page"),
      textMatch: (call.request.headers.get("accept") ?? "")
        .split(",")
        .some((t) => t.trim().split(";")[0] === TEXT_MATCH),
    }),
    "code",
    q,
  );
}

/** @route GET /api/v3/search/commits */
async function searchCommits(call: RestCall): Promise<Response> {
  const p = call.url.searchParams;
  const q = p.get("q") ?? "";
  // Each repository searched is charged, as main's did.
  const deps = await depsOf(call, { ...READ_METER, cost: Search.chargeOf(q) });
  return searched(
    call,
    deps.origin,
    await Search.searchCommits(deps, {
      q,
      page: p.get("page"),
      perPage: p.get("per_page"),
      sort: p.get("sort"),
      order: p.get("order"),
    }),
    "commits",
    q,
  );
}

/** @route GET /api/v3/search/index/:owner/:repo */
async function searchIndex(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Search.searchIndex(deps, owner, name));
}

/** The meta searches' query params as given. */
function metaQuery(call: RestCall): Search.MetaSearchQuery {
  const p = call.url.searchParams;
  return {
    q: p.get("q") ?? "",
    page: p.get("page"),
    perPage: p.get("per_page"),
    sort: p.get("sort"),
    order: p.get("order"),
  };
}

/** @route GET /api/v3/search/issues */
async function searchIssues(call: RestCall): Promise<Response> {
  const query = metaQuery(call);
  // Each repository searched is charged, as code search's are.
  const deps = await depsOf(call, {
    ...READ_METER,
    cost: Search.chargeOf(query.q),
  });
  return searched(
    call,
    deps.origin,
    await Search.searchIssues(deps, query),
    "meta",
    query.q,
  );
}

/** @route GET /api/v3/search/repositories */
async function searchRepositories(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const query = metaQuery(call);
  return searched(
    call,
    deps.origin,
    await Search.searchRepositories(deps, query),
    "meta",
    query.q,
  );
}

/** The Accept header asks for GitHub's raw media type (`application/vnd.github.raw`). */
const wantsRaw = (request: Request): boolean =>
  /application\/vnd\.github(\.v3)?\.raw/.test(
    request.headers.get("accept") ?? "",
  );

/** The Accept header asks for GitHub's HTML media type. */
const wantsHtml = (request: Request): boolean =>
  /application\/vnd\.github(\.v3)?\.html/.test(
    request.headers.get("accept") ?? "",
  );

/** repo's bytes as this runtime's stream: Workers' own already is one. */
function streamOf(bytes: CodeBytes): ReadableStream<Uint8Array> {
  if (bytes instanceof ReadableStream) return bytes;
  const reader = bytes.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else if (value !== undefined) controller.enqueue(value);
    },
    cancel: (reason: unknown) => reader.cancel(reason),
  });
}

/**
 * `head`, then `body` chunk by chunk, then `tail`, through workerd's native byte stream: nothing
 * of `body` is held or copied in the isolate, whatever its size (at most MAX_BLOB, 100 MB).
 */
function around(
  head: string,
  body: ReadableStream<Uint8Array>,
  tail: string,
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const { readable, writable } = new IdentityTransformStream();
  const write = async (): Promise<void> => {
    const w = writable.getWriter();
    await w.write(enc.encode(head));
    w.releaseLock();
    await body.pipeTo(writable, { preventClose: true });
    const t = writable.getWriter();
    await t.write(enc.encode(tail));
    await t.close();
  };
  write().catch((e: unknown) => writable.abort(e).catch(() => undefined));
  return readable;
}

/** A file's bytes as GitHub's raw media type answers them, its blob id the ETag. */
function rawResponse(raw: Code.RawAnswer): Response {
  return new Response(raw.raw === null ? null : streamOf(raw.raw), {
    headers: {
      "Content-Type": "application/vnd.github.raw; charset=utf-8",
      ETag: '"' + raw.oid + '"',
      ...(raw.size === null ? {} : { "x-githost-size": String(raw.size) }),
    },
  });
}

/** A contents answer, a file's raw bytes, or a README rendered, as their responses. */
function contentsResponse(
  out: Code.ContentsAnswer | Code.RawAnswer | Code.HtmlAnswer,
): Response {
  if ("raw" in out) return rawResponse(out);
  if ("html" in out)
    return new Response(out.html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        // On the origin that holds people's sessions: opened as a page, it runs nothing.
        "Content-Security-Policy": "sandbox",
        ...(out.truncated ? { "x-githost-truncated": "512 KiB" } : {}),
      },
    });
  return json(out.body, 200, { ...out.headers });
}

/** @route GET /api/v3/repos/:owner/:repo/contents/*path */
async function getContents(
  call: RestCall,
  owner: string,
  name: string,
  path: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return contentsResponse(
    await Code.getContents(deps, owner, name, path, {
      ref: call.url.searchParams.get("ref") ?? undefined,
      raw: wantsRaw(call.request),
    }),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/readme[/*dir] */
async function getReadme(
  call: RestCall,
  owner: string,
  name: string,
  dir: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return contentsResponse(
    await Code.getReadme(deps, owner, name, dir, {
      ref: call.url.searchParams.get("ref") ?? undefined,
      as: wantsHtml(call.request)
        ? "html"
        : wantsRaw(call.request)
          ? "raw"
          : "json",
    }),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/git/trees/:sha */
async function getGitTree(
  call: RestCall,
  owner: string,
  name: string,
  sha: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Code.getGitTree(
      deps,
      owner,
      name,
      sha,
      call.url.searchParams.get("recursive"),
    ),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/git/blobs/:sha */
async function getGitBlob(
  call: RestCall,
  owner: string,
  name: string,
  sha: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const raw = wantsRaw(call.request);
  const b = await Code.getGitBlob(deps, owner, name, sha, raw);
  const bytes = b.bytes === null ? null : streamOf(b.bytes);
  if (raw)
    return new Response(bytes, {
      headers: { "Content-Type": "application/vnd.github.raw" },
    });
  const head = JSON.stringify({
    sha: b.oid,
    node_id: b.oid,
    size: b.size ?? 0,
    url: b.url,
  });
  return new Response(
    around(
      head.slice(0, -1) + ',"content":"',
      bytes ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
      '","encoding":"base64"}',
    ),
    { headers: { "Content-Type": "application/json; charset=utf-8" } },
  );
}

/** @route GET /api/v3/repos/:owner/:repo/commits */
async function listCommits(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const q = call.url.searchParams;
  const perPage = Math.min(
    countOf(call.url, "per_page") ?? 30,
    Commits.MAX_PER_PAGE,
  );
  const deps = await depsOf(call, READ_METER);
  const page = await Commits.listCommits(deps, owner, name, {
    sha: q.get("sha") ?? undefined,
    path: q.get("path") ?? undefined,
    perPage,
    page: countOf(call.url, "page") ?? 1,
    cursor: q.get("cursor") ?? undefined,
  });
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/compare/*basehead */
async function getCompare(
  call: RestCall,
  owner: string,
  name: string,
  basehead: string,
): Promise<Response> {
  const page = countOf(call.url, "page") ?? 1;
  const perPage = Math.min(
    countOf(call.url, "per_page") ?? Commits.COMPARE_PER_PAGE,
    Commits.COMPARE_PER_PAGE,
  );
  const deps = await depsOf(call, READ_METER);
  const out = await Commits.compareCommits(deps, owner, name, basehead, {
    page,
    perPage,
  });
  if (!out.next) return json(out.body);
  const next = new URL(call.url.pathname + call.url.search, deps.origin);
  next.searchParams.set("page", String(page + 1));
  next.searchParams.set("per_page", String(perPage));
  return json(out.body, 200, {
    Link: "<" + next.toString() + '>; rel="next"',
  });
}

/** @route GET /api/v3/repos/:owner/:repo/blame/*path */
async function getBlame(
  call: RestCall,
  owner: string,
  name: string,
  path: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Code.getBlame(deps, owner, name, path, {
      ref: call.url.searchParams.get("ref") ?? undefined,
      ranges: call.url.searchParams.get("ranges"),
    }),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/tarball/*ref and zipball/*ref (HEAD: its size alone) */
async function getArchive(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
  format: "tar.gz" | "zip",
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const head = call.request.method === "HEAD";
  const a = await Code.getArchive(deps, owner, name, ref, format, head);
  const headers: Record<string, string> = {
    "Content-Type": format === "zip" ? "application/zip" : "application/x-gzip",
    "Content-Disposition": "attachment; filename=" + a.name + "." + format,
    ETag: '"' + a.oid + "-" + format + '"',
    ...(a.size === null ? {} : { "Content-Length": String(a.size) }),
  };
  if (a.bytes === null) return new Response(null, { headers });
  const bytes = streamOf(a.bytes);
  if (a.size === null) return new Response(bytes, { headers });
  // The engine's size, kept as the response's Content-Length as the bytes stream through.
  const { readable, writable } = new FixedLengthStream(a.size);
  bytes.pipeTo(writable).catch(() => undefined);
  return new Response(readable, { headers });
}

/** @route GET /api/v3/repos/:owner/:repo/tags */
async function listTags(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return pageResponse(
    deps.origin,
    call.url,
    await Tags.listTags(deps, owner, name, pageQueryOf(call.url)),
  );
}

/**
 * @route GET /api/v3/repos/:owner/:repo/git/refs
 * @route GET /api/v3/repos/:owner/:repo/git/refs/*
 * @route GET /api/v3/repos/:owner/:repo/git/matching-refs/*
 * @route GET /api/v3/repos/:owner/:repo/git/ref/*
 */
async function getGitRefs(
  call: RestCall,
  owner: string,
  name: string,
  mode: "refs" | "matching" | "ref",
  rest: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const out = await Tags.getGitRefs(
    deps,
    owner,
    name,
    mode,
    rest,
    pageQueryOf(call.url),
  );
  return "items" in out ? pageResponse(deps.origin, call.url, out) : json(out);
}

/** @route GET /api/v3/repos/:owner/:repo/git/tags/:sha */
async function getGitTag(
  call: RestCall,
  owner: string,
  name: string,
  sha: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Tags.getGitTag(deps, owner, name, sha));
}

export {
  searchIndex,
  listTags,
  getGitRefs,
  getGitTag,
  getArchive,
  getBlame,
  getCompare,
  getCommit,
  getContents,
  getGitBlob,
  getGitTree,
  getProvenance,
  getReadme,
  listCommits,
  searchCode,
  searchCommits,
  searchIssues,
  searchRepositories,
};
