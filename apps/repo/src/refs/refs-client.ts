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
import { queryString as query } from "../client-url.ts";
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
          limit: q.limit,
        }),
    )
  ).json<Repo.Page<Refs.Val>>();
}

/** `GET /log?after=&limit=`: up to `limit` ref updates after seq `after`, oldest first. */
async function logAfter(
  access: CollabAccess,
  repoId: number,
  after: number,
  limit: number,
): Promise<Repo.Page<Repo.RefUpdate>> {
  return (
    await callRepo(access, repoId, "GET", "/log" + query({ after, limit }))
  ).json<Repo.Page<Repo.RefUpdate>>();
}

/**
 * `GET /log?before=&limit=`: up to `limit` ref updates before seq `before` (from the newest when
 * undefined), newest first, or one ref's with `ref`. A page's `next` is the `before` of the next.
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
        query({ before: q.before ?? null, limit: q.limit, ref: q.ref ?? null }),
    )
  ).json<Repo.Page<Repo.RefUpdate>>();
}

/** logBefore's page: a seq to continue below (a previous page's `next`), its size, one ref's only. */
interface LogBeforeParams {
  readonly before?: number | undefined;
  readonly limit: number;
  readonly ref?: string | undefined;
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

export type { LogBeforeParams, StreamAccess };
export { acceptanceLog, branchTip, listRefs as list, logAfter, logBefore };
