// The project-items aspect's typed client (backend-client): one function per route in
// project-items-routes.ts, each one call to the repository's object `r<repoId>`. Only a Project
// calls join, status and leave, with repo's own claim S(repo, project-items) on the person's seal;
// GraphQL's `projectItems` calls list, on the caller's own.
import type { DomainStub } from "@githost/lib/domain-fetch";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as Projects from "../projects/projects.ts";
import {
  PROJECTS_OF_MAX,
  type ItemStatus,
  type Listed,
  type ListedPage,
  type Membership,
  type ProjectHolding,
} from "./project-items.ts";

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
  m: Membership,
): Promise<Projects.JoinAnswer> {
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
  return res.json<Projects.JoinAnswer>();
}

/** `POST /project-items/batch`: up to MAX_BATCH_ADD issues read as the person reads them, joined. */
async function joinMany(
  access: ProjectItemsAccess,
  repoId: number,
  b: Projects.BatchJoin,
): Promise<Projects.BatchJoinAnswer> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/batch",
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(b),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res.json<Projects.BatchJoinAnswer>();
}

/** `PUT /project-items/:n/:projectId`: the item's Status now. */
async function status(
  access: ProjectItemsAccess,
  repoId: number,
  number: number,
  m: {
    readonly projectId: number;
    readonly itemId: number;
    readonly status: ItemStatus;
  },
): Promise<void> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/" +
      String(number) +
      "/" +
      String(m.projectId),
    {
      method: "PUT",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ itemId: m.itemId, status: m.status }),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  await res.text();
}

/** `PUT /project-items/restored/:projectId`: a restored Project's items in the repository, on S(repo, project-restored). */
async function restored(
  access: ProjectItemsAccess,
  repoId: number,
  projectId: number,
  told: {
    readonly items: readonly {
      readonly number: number;
      readonly itemId: number;
      readonly status: ProjectItemsSql.ItemStatus;
    }[];
    readonly folder: string | null;
    /** Whether one of its auto-adds that's on takes from this repository. */
    readonly autoAdd: boolean;
  },
): Promise<void> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/restored/" + String(projectId),
    {
      method: "PUT",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(told),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  await res.text();
}

/** `GET /project-items/:n`: a page of the Projects it's an item of, as the caller may read it. */
async function list(
  access: {
    readonly RepoDomain: { getByName(name: string): DomainStub };
    readonly token: string | undefined;
  },
  repoId: number,
  number: number,
  q: { readonly first: number; readonly after: number },
): Promise<ListedPage> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/" +
      String(number) +
      "?first=" +
      String(q.first) +
      "&after=" +
      String(q.after),
    { method: "GET", headers: formatAuthorization(access.token) },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res.json<ListedPage>();
}

/** `GET /project-items/projects`: which Projects the issues `numbers` (≤ 20) are items of, most first. */
async function projectsOf(
  access: {
    readonly RepoDomain: { getByName(name: string): DomainStub };
    readonly token: string | undefined;
  },
  repoId: number,
  numbers: readonly number[],
): Promise<readonly ProjectHolding[]> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/projects?numbers=" + numbers.join(","),
    { method: "GET", headers: formatAuthorization(access.token) },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return (await res.json<{ projects: readonly ProjectHolding[] }>()).projects;
}

/** `PUT` (a folder `path`) or `DELETE` (null) `/project-items/folders/:projectId`. */
async function folder(
  access: ProjectItemsAccess,
  repoId: number,
  projectId: number,
  path: string | null,
): Promise<void> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/folders/" + String(projectId),
    path === null
      ? { method: "DELETE", headers: formatAuthorization(access.token) }
      : {
          method: "PUT",
          headers: {
            ...formatAuthorization(access.token),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ path }),
        },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  await res.text();
}

/** `POST /project-items/folders/:projectId/writes`: may the person write a folder-Project's items? */
async function writes(
  access: ProjectItemsAccess,
  repoId: number,
  projectId: number,
): Promise<void> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/folders/" + String(projectId) + "/writes",
    { method: "POST", headers: formatAuthorization(access.token) },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  await res.text();
}

/** `PUT` (on) or `DELETE` `/project-items/auto/:projectId`: the Project adds from here by itself. */
async function autoAdd(
  access: ProjectItemsAccess,
  repoId: number,
  projectId: number,
  on: boolean,
): Promise<void> {
  const res = await fetchDomain(
    access.RepoDomain.getByName("r" + String(repoId)),
    "https://repo.local/project-items/auto/" + String(projectId),
    {
      method: on ? "PUT" : "DELETE",
      headers: formatAuthorization(access.token),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  await res.text();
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

export type {
  ProjectItemsAccess as Access,
  Listed,
  ListedPage,
  ProjectHolding,
};
export {
  PROJECTS_OF_MAX,
  autoAdd,
  folder,
  join,
  joinMany,
  leave,
  list,
  projectsOf,
  restored,
  status,
  writes,
};
