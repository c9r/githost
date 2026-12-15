// web's code reads: what the code pages (tree, blob, raw, blame, commits, compare, branches, tags,
// README, archive) read, over repo's RepoService POST /code/:action. The Repo DO resolves refs by
// name, fills a branch or tag page's tips, and joins who pushed each commit, so each read is one
// /code call; web adds only what isn't Repo state, each a fixed join beside it:
//   - commit emails → accounts (blame, branches): the directory read, one batch;
//   - a page of branches → their open pull requests: collab's pulls, one call;
//   - a page of tags → their releases: the releases aspect, one call.
// The answers are the shapes the pages read today (lib/api.ts Tree, Blob, Blame, ...), as the
// gateway's code/routes.ts gave them under /api/repos/:repo/, so a page doesn't change.
//
// Bounds, in subrequests: every read 1, but blame 2 (code, directory), branches 3 (code, pulls,
// directory) and tags 2 (code, releases).

import type {
  CodeActions,
  CodeBranches,
  CodeStreams,
} from "@githost/engine/contract";
import type {
  CodeClient,
  CodeFailed,
  CodeStreamed,
  Refused,
  RepoName,
  SurfaceAccess,
} from "@githost/repo/packs";
import { ApiError } from "../api-error.ts";
import { repoPath } from "../format.ts";
import { emailLogin, type EmailLogin } from "./people.ts";
import {
  INLINE,
  asBody,
  TREE_MAX,
  blobOut,
  readCapped,
  rawResponse,
  shortRef,
  type BlobOut,
} from "./shape.ts";

/**
 * repo answered `grant-stale`: the claim's principal changed since auth sealed it. The caller gets
 * a fresh seal from auth and calls once more; a second one is a refusal (architect's check 3).
 */
export class GrantStale extends Error {}

/** An account a commit email names, as the pages show it beside the author. */
export interface Person {
  login: string;
  type: "User" | "Bot";
}

/** What the code reads call besides /code: each one call, injected so tests fake them without casts. */
export interface CodeJoins {
  /** Accounts by login (the directory read): at most 100 logins a call. */
  accountsByLogins(
    logins: string[],
  ): Promise<{ id: number; login: string; type: string }[]>;
  /** The open pull requests from these branches (by short name), newest update first. */
  pullsForHeads(heads: string[]): Promise<
    {
      head: string;
      number: number;
      title: string;
      state: string;
      draft: boolean;
    }[]
  >;
  /** The releases of these tags (by short name). */
  releasesForTags(
    tags: string[],
  ): Promise<
    { tag: string; id: number; name: string | null; prerelease: boolean }[]
  >;
}

export interface CodeReadDeps {
  client: CodeClient;
  access: SurfaceAccess;
  joins: CodeJoins;
  /** This host's public origin: which noreply addresses are its own. */
  origin: string;
  /** The request carried a session: what it reads may be private, so no shared cache keeps it. */
  session: boolean;
}

/** `owner/name` as the pages name a repository; a bare name is the acceptance org's. */
export function repoName(handle: string): RepoName {
  const i = handle.indexOf("/");
  return i < 0
    ? { owner: "acceptance", name: handle }
    : { owner: handle.slice(0, i), name: handle.slice(i + 1) };
}

/** A refusal or a non-2xx answer, as the pages' callers read errors (lib/api.ts ApiError). */
function refusal(r: Refused): never {
  if (r.refused === "grant-stale") throw new GrantStale(r.message);
  // `auth` is git's cue to send credentials. A page says only "not found" to a signed-out reader,
  // so a private repository's pages and raw bytes don't tell whether they exist.
  if (r.refused === "forbidden") throw new ApiError(403, r.message);
  throw new ApiError(
    404,
    r.refused === "not-found" ? r.message : "repository not found",
  );
}

const isRefused = <T extends object>(r: T | Refused): r is Refused =>
  "refused" in r;

/** The engine's refusals say `{error}`, the Repo DO's `{message}`. */
function messageOf(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    if ("error" in value && typeof value.error === "string") return value.error;
    if ("message" in value && typeof value.message === "string")
      return value.message;
  }
  return "code read failed";
}

/** An action that couldn't answer; a timeout's 422 keeps its cap and counts, which a page can say. */
function failed(f: CodeFailed): never {
  const body: Record<string, unknown> =
    typeof f.value === "object" && f.value !== null ? { ...f.value } : {};
  throw new ApiError(f.status, messageOf(f.value), body);
}

async function json<A extends keyof CodeActions>(
  d: CodeReadDeps,
  repo: string,
  action: A,
  params: CodeActions[A]["params"],
): Promise<CodeActions[A]["answer"]> {
  const r = await d.client.read<A>(d.access, {
    repo: repoName(repo),
    action,
    params,
  });
  if (isRefused(r)) refusal(r);
  if (!r.ok) failed(r);
  return r.value;
}

