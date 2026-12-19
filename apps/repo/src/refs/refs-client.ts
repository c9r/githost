// The refs aspect's typed client (backend-client): `GET /refs` on the repository's object
// `r<repoId>`, a page of refs under a prefix, by name. The caller passes the seal it acts with,
// or none for an anonymous read; contents:read is the object's to check.
import type {
  ReadableStream,
  RequestInit,
  Response,
} from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { queryString as query, skipOf } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "./refs.ts";

/** `GET /refs?prefix=&after=&limit=`: refs under `prefix`, by name, from after `after`. */
async function listRefs(
  access: CollabAccess,
  repoId: number,
  q: Refs.ListQuery,
): Promise<Repo.Page<Refs.Val>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/refs" +
        query({
          prefix: q.prefix,
          after: q.after === "" ? null : q.after,
          order: q.descending === true ? "desc" : null,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Repo.Page<Refs.Val>>();
}

/**
 * `GET /refs?order=recent&prefix=&limit=`: the refs a picker offers, the default branch first and
 * then the latest pushed. One page: `next` only says there are more.
 */
async function recentRefs(
  access: CollabAccess,
  repoId: number,
  q: { readonly prefix: string; readonly limit: number },
): Promise<Repo.Page<Refs.Val>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/refs" + query({ order: "recent", prefix: q.prefix, limit: q.limit }),
    )
  ).json<Repo.Page<Refs.Val>>();
}

/**
 * `GET /refs?leads=`: the branches and tags whose name `path` starts with, whole segments only: how
 * `docs/folding/README.md` is told to be README.md on docs/folding. One call, however many refs.
 */
async function refsLeading(
  access: CollabAccess,
  repoId: number,
  path: string,
): Promise<readonly Refs.Val[]> {
  const page = await (
    await callRepo(access, repoId, "GET", "/refs" + query({ leads: path }))
  ).json<Repo.Page<Refs.Val>>();
  return page.items;
}

/**
 * `POST /refs/kept/expire`: an administrator's expiry of the repository's kept tips kept at or
 * before `before` (ms; now when undefined). `access` carries api's `kept-expire` seal, made once
 * auth has said the caller is a site administrator.
 */
async function expireKept(
  access: CollabAccess,
  repoId: number,
  before?: number,
): Promise<Refs.KeptExpired> {
  return (
    await callRepo(access, repoId, "POST", "/refs/kept/expire", { before })
  ).json<Refs.KeptExpired>();
}

/** `GET /refs/branches?page=&per_page=&protected=`: a page of GitHub's branch list, with the total. */
async function listBranches(
  access: CollabAccess,
  repoId: number,
  q: Refs.BranchQuery,
): Promise<Refs.BranchPage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/refs/branches" +
        query({
          page: q.page,
          per_page: q.perPage,
          protected: q.protected === null ? null : String(q.protected),
        }),
    )
  ).json<Refs.BranchPage>();
}

/** `GET /refs/branches?name=`: one branch; 404 "Branch not found" when there's none. */
async function getBranch(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Refs.Branch> {
  return (
    await callRepo(access, repoId, "GET", "/refs/branches" + query({ name }))
  ).json<Refs.Branch>();
}

/** `GET /refs/counts`: how many branches and tags the repository has (contents:read). */
async function refCounts(
  access: CollabAccess,
  repoId: number,
): Promise<Refs.Counts> {
  return (
    await callRepo(access, repoId, "GET", "/refs/counts")
  ).json<Refs.Counts>();
}

/** `GET /log?after=&limit=`: up to `limit` ref updates after seq `after`, oldest first. */
async function logAfter(
  access: CollabAccess,
  repoId: number,
  q: {
    readonly after: number;
    readonly limit: number;
    readonly skip?: number | undefined;
  },
): Promise<Repo.Page<Repo.RefUpdate>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/log" + query({ after: q.after, limit: q.limit, skip: skipOf(q) }),
    )
  ).json<Repo.Page<Repo.RefUpdate>>();
}

/**
 * `GET /log?before=&limit=`: up to `limit` ref updates before seq `before` (from the newest when
 * undefined), newest first, or one ref's with `ref`, or branches' and tags' with `work`. A page's `next` is the `before` of the next.
 */
async function logBefore(
  access: CollabAccess,
  repoId: number,
  q: LogBeforeParams,
): Promise<Repo.Page<Repo.RefUpdate>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/log" +
        query({
          before: q.before ?? null,
          limit: q.limit,
          skip: skipOf(q),
          ref: q.ref ?? null,
          work: q.work === true ? "true" : null,
        }),
    )
  ).json<Repo.Page<Repo.RefUpdate>>();
}

/**
 * `GET /refs/kept?ref=&before=&limit=`: kept tips (each the tip a force push or deletion replaced,
 * kept for the restore window), newest first; one ref's with `ref`. A page's `next` is the `before`
 * of the next.
 */
async function listKept(
  access: CollabAccess,
  repoId: number,
  q: KeptParams,
): Promise<Repo.Page<Refs.KeptVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/refs/kept" +
        query({
          ref: q.ref ?? null,
          before: q.before ?? null,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Repo.Page<Refs.KeptVal>>();
}

/** `GET /refs/kept/removed`: who removed kept tips before they expired, newest first (writers). */
async function listKeptRemovals(
  access: CollabAccess,
  repoId: number,
  q: DeletedParams,
): Promise<Repo.Page<Refs.KeptRemoval>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/refs/kept/removed" +
        query({ before: q.before ?? null, limit: q.limit }),
    )
  ).json<Repo.Page<Refs.KeptRemoval>>();
}

