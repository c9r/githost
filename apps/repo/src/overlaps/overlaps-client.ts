// The overlaps aspect's typed client (backend-client): one function per question GET /overlaps
// answers, each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Overlaps from "./overlaps.ts";

/** `GET /overlaps?ref=` (optionally `&path=`): other open work on the ref's paths. */
async function overlapsOfRef(
  access: CollabAccess,
  repoId: number,
  ref: string,
  path?: string,
): Promise<Overlaps.Page> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/overlaps" + query({ ref, path: path ?? null }),
    )
  ).json<Overlaps.Page>();
}

/** `GET /overlaps?path=`: every open branch and pull request changing `path`. */
async function overlapsOnPath(
  access: CollabAccess,
  repoId: number,
  path: string,
): Promise<Overlaps.Page> {
  return (
    await callRepo(access, repoId, "GET", "/overlaps" + query({ path }))
  ).json<Overlaps.Page>();
}

/** `GET /overlaps?pull=`: the pull page's "also changing these files". */
async function overlapsOfPull(
  access: CollabAccess,
  repoId: number,
  pull: number,
): Promise<Overlaps.Groups> {
  return (
    await callRepo(access, repoId, "GET", "/overlaps" + query({ pull }))
  ).json<Overlaps.Groups>();
}

export { overlapsOfRef, overlapsOnPath, overlapsOfPull };