async function stream<A extends keyof CodeStreams>(
  d: CodeReadDeps,
  repo: string,
  action: A,
  params: CodeStreams[A],
): Promise<CodeStreamed> {
  const r = await d.client.stream<A>(d.access, {
    repo: repoName(repo),
    action,
    params,
  });
  if (isRefused(r)) refusal(r);
  if (!r.ok) failed(r);
  return r;
}

/** `T` without its absent members: what JSON sends of it. */
type Given<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<
    T[K],
    undefined
  >;
};

/** Drop absent parameters, so the body names only what the caller gave. */
function given<T extends object>(o: T): Given<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Given<T>;
}

/** For each email, the account it names on this host (display only: anyone can write any email). */
async function people(
  d: CodeReadDeps,
  emails: string[],
): Promise<(email: string) => Person | null> {
  const named = new Map<string, EmailLogin>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (named.has(k)) continue;
    const l = emailLogin(k, d.origin);
    if (l !== undefined) named.set(k, l);
  }
  const logins = [...new Set([...named.values()].map((l) => l.login))].slice(
    0,
    100,
  );
  const accounts = new Map<
    string,
    { id: number; login: string; type: string }
  >();
  if (logins.length > 0)
    for (const a of await d.joins.accountsByLogins(logins))
      accounts.set(a.login.toLowerCase(), a);
  return (email) => {
    const l = named.get(email.trim().toLowerCase());
    if (l === undefined) return null;
    const a = accounts.get(l.login);
    if (
      a === undefined ||
      (a.type !== "User" && a.type !== "Bot") ||
      (l.id !== undefined && l.id !== a.id)
    )
      return null;
    return { login: a.login, type: a.type };
  };
}

/**
 * Where a README's relative links go: the blob and tree pages at the ref, and raw bytes for
 * images, next to the page (`{path}` is the engine's to fill).
 */
export function readmeLinks(
  repo: string,
  ref: string,
): { blob: string; tree: string; raw: string } {
  const at = new URLSearchParams({ ref }).toString();
  const page = repoPath(repo);
  return {
    blob: `${page}/blob?${at}&path={path}`,
    tree: `${page}/tree?${at}&path={path}`,
    raw: `${page}/raw?${at}&path={path}`,
  };
}

