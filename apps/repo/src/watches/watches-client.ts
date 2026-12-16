// The watches aspect's typed client (backend-client): one function per route in watches-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo. A watch is always the caller's own.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Watches from "./watches.ts";

type VersionSummary = {
  readonly version: number;
  readonly actor: number | undefined;
  readonly reason: string;
  readonly at: number;
  readonly bytes: number;
};

/** `GET /watches`. */
async function listWatches(
  access: CollabAccess,
  repoId: number,
): Promise<Watches.Page> {
  return (
    await callRepo(access, repoId, "GET", "/watches")
  ).json<Watches.Page>();
}

/** `GET /watches/:watchId`. */
async function readWatch(
  access: CollabAccess,
  repoId: number,
  watchId: string,
): Promise<Watches.Val> {
  return (
    await callRepo(access, repoId, "GET", "/watches/" + seg(watchId))
  ).json<Watches.Val>();
}

/** `PUT /watches/:watchId`: `ref` a branch or full ref, null the default branch. */
async function putWatch(
  access: CollabAccess,
  repoId: number,
  watchId: string,
  def: { readonly ref: string | null; readonly paths: readonly string[] },
): Promise<Watches.PutAnswer> {
  return (
    await callRepo(access, repoId, "PUT", "/watches/" + seg(watchId), def)
  ).json<Watches.PutAnswer>();
}

/** `PUT /watches/:watchId/once`: told once when `thing` is done, or answered now if it is. */
async function putOnce(
  access: CollabAccess,
  repoId: number,
  watchId: string,
  ask: { readonly thing: Watches.Thing; readonly why: string },
): Promise<Watches.OnceAnswer> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      "/watches/" + seg(watchId) + "/once",
      ask,
    )
  ).json<Watches.OnceAnswer>();
}

/** `DELETE /watches/:watchId`. */
async function deleteWatch(
  access: CollabAccess,
  repoId: number,
  watchId: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/watches/" + seg(watchId));
}

/** `GET /watches/:watchId/versions`. */
async function watchVersions(
  access: CollabAccess,
  repoId: number,
  watchId: string,
  page: {
    readonly before?: number | undefined;
    readonly limit?: number | undefined;
  } = {},
): Promise<VersionSummary[]> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/watches/" +
        seg(watchId) +
        "/versions" +
        query({ before: page.before ?? null, limit: page.limit ?? null }),
    )
  ).json<VersionSummary[]>();
}

/** `POST /watches/:watchId/versions/restore`. */
async function restoreWatch(
  access: CollabAccess,
  repoId: number,
  watchId: string,
  version: number,
): Promise<Watches.PutAnswer> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/watches/" + seg(watchId) + "/versions/restore",
      { version },
    )
  ).json<Watches.PutAnswer>();
}

export {
  listWatches,
  readWatch,
  putWatch,
  putOnce,
  deleteWatch,
  watchVersions,
  restoreWatch,
};
