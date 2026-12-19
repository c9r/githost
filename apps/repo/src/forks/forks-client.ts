// The forks aspect's typed clients (backend-client): the parent's list (one call to `r<repoId>`,
// on issues-client.ts's callRepo), and RepoService's create (one call to RepoService). A non-2xx
// answer is thrown as the HttpError it carries.
import {
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { queryString as query, skipOf } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Forks from "./forks.ts";

/**
 * `GET /forks`: the direct forks the caller may see (public, or its own), newest first. `cursor`:
 * the last page's `next` (keyset on created_at and repo id), or null for the first page.
 */
async function listForks(
  access: CollabAccess,
  repoId: number,
  page: {
    readonly perPage: number;
    readonly cursor: string | null;
    readonly skip?: number | undefined;
  },
): Promise<Forks.List> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/forks" +
        query({
          per_page: page.perPage,
          cursor: page.cursor,
          skip: skipOf(page),
        }),
    )
  ).json<Forks.List>();
}

/**
 * `POST /forks/merge-upstream` in fork `repoId`: bring `branch` up to its parent's (GitHub's
 * merge-upstream). {mergeType: "none" | "fast-forward", branch, parentId}; 409 diverged, 422 not a
 * fork or no such branch upstream, 404 no such branch here.
 */
async function mergeUpstream(
  access: CollabAccess,
  repoId: number,
  branch: string,
): Promise<Forks.MergedUpstream> {
  return (
    await callRepo(access, repoId, "POST", "/forks/merge-upstream", { branch })
  ).json<Forks.MergedUpstream>();
}

/**
 * `GET /forks/upstream` in fork `repoId`: how far `branch` is ahead of and behind its parent's;
 * `counts` null where the caller can't read the parent, or there's nothing to compare. 422 not a fork.
 */
async function upstreamStanding(
  access: CollabAccess,
  repoId: number,
  branch: string,
): Promise<Forks.Standing> {
  return (
    await callRepo(access, repoId, "GET", "/forks/upstream" + query({ branch }))
  ).json<Forks.Standing>();
}

/** RepoService and the front's `create` claim on the caller's seal. */
interface ForksServiceAccess {
  readonly RepoService: DomainStub;
  readonly token: string;
}

/**
 * RepoService `POST /forks`: fork `body.parent` into `body.owner` as `body.name`. 202 with the new
 * repository, with its parent's visibility (its refs past the first 1000 still copying). 422 name
 * taken, 403 another's account or over the limit, 404 no such owner or parent (or one the
 * caller can't read), 409 the parent has too many packs until its next repack (retry).
 */
async function createFork(
  access: ForksServiceAccess,
  body: Forks.CreateBody,
): Promise<Forks.Created> {
  const response = await fetchDomain(access.RepoService, "https://repo/forks", {
    method: "POST",
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Forks.Created>();
}

export type { ForksServiceAccess };
export { createFork, listForks, mergeUpstream, upstreamStanding };
