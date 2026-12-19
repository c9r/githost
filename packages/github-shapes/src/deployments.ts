// GitHub's deployment, deployment status and environment JSON (REST's /deployments and
// /environments), from Repo's own values (apps/repo's Deployments types).
import { repoHtmlUrl } from "./repos.ts";
import { iso } from "./time.ts";
import { simpleUser } from "./users.ts";
import type { Shaping } from "./people.ts";

/** GitHub's deployment status states. */
type DeploymentState =
  | "error"
  | "failure"
  | "inactive"
  | "in_progress"
  | "queued"
  | "pending"
  | "success";

/** The parts of Repo's Deployments.Val the deployment shape reads. */
export interface DeploymentFacts {
  readonly deploymentId: number;
  readonly sha: string;
  readonly ref: string;
  readonly task: string;
  readonly payload: string | Readonly<Record<string, unknown>>;
  readonly environment: string;
  readonly originalEnvironment: string;
  readonly description: string;
  readonly creator: { readonly accountId: number };
  readonly transient: boolean;
  readonly production: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The parts of Repo's Deployments.StatusVal the status shape reads. */
export interface DeploymentStatusFacts {
  readonly deploymentId: number;
  readonly statusId: number;
  readonly state: DeploymentState;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creator: { readonly accountId: number };
  readonly createdAt: number;
}

/** The parts of Repo's Deployments.EnvironmentVal the environment shape reads. */
export interface EnvironmentFacts {
  readonly environmentId: number;
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** GitHub's REST node_id: a deployment `DE_`, a status `DES_`, an environment `EN_`, base64. */
const restNode = (prefix: "DE" | "DES" | "EN", id: number): string =>
  btoa(prefix + "_" + id);

const apiOf = (s: Shaping): string =>
  s.origin + "/api/v3/repos/" + s.repo.owner + "/" + s.repo.name;

const deploymentUrl = (s: Shaping, deploymentId: number): string =>
  apiOf(s) + "/deployments/" + deploymentId;

export function deploymentShape(s: Shaping, d: DeploymentFacts) {
  const url = deploymentUrl(s, d.deploymentId);
  return {
    url,
    id: d.deploymentId,
    node_id: restNode("DE", d.deploymentId),
    sha: d.sha,
    ref: d.ref,
    task: d.task,
    payload: d.payload,
    original_environment: d.originalEnvironment,
    environment: d.environment,
    description: d.description,
    creator: simpleUser(s.origin, s.people(d.creator.accountId)),
    created_at: iso(d.createdAt),
    updated_at: iso(d.updatedAt),
    statuses_url: url + "/statuses",
    repository_url: apiOf(s),
    transient_environment: d.transient,
    production_environment: d.production,
    performed_via_github_app: null,
  };
}

export function deploymentStatusShape(s: Shaping, st: DeploymentStatusFacts) {
  const deployment = deploymentUrl(s, st.deploymentId);
  return {
    url: deployment + "/statuses/" + st.statusId,
    id: st.statusId,
    node_id: restNode("DES", st.statusId),
    state: st.state,
    creator: simpleUser(s.origin, s.people(st.creator.accountId)),
    description: st.description,
    environment: st.environment,
    target_url: st.targetUrl,
    created_at: iso(st.createdAt),
    updated_at: iso(st.createdAt),
    deployment_url: deployment,
    repository_url: apiOf(s),
    environment_url: st.environmentUrl,
    log_url: st.logUrl,
    performed_via_github_app: null,
  };
}

/** The repository's page of an environment's deployments: GitHub's activity log, filtered to it. */
export const environmentHtmlUrl = (s: Shaping, name: string): string =>
  repoHtmlUrl(s.origin, s.repo.owner, s.repo.name) +
  "/deployments/activity_log?environments_filter=" +
  encodeURIComponent(name);

/** An environment. It has no protection rules or branch policy yet: none can be set. */
export function environmentShape(s: Shaping, e: EnvironmentFacts) {
  return {
    id: e.environmentId,
    node_id: restNode("EN", e.environmentId),
    name: e.name,
    url: apiOf(s) + "/environments/" + encodeURIComponent(e.name),
    html_url: environmentHtmlUrl(s, e.name),
    created_at: iso(e.createdAt),
    updated_at: iso(e.updatedAt),
    protection_rules: [] as const,
    deployment_branch_policy: null,
  };
}
