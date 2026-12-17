// The deployments aspect's types: GitHub's deployments of a commit to an environment, their
// statuses, and the environments they name. Tables: environments, deployments, deployment_statuses.
// A deployment keeps its newest status's state, so a list, a page and "which is active" read one row
// each, as GitHub keeps the current state on the deployment.
import type * as Repo from "../repo/repo.ts";

/** GitHub's deployment status states. */
const STATES = [
  "error",
  "failure",
  "inactive",
  "in_progress",
  "queued",
  "pending",
  "success",
] as const;
type State = (typeof STATES)[number];

/** A name (an environment's, a task) at most this many characters, as GitHub's environments are. */
const MAX_NAME = 255;
/** A ref as written, at most. */
const MAX_REF = 255;
/** A deployment's description, at most. */
const MAX_DESCRIPTION = 1000;
/** A status's description, at most: GitHub's 140. */
const MAX_STATUS_DESCRIPTION = 140;
/** A URL a status names, at most. */
const MAX_URL = 2048;
/** A payload as JSON, at most, in UTF-16 code units. */
const MAX_PAYLOAD = 65_536;
/** At most this many required contexts named. */
const MAX_CONTEXTS = 100;
/**
 * At most this many statuses a deployment. GitHub drops statuses after 90 days; we keep them, so the
 * history a deployment carries is bounded here instead.
 */
const MAX_STATUSES = 1000;
/** At most this many a page. */
const MAX_PAGE = 100;

/** A payload as it came: a JSON object, or a string. */
type Payload = string | Readonly<Record<string, unknown>>;

interface DeploymentRef extends Repo.Ref {
  readonly deploymentId: number;
}

interface DeploymentVal extends DeploymentRef {
  readonly sha: Repo.Oid;
  readonly ref: string;
  readonly task: string;
  readonly payload: Payload;
  /** Where it is now: its newest status may have moved it. */
  readonly environment: string;
  readonly originalEnvironment: string;
  readonly description: string;
  readonly creator: Repo.Actor;
  readonly transient: boolean;
  readonly production: boolean;
  /** Its newest status's state; undefined before any status. */
  readonly state: State | undefined;
  /** Its newest status's environment_url; "" when none said one. */
  readonly environmentUrl: string;
  /** Its newest status's description; "" when none said one. */
  readonly statusDescription: string;
  /** Its newest status's log_url; "" when none said one. */
  readonly logUrl: string;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

interface StatusRef extends DeploymentRef {
  readonly statusId: number;
}

interface StatusVal extends StatusRef {
  readonly state: State;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creator: Repo.Actor;
  readonly createdAt: Repo.Millis;
}

interface EnvironmentVal extends Repo.Ref {
  readonly environmentId: number;
  readonly name: string;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/** `POST /deployments`: GitHub's body, read at the edge. */
interface DeploymentCreate {
  /** A branch, a tag, either's full name, or a commit's 40-hex id. */
  readonly ref: string;
  readonly task?: string | undefined;
  /** Accepted as GitHub's; never merges here (docs/api: not yet). */
  readonly autoMerge?: boolean | undefined;
  /** Absent: every context at the commit must pass; [] checks none. */
  readonly requiredContexts?: readonly string[] | undefined;
  readonly payload?: Payload | undefined;
  readonly environment?: string | undefined;
  readonly description?: string | null | undefined;
  readonly transientEnvironment?: boolean | undefined;
  readonly productionEnvironment?: boolean | undefined;
}

/** `POST /deployments/:id/statuses`. */
interface StatusCreate {
  readonly state: State;
  readonly targetUrl?: string | undefined;
  readonly logUrl?: string | undefined;
  readonly description?: string | undefined;
  readonly environment?: string | undefined;
  readonly environmentUrl?: string | undefined;
  readonly autoInactive?: boolean | undefined;
}

/** `GET /deployments`: newest first, by id, narrowed by any of these. */
interface DeploymentListQuery {
  readonly sha?: string | undefined;
  readonly ref?: string | undefined;
  readonly task?: string | undefined;
  readonly environment?: string | undefined;
  /** Deployments with a smaller id than this; the first page when absent. */
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
  readonly skip?: number | undefined;
}

/** `GET /deployments/:id/statuses`: newest first, by id. */
interface StatusListQuery {
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
  readonly skip?: number | undefined;
}

/** `GET /environments`: by name. */
interface EnvironmentListQuery {
  readonly limit?: number | undefined;
  readonly skip?: number | undefined;
}

/** A page's span as the object reads it: its size, and how many to pass over first. */
interface Span {
  readonly limit: number;
  readonly skip: number;
}

/** `GET /environments`: a page by name, and how many there are. */
interface EnvironmentList {
  readonly items: readonly EnvironmentVal[];
  /** Each item's newest deployment, in the same order; null for one with none. */
  readonly newest: readonly (DeploymentVal | null)[];
  readonly total: number;
}

/**
 * `PUT /environments/:name`: which of GitHub's protection rules the body asks for (wait_timer,
 * prevent_self_review, reviewers, deployment_branch_policy), by field. None is enforced yet, so one
 * asked for is refused rather than kept and ignored; absent, null, 0, false and [] ask for none.
 */
interface EnvironmentPut {
  readonly rules: readonly string[];
}

/** Whether a deployment in this state is active: it succeeded and nothing has replaced it. */
const isActive = (state: State | undefined): boolean => state === "success";

export type {
  DeploymentRef as Ref,
  DeploymentVal as Val,
  DeploymentCreate as Create,
  DeploymentListQuery as ListQuery,
  StatusRef,
  StatusVal,
  StatusCreate,
  StatusListQuery,
  EnvironmentVal,
  EnvironmentList,
  EnvironmentListQuery,
  EnvironmentPut,
  Payload,
  Span,
  State,
};
export {
  STATES,
  MAX_NAME,
  MAX_REF,
  MAX_DESCRIPTION,
  MAX_STATUS_DESCRIPTION,
  MAX_URL,
  MAX_PAYLOAD,
  MAX_CONTEXTS,
  MAX_STATUSES,
  MAX_PAGE,
  isActive,
};
