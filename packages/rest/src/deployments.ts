// Deployments, their statuses and environments (docs/api/repositories.md "Deployments"): GitHub's
// `/repos/:owner/:repo/deployments…` and `/environments…`. The Repo object holds them and decides
// who may (deployments:read, deployments:write; an environment's PUT and DELETE, an administrator);
// rest resolves the names and shapes Repo's values as GitHub's.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import {
  deploymentShape,
  deploymentStatusShape,
  environmentShape,
} from "@githost/github-shapes/deployments";
import type { Shaping } from "@githost/github-shapes/people";
import type { Account } from "@githost/github-shapes/users";
import {
  createDeployment as createDeploymentAt,
  createStatus as createStatusAt,
  deleteDeployment as deleteDeploymentAt,
  deleteEnvironment as deleteEnvironmentAt,
  getDeployment as getDeploymentAt,
  getEnvironment as getEnvironmentAt,
  getStatus as getStatusAt,
  listDeployments as listDeploymentsAt,
  listEnvironments as listEnvironmentsAt,
  listStatuses as listStatusesAt,
  putEnvironment as putEnvironmentAt,
} from "@githost/repo/deployments-client";
import type * as Deployments from "@githost/repo/deployments";
import { flag, invalid, oneOf, text, texts, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound, credentialed, type Names } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listDeployments: 3,
  getDeployment: 3,
  createDeployment: 3,
  deleteDeployment: 2,
  listStatuses: 3,
  getStatus: 3,
  createStatus: 3,
  listEnvironments: 2,
  getEnvironment: 2,
  putEnvironment: 2,
  deleteEnvironment: 2,
} as const;

export type { Body } from "./body.ts";

/** GitHub's deployment status states. */
const STATES = [
  "error",
  "failure",
  "inactive",
  "in_progress",
  "queued",
  "pending",
  "success",
] as const satisfies readonly Deployments.State[];

/** The filters GitHub's list takes. */
export interface DeploymentFilter {
  readonly sha?: string | undefined;
  readonly ref?: string | undefined;
  readonly task?: string | undefined;
  readonly environment?: string | undefined;
}

async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

function shapingOf(deps: Deps, d: DirectoryRepo, names: Names): Shaping {
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/** Shaping with no names to read: an environment names no one. */
const bare = (deps: Deps, d: DirectoryRepo): Shaping => ({
  origin: deps.origin,
  repo: { id: d.id, owner: d.owner, name: d.name },
  people: (id: number): Account => ({ id, login: "ghost", type: "User" }),
});

async function shapeDeployment(
  deps: Deps,
  d: DirectoryRepo,
  v: Deployments.Val,
) {
  const names = await namesOf(deps, [], [v.creator.accountId]);
  return deploymentShape(shapingOf(deps, d, names), v);
}

async function shapeStatus(
  deps: Deps,
  d: DirectoryRepo,
  v: Deployments.StatusVal,
) {
  const names = await namesOf(deps, [], [v.creator.accountId]);
  return deploymentStatusShape(shapingOf(deps, d, names), v);
}

/** A page's next, from the Repo's id cursor. */
function nextOf(next: string | null): string | null {
  const n = next === null ? NaN : Number(next);
  return Number.isSafeInteger(n) ? cursorOf("id", n) : null;
}

/**
 * `GET /repos/:owner/:repo/deployments?sha&ref&task&environment`: newest first, Link's next on the
 * id. Calls: the repository (1), the Repo's page (1), the people (1).
 */
export async function listDeployments(
  deps: Deps,
  owner: string,
  name: string,
  filter: DeploymentFilter,
  q: PageQuery,
): Promise<Page<ReturnType<typeof deploymentShape>>> {
  const { limit, skip } = spanOf(q);
  const before = idKeyOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listDeploymentsAt(deps.collab, d.id, {
    ...filter,
    before: before === 0 ? undefined : before,
    limit,
    skip,
  });
  const names = await namesOf(
    deps,
    [],
    page.items.map((v) => v.creator.accountId),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: page.items.map((v) => deploymentShape(s, v)),
    next: nextOf(page.next),
  };
}

/** `GET /repos/:owner/:repo/deployments/:id`. Calls: 3. */
export async function getDeployment(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
) {
  const d = await repoNamed(deps, owner, name);
  return await shapeDeployment(
    deps,
    d,
    await getDeploymentAt(deps.collab, d.id, deploymentId),
  );
}

/** GitHub's payload: an object, or a string. */
function payloadOf(b: Body): Deployments.Payload | undefined {
  const v = b["payload"];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "object" && !Array.isArray(v)) return { ...v };
  throw invalid("payload must be an object or a string");
}

/**
 * `POST /repos/:owner/:repo/deployments {ref, task?, auto_merge?, required_contexts?, payload?,
 * environment?, description?, transient_environment?, production_environment?}`: 201. auto_merge is
 * taken and never merges (docs/api). Calls: 3.
 */