/** The code reads, each named and shaped as lib/api.ts's (which they replace at the switch). */
export function codeReads(d: CodeReadDeps) {
  return {
    /** Commits from `ref` (HEAD when absent), newest first; an empty repository has none. */
    commits: async (
      r: string,
      q: {
        ref?: string | undefined;
        limit?: number | undefined;
        after?: string | undefined;
      } = {},
    ) => {
      try {
        return await json(
          d,
          r,
          "log",
          given({ ref: q.ref, limit: q.limit ?? 50, after: q.after }),
        );
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          q.ref === undefined &&
          e.message === "repository is empty"
        )
          return [];
        throw e;
      }
    },
    commit: (r: string, oid: string, q?: { hl?: 1 }) =>
      json(d, r, "commit", { oid, ...(q?.hl === 1 ? { hl: true } : {}) }),
    history: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        limit?: number | undefined;
        cursor?: string | undefined;
      },
    ) => {
      const h = await json(
        d,
        r,
        "history",
        given({
          ref: q.ref,
          path: q.path,
          limit: q.limit ?? 50,
          cursor: q.cursor,
        }),
      );
      return { commits: h.commits, next: h.next };
    },
    tree: (
      r: string,
      q: {
        ref?: string | undefined;
        path?: string | undefined;
        limit?: number | undefined;
      },
    ) =>
      json(
        d,
        r,
        "tree",
        given({
          ref: q.ref,
          path: q.path ?? "",
          limit: Math.min(q.limit ?? TREE_MAX, TREE_MAX),
        }),
      ),
    /** The directory's README, or null when it has none. */
    readme: async (
      r: string,
      q: { ref?: string | undefined; path?: string | undefined },
    ) => {
      try {
        return await json(
          d,
          r,
          "readme",
          given({
            ref: q.ref,
            path: q.path ?? "",
            file: true,
            // The links name the ref as asked: the Repo DO resolves it the same way for both.
            links: readmeLinks(r, q.ref ?? "HEAD"),
          }),
        );
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          /README/.test(e.message)
        )
          return null;
        throw e;
      }
    },
    /** A file, inline up to INLINE bytes (web never holds more than INLINE + 1 of it). */
    blob: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ): Promise<BlobOut> => {
      const s = await stream(
        d,
        r,
        "blob",
        given({ ref: q.ref, path: q.path, head: INLINE + 1 }),
      );
      if (s.body === null)
        throw new ApiError(502, "code blob answered no body");
      const { head, size } = await readCapped(s.body, s.size, INLINE);
      return blobOut(q.path, s.oid, head, size);
    },
    /**
     * A file's raw bytes, streamed, as nothing that can run (shape.ts rawHeaders). Its route answers
     * these bytes and nothing else: it never sets, refreshes or drops a cookie, and never redirects
     * into the app (plat-d1), whatever the middleware does for pages.
     */
    raw: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ): Promise<Response> => {
      const s = await stream(d, r, "blob", given({ ref: q.ref, path: q.path }));
      if (s.body === null)
        throw new ApiError(502, "code blob answered no body");
      return rawResponse(s.body, q.path, s.oid, d.session);
    },
    highlight: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ) => {
      const h = await json(
        d,
        r,
        "highlight",
        given({ ref: q.ref, path: q.path }),
      );
      return {
        ref: h.ref,
        path: q.path,
        oid: h.oid,
        language: h.language,
        lines: h.lines,
      };
    },
    compare: (
      r: string,
      q: { base: string; head: string; page?: number; hl?: 1 },
    ) =>
      json(
        d,
        r,
        "compare",
        given({
          base: q.base,
          head: q.head,
          page: q.page,
          perPage: 250,
          hl: q.hl === 1 ? true : undefined,
        }),
      ),
    /** Blame, each commit with the account its author's email names (the directory, one batch). */
    blame: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        ranges?: [number, number][] | null;
      },
    ) => {
      const out = await json(
        d,
        r,
        "blame",
        given({ ref: q.ref, path: q.path, ranges: q.ranges }),
      );
      const person = await people(
        d,
        Object.values(out.commits).map((x) => x.author.email),
      );
      const commits = Object.fromEntries(
        Object.entries(out.commits).map(([oid, x]) => [
          oid,
          { ...x, account: person(x.author.email) },
        ]),
      );
      return { ...out, commits };
    },
    /** A page of branches: each with protection, its tip author's account and its open pull request. */
    branches: async (
      r: string,
      q: { page?: number; per_page?: number } = {},
    ) => {
      const out = await json(
        d,
        r,
        "branches",
        given({ page: q.page ?? 1, perPage: q.per_page ?? 30 }),
      );
      const [pulls, person] = await Promise.all([
        out.total > 1 && out.branches.length > 0
          ? d.joins.pullsForHeads(out.branches.map((b) => b.name))
          : Promise.resolve([]),
        people(
          d,
          out.branches.map((b) => b.author.email),
        ),
      ]);
      const byHead = new Map<
        string,
        { number: number; title: string; state: string; draft: boolean }
      >();
      for (const p of pulls)
        if (!byHead.has(p.head))
          byHead.set(p.head, {
            number: p.number,
            title: p.title,
            state: p.state,
            draft: p.draft,
          });
      return {
        default: out.default,
        total: out.total,
        page: out.page,
        perPage: out.perPage,
        branches: out.branches.map((x) => ({
          ...x,
          default: x.name === out.default,
          account: person(x.author.email),
          pull: byHead.get(x.name) ?? null,
        })),
      };
    },
    /** A page of tags, newest commit first, each with its published release. */
    tags: async (r: string, q: { page?: number; per_page?: number } = {}) => {
      const out: CodeBranches = await json(
        d,
        r,
        "tags",
        given({ page: q.page ?? 1, perPage: q.per_page ?? 30 }),
      );
      const tagOf = (x: { name: string }) =>
        x.name.replace(/^refs\/tags\//, "");
      const rel = new Map(
        out.branches.length > 0
          ? (await d.joins.releasesForTags(out.branches.map(tagOf))).map(
              (x) => [x.tag, x],
            )
          : [],
      );
      return {
        total: out.total,
        page: out.page,
        perPage: out.perPage,
        tags: out.branches.map((x) => {
          const name = tagOf(x);
          const release = rel.get(name);
          return {
            name,
            oid: x.oid,
            author: x.author,
            committedAt: x.committedAt,
            release:
              release !== undefined
                ? {
                    id: release.id,
                    name: release.name,
                    prerelease: release.prerelease,
                  }
                : null,
          };
        }),
      };
    },
    /** A download of the tree at `ref`: GET streams it, HEAD answers its headers. */
    archive: async (
      r: string,
      ref: string,
      format: "zip" | "tar.gz",
      method: "GET" | "HEAD" = "GET",
    ): Promise<Response> => {
      const s = await stream(d, r, "archive", {
        ref,
        format,
        ...(method === "HEAD" ? { head: true } : {}),
      });
      // `<owner>-<name>-<ref>`, or `<name>-<ref>` for an acceptance repository: the gateway's name.
      const file = `${r.replace("/", "-")}-${shortRef(s.ref ?? ref, s.oid)}`;
      const headers: Record<string, string> = {
        "content-type":
          format === "zip" ? "application/zip" : "application/x-gzip",
        "content-disposition": `attachment; filename=${file}.${format}`,
        etag: `"${s.oid}.${format}"`,
      };
      if (s.size !== null) headers["content-length"] = String(s.size);
      return new Response(
        method === "HEAD" || s.body === null ? null : asBody(s.body),
        { headers },
      );
    },
  };
}

export type CodeReads = ReturnType<typeof codeReads>;