/**
 * `GET /refs/kept?deleted=1`: each deleted ref's latest kept tip, newest first, where the ref
 * hasn't been made again: the branches page's "Deleted branches".
 */
async function listDeleted(
  access: CollabAccess,
  repoId: number,
  q: DeletedParams,
): Promise<Repo.Page<Refs.KeptVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/refs/kept" +
        query({
          deleted: 1,
          before: q.before ?? null,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Repo.Page<Refs.KeptVal>>();
}

/**
 * `POST /refs/kept/:seq/restore`: put kept tip `seq` back at its ref (replacing what's there), or at
 * `restore.ref`, a new ref. A ref update like a push's: attributed in the log, checked against
 * protection and the caller's paths. 403 for a caller who may not push it, 404 for a tip that
 * expired, 409 when the ref moved meanwhile, 422 when `ref` exists.
 */
async function restoreKept(
  access: CollabAccess,
  repoId: number,
  seq: number,
  restore: Refs.KeptRestore,
): Promise<Refs.KeptRestored> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/refs/kept/" + String(seq) + "/restore",
      restore,
    )
  ).json<Refs.KeptRestored>();
}

/**
 * `DELETE /refs?ref=`: delete `ref` (a full name), checked as a push of its deletion. Its tip is
 * kept, so restoreKept undoes it. 403 for a caller who may not, 422 for the default branch or a ref
 * that doesn't exist, 409 when it moved meanwhile.
 */
async function deleteRef(
  access: CollabAccess,
  repoId: number,
  ref: string,
): Promise<Refs.Deleted> {
  return (
    await callRepo(access, repoId, "DELETE", "/refs" + query({ ref }))
  ).json<Refs.Deleted>();
}

/**
 * `DELETE /refs/kept/:seq?name=`, or `DELETE /refs/kept` for every one: kept tips removed for good, by
 * an administrator of the repository (403 otherwise); 404 for one that isn't kept, or whose whole
 * name isn't `name`. Their bytes go when reclaim next rewrites the packs, which is due at once.
 */
async function removeKept(
  access: CollabAccess,
  repoId: number,
  which: { readonly seq: number; readonly name: string } | "all",
): Promise<Refs.KeptRemoved> {
  return await (
    await callRepo(
      access,
      repoId,
      "DELETE",
      which === "all"
        ? "/refs/kept"
        : "/refs/kept/" + String(which.seq) + query({ name: which.name }),
    )
  ).json<Refs.KeptRemoved>();
}

/** listKept's page: one ref's (`ref`), below seq `before` (a previous page's `next`), its size. */
interface KeptParams {
  readonly ref?: string | undefined;
  readonly before?: number | undefined;
  readonly limit: number;
  readonly skip?: number | undefined;
}

/** listDeleted's page: below seq `before` (a previous page's `next`), its size. */
interface DeletedParams {
  readonly before?: number | undefined;
  readonly limit: number;
  readonly skip?: number | undefined;
}

/** logBefore's page: a seq to continue below (a previous page's `next`), its size, one ref's only. */
interface LogBeforeParams {
  readonly before?: number | undefined;
  readonly limit: number;
  readonly skip?: number | undefined;
  readonly ref?: string | undefined;
  /** Branches and tags only. */
  readonly work?: boolean | undefined;
}

/** RepoDomain as a streamed answer needs it: a real Response, its body piped on. */
interface StreamAccess {
  readonly RepoDomain: {
    getByName(name: string): {
      fetch(input: string, init?: RequestInit): Promise<Response>;
    };
  };
  readonly token: string;
}

/**
 * `GET /log?format=acceptance` (api's `acceptance` claim): the whole log as the acceptance
 * interface's JSON array of Refs.AcceptanceLogEntry, streamed. One call whatever its size: the
 * caller pipes the body through.
 */
async function acceptanceLog(
  access: StreamAccess,
  repoId: number,
): Promise<ReadableStream<Uint8Array>> {
  const response = await access.RepoDomain.getByName(
    "r" + String(repoId),
  ).fetch("https://repo.local/log" + query({ format: "acceptance" }), {
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  if (response.body === null)
    throw new Error("the acceptance log answered with no body");
  return response.body;
}

/**
 * A branch's tip, or undefined when there's no such branch: one call. The page from the branch's
 * full name holds it first when it exists, since no other name under that prefix sorts before it.
 */
async function branchTip(
  access: CollabAccess,
  repoId: number,
  branch: string,
): Promise<Repo.Oid | undefined> {
  const name = "refs/heads/" + branch;
  const page = await listRefs(access, repoId, {
    prefix: name,
    after: "",
    limit: 1,
  });
  const first = page.items[0];
  return first !== undefined && first.name === name ? first.oid : undefined;
}

export type { DeletedParams, KeptParams, LogBeforeParams, StreamAccess };
export {
  getBranch,
  listBranches,
  acceptanceLog,
  branchTip,
  deleteRef,
  expireKept,
  listDeleted,
  listKept,
  listKeptRemovals,
  listRefs as list,
  recentRefs as recent,
  refsLeading as leading,
  logAfter,
  logBefore,
  refCounts as counts,
  removeKept,
  restoreKept,
};
