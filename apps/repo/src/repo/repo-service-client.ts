// RepoService's typed client (backend-client): the service routes no repository's object answers
// until it exists. One function per route, each one subrequest; a non-2xx answer is thrown as the
// HttpError it carries.
import {
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as Repo from "./repo.ts";

/** RepoService and the claim its route takes. */
interface RepoServiceAccess {
  readonly RepoService: DomainStub;
  readonly token: string;
}

/**
 * `POST /repos`: a new repository. S(api|mcp|web, create) on the caller's seal for its own
 * account, or S(api, acceptance) or S(api, admin) for any owner. 422 a name taken or invalid, 409 a deleted
 * repository holds the name (`restorable_until`), 403 another's account or over the limit, 404 no
 * such owner.
 */
async function createRepo(
  access: RepoServiceAccess,
  body: Repo.CreateBody,
): Promise<Repo.Created> {
  const response = await fetchDomain(access.RepoService, "https://repo/repos", {
    method: "POST",
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Repo.Created>();
}

type Created = Repo.Created;
type CreateBody = Repo.CreateBody;

export type { Created, CreateBody, RepoServiceAccess };
export { createRepo };
