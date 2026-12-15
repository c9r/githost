// The two repo routes the acceptance interface calls that apps/repo has no typed client for yet
// (backend-client: one function per route, each one subrequest, a non-2xx answer thrown as the
// HttpError it carries). Each mirrors the route's table entry:
// - RepoService `POST /repos` (apps/repo/src/repo/repo-routes.ts REPO_SERVICE_ROUTES), which takes
//   S(api, acceptance) for any owner: 201 `{repoId, name, owner}`;
// - RepoDomain `GET /log?after=&limit=` (REPO_ROUTES), which takes S(api, acceptance): a page of
//   the ref log, oldest first after `after`.
// When repo exports clients for these, this file goes and the ops call those.
import { fetchDomain, type DomainStub } from "@githost/lib/domain-fetch";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { callRepo } from "@githost/repo/issues-client";
import type * as Repo from "@githost/repo/repo";

/** RepoService and the claim its route takes. */
interface RepoServiceAccess {
  readonly RepoService: DomainStub;
  readonly token: string;
}

/** RepoDomain and the claim its route takes. */
interface RepoDomainAccess {
  readonly RepoDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

/** `POST /repos`'s body (repo's RepoCreate on the wire). */
interface RepoCreateBody {
  readonly owner: { readonly id: number };
  readonly name: string;
  readonly visibility: Repo.Visibility;
}

/** `POST /repos`'s answer (repo-service.ts Created). */
interface RepoCreated {
  readonly repoId: number;
  readonly name: string;
  readonly owner: { readonly id: number };
}

/** `POST /repos`: a new repository. 422 name taken, 409 a deleted one holds it, 404 no such owner. */
async function createRepo(
  access: RepoServiceAccess,
  body: RepoCreateBody,
): Promise<RepoCreated> {
  const response = await fetchDomain(access.RepoService, "https://repo/repos", {
    method: "POST",
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<RepoCreated>();
}

/** `GET /log?after=&limit=`: up to `limit` ref updates after seq `after`, oldest first. */
async function logAfter(
  access: RepoDomainAccess,
  repoId: number,
  after: number,
  limit: number,
): Promise<Repo.Page<Repo.RefUpdate>> {
  return await (
    await callRepo(
      access,
      repoId,
      "GET",
      "/log?after=" + String(after) + "&limit=" + String(limit),
    )
  ).json<Repo.Page<Repo.RefUpdate>>();
}

export type { RepoCreateBody, RepoCreated };
export { createRepo, logAfter };
