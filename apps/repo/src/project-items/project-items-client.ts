// The project-items aspect's typed client (backend-client): one function per route in
// project-items-routes.ts, each one call to the repository's object `r<repoId>`. Only a Project
// calls it, with repo's own claim S(repo, project-items) on the person's seal.
import type { DomainStub } from "@githost/lib/domain-fetch";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as Issues from "../issues/issues.ts";
import type * as ProjectItemsSql from "./project-items-sql.ts";

interface ProjectItemsAccess {
  readonly RepoDomain: { getByName(name: string): DomainStub };
  /** S(repo, project-items), on the person's seal where there's one. */
  readonly token: string;
}

/** `POST /project-items/:n`: the issue as the person reads it, its membership recorded. */
async function join(
  access: ProjectItemsAccess,
  repoId: number,
  number: number,
  m: ProjectItemsSql.Membership,
): Promise<Issues.Val> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/" + String(number),
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(m),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res.json<Issues.Val>();
}

/** `DELETE /project-items/:n/:projectId`: the membership ends. */
async function leave(
  access: ProjectItemsAccess,
  repoId: number,
  number: number,
  projectId: number,
): Promise<void> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/" +
      String(number) +
      "/" +
      String(projectId),
    { method: "DELETE", headers: formatAuthorization(access.token) },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  await res.text();
}

export type { ProjectItemsAccess as Access };
export { join, leave };