export async function createDeployment(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  credentialed(deps);
  const ref = text(b, "ref");
  if (ref === undefined || ref === "") throw invalid("ref is required");
  const d = await repoNamed(deps, owner, name);
  const made = await createDeploymentAt(deps.collab, d.id, {
    ref,
    task: text(b, "task"),
    autoMerge: flag(b, "auto_merge"),
    requiredContexts: texts(b, "required_contexts"),
    payload: payloadOf(b),
    environment: text(b, "environment"),
    description: b["description"] === null ? null : text(b, "description"),
    transientEnvironment: flag(b, "transient_environment"),
    productionEnvironment: flag(b, "production_environment"),
  });
  return await shapeDeployment(deps, d, made);
}

/** `DELETE /repos/:owner/:repo/deployments/:id`: 204. Calls: 2. */
export async function deleteDeployment(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
): Promise<void> {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await deleteDeploymentAt(deps.collab, d.id, deploymentId);
}

/** `GET /repos/:owner/:repo/deployments/:id/statuses`: newest first. Calls: 3. */
export async function listStatuses(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof deploymentStatusShape>>> {
  const { limit, skip } = spanOf(q);
  const before = idKeyOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listStatusesAt(deps.collab, d.id, deploymentId, {
    before: before === 0 ? undefined : before,
    limit,
    skip,
  });
  const names = await namesOf(
    deps,
    [],
    page.items.map((v) => v.creator.accountId),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: page.items.map((v) => deploymentStatusShape(s, v)),
    next: nextOf(page.next),
  };
}

/** `GET /repos/:owner/:repo/deployments/:id/statuses/:status_id`. Calls: 3. */
export async function getStatus(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
  statusId: number,
) {
  const d = await repoNamed(deps, owner, name);
  return await shapeStatus(
    deps,
    d,
    await getStatusAt(deps.collab, d.id, deploymentId, statusId),
  );
}

/**
 * `POST /repos/:owner/:repo/deployments/:id/statuses {state, target_url?, log_url?, description?,
 * environment?, environment_url?, auto_inactive?}`: 201. Calls: 3.
 */
export async function createStatus(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
  b: Body,
) {
  credentialed(deps);
  const state = oneOf(b, "state", STATES);
  if (state === undefined) throw invalid("state is required");
  const d = await repoNamed(deps, owner, name);
  const made = await createStatusAt(deps.collab, d.id, deploymentId, {
    state,
    targetUrl: text(b, "target_url"),
    logUrl: text(b, "log_url"),
    description: text(b, "description"),
    environment: text(b, "environment"),
    environmentUrl: text(b, "environment_url"),
    autoInactive: flag(b, "auto_inactive"),
  });
  return await shapeStatus(deps, d, made);
}

/**
 * `GET /repos/:owner/:repo/environments`: GitHub's `{total_count, environments}`, by name, paged
 * by page and per_page. Calls: the repository (1), the Repo (1).
 */
export async function listEnvironments(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
) {
  const { limit, skip } = spanOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listEnvironmentsAt(deps.collab, d.id, { limit, skip });
  const s = bare(deps, d);
  return {
    total_count: page.total,
    environments: page.items.map((e) => environmentShape(s, e)),
  };
}

/** `GET /repos/:owner/:repo/environments/:name`. Calls: 2. */
export async function getEnvironment(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
) {
  const d = await repoNamed(deps, owner, name);
  return environmentShape(
    bare(deps, d),
    await getEnvironmentAt(deps.collab, d.id, environment),
  );
}

/**
 * Which protection rules a PUT asks for, by field: any value but absent, null, 0, false or [] asks
 * for one, and none can be kept yet.
 */
function rulesOf(b: Body): string[] {
  const asks = (v: unknown): boolean =>
    v !== undefined &&
    v !== null &&
    v !== 0 &&
    v !== false &&
    !(Array.isArray(v) && v.length === 0);
  return [
    "wait_timer",
    "prevent_self_review",
    "reviewers",
    "deployment_branch_policy",
  ].filter((field) => asks(b[field]));
}

/**
 * `PUT /repos/:owner/:repo/environments/:name {wait_timer?, prevent_self_review?, reviewers?,
 * deployment_branch_policy?}`: the environment made or updated. A protection rule asked for is a 422:
 * none is enforced yet. Calls: 2.
 */
export async function putEnvironment(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
  b: Body,
) {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  return environmentShape(
    bare(deps, d),
    await putEnvironmentAt(deps.collab, d.id, environment, {
      rules: rulesOf(b),
    }),
  );
}

/** `DELETE /repos/:owner/:repo/environments/:name`: 204. Calls: 2. */
export async function deleteEnvironment(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
): Promise<void> {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await deleteEnvironmentAt(deps.collab, d.id, environment);
}
