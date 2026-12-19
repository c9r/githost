// The deployments aspect's routes, within the repository's object `r<repoId>`: GitHub's deployments,
// their statuses, and environments. An environment's name travels as one path segment, its slashes
// encoded (`staging%2Feu`).
//
// Bounds: each route makes can()'s one Tenant call; a create naming a commit by an id no branch is at
// one more, the engine's reach of it.
import {
  anonymous,
  job,
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const callers = [principal, job, COLLAB];

/** Who may ask a read: anyone, signed out too; can() decides, and a private repository 404s. */
const readers = [anonymous, principal, job, COLLAB];

const DEPLOYMENTS_ROUTES: readonly Route[] = [
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments",
    accepts: readers,
    subrequests: 1,
    summary:
      "`?sha=&ref=&task=&environment=&before=<id>&limit=<1..100>&skip=`: deployments newest first by id, {items: Deployments.Val[], next} (deployments:read).",
  },
  {
    aspect: "deployments",
    method: "POST",
    path: "/deployments",
    accepts: callers,
    subrequests: 2,
    summary:
      "Deployments.Create → 201 Deployments.Val (deployments:write): the commit its ref names (a commit's id no branch is at, the engine's reach, 1), to its environment, made when new. 422 a ref naming no commit here; 409 a required context not passing.",
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments/:deploymentId(\\d+)",
    accepts: readers,
    subrequests: 1,
    summary: "A deployment (deployments:read). 404 when there's none.",
  },
  {
    aspect: "deployments",
    method: "DELETE",
    path: "/deployments/:deploymentId(\\d+)",
    accepts: callers,
    subrequests: 1,
    summary:
      "Delete a deployment and its statuses (deployments:write): 204. 422 for an active one that isn't its environment's only deployment.",
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments/:deploymentId(\\d+)/statuses",
    accepts: readers,
    subrequests: 1,
    summary:
      "`?before=<id>&limit=&skip=`: a deployment's statuses newest first, {items, next} (deployments:read).",
  },
  {
    aspect: "deployments",
    method: "POST",
    path: "/deployments/:deploymentId(\\d+)/statuses",
    accepts: callers,
    subrequests: 1,
    summary:
      "Deployments.StatusCreate → 201 StatusVal (deployments:write); a success marks earlier ones in its environment inactive unless autoInactive is false. 422 past 1,000 a deployment.",
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments/:deploymentId(\\d+)/statuses/:statusId(\\d+)",
    accepts: readers,
    subrequests: 1,
    summary: "A deployment status (deployments:read). 404 when there's none.",
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/environments",
    accepts: readers,
    subrequests: 1,
    summary:
      "`?limit=&skip=`: environments by name, {items: EnvironmentVal[], total} (deployments:read).",
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/environments/:name",
    accepts: readers,
    subrequests: 1,
    summary:
      "An environment, its name one encoded segment (deployments:read). 404 when there's none.",
  },
  {
    aspect: "deployments",
    method: "PUT",
    path: "/environments/:name",
    accepts: callers,
    subrequests: 1,
    summary:
      "{rules: string[]} → EnvironmentVal, made or touched (members:admin). 422 for a protection rule asked for: none is enforced yet.",
  },
  {
    aspect: "deployments",
    method: "DELETE",
    path: "/environments/:name",
    accepts: callers,
    subrequests: 1,
    summary:
      "Delete an environment (members:admin): 204; its deployments stay. 404 when there's none.",
  },
];

export { DEPLOYMENTS_ROUTES };
