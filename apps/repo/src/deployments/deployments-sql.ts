// The environments, deployments and deployment_statuses tables. A deployment's row carries its
// newest status's state and environment_url, written with each status in one transaction, so every
// list reads one row a deployment. Every query here is one index range or one row.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/deployments/0001-deployments.sql";
import type { Migration } from "@githost/lib/migrate";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Deployments from "./deployments.ts";

const deploymentsMigrations: readonly Migration[] = [
  {
    aspect: "deployments",
    version: 1,
    name: "deployments",
    sql: migration0001,
  },
];

type DeploymentRow = {
  readonly deploymentId: number;
  readonly repoId: number;
  readonly sha: string;
  readonly ref: string;
  readonly task: string;
  readonly payload: string;
  readonly environment: string;
  readonly originalEnvironment: string;
  readonly description: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly transient: number;
  readonly production: number;
  readonly state: Deployments.State | null;
  readonly environmentUrl: string;
  readonly statusDescription: string;
  readonly logUrl: string;
  readonly statuses: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type StatusRow = {
  readonly statusId: number;
  readonly repoId: number;
  readonly deploymentId: number;
  readonly state: Deployments.State;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly createdAt: number;
};

type EnvironmentRow = {
  readonly environmentId: number;
  readonly repoId: number;
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const DEPLOYMENT_COLUMNS =
  "deployment_id AS deploymentId, repo_id AS repoId, sha, ref, task, payload, environment, " +
  "original_environment AS originalEnvironment, description, creator_id AS creatorId, " +
  "creator_owner_id AS creatorOwnerId, transient, production, state, " +
  "environment_url AS environmentUrl, status_description AS statusDescription, log_url AS logUrl, " +
  "statuses, created_at AS createdAt, updated_at AS updatedAt";

const STATUS_COLUMNS =
  "status_id AS statusId, repo_id AS repoId, deployment_id AS deploymentId, state, description, " +
  "environment, target_url AS targetUrl, log_url AS logUrl, environment_url AS environmentUrl, " +
  "creator_id AS creatorId, creator_owner_id AS creatorOwnerId, created_at AS createdAt";

const ENVIRONMENT_COLUMNS =
  "environment_id AS environmentId, repo_id AS repoId, name, created_at AS createdAt, " +
  "updated_at AS updatedAt";

/** A stored payload: what was written, JSON; an object or a string. */
function payloadOf(text: string): Deployments.Payload {
  const v: unknown = JSON.parse(text);
  if (typeof v === "string") return v;
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    return v as Readonly<Record<string, unknown>>;
  return {};
}

function fromDeploymentRow(r: DeploymentRow): Deployments.Val {
  return {
    repoId: r.repoId,
    deploymentId: r.deploymentId,
    sha: r.sha,
    ref: r.ref,
    task: r.task,
    payload: payloadOf(r.payload),
    environment: r.environment,
    originalEnvironment: r.originalEnvironment,
    description: r.description,
    creator: { accountId: r.creatorId, ownerId: r.creatorOwnerId },
    transient: r.transient !== 0,
    production: r.production !== 0,
    state: r.state ?? undefined,
    environmentUrl: r.environmentUrl,
    statusDescription: r.statusDescription,
    logUrl: r.logUrl,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function fromStatusRow(r: StatusRow): Deployments.StatusVal {
  return {
    repoId: r.repoId,
    deploymentId: r.deploymentId,
    statusId: r.statusId,
    state: r.state,
    description: r.description,
    environment: r.environment,
    targetUrl: r.targetUrl,
    logUrl: r.logUrl,
    environmentUrl: r.environmentUrl,
    creator: { accountId: r.creatorId, ownerId: r.creatorOwnerId },
    createdAt: r.createdAt,
  };
}

// ---- Environments ----

function selectEnvironment(
  sql: SqlStorage,
  name: string,
): Deployments.EnvironmentVal | undefined {
  return sql
    .exec<EnvironmentRow>(
      "SELECT " + ENVIRONMENT_COLUMNS + " FROM environments WHERE name = ?",
      name,
    )
    .toArray()[0];
}

/** The environment named `name`, made now when there's none. */
function ensureEnvironment(
  sql: SqlStorage,
  repoId: number,
  name: string,
  now: number,
): Deployments.EnvironmentVal {
  return (
    selectEnvironment(sql, name) ??
    sql
      .exec<EnvironmentRow>(
        "INSERT INTO environments (repo_id, name, created_at, updated_at) VALUES (?, ?, ?, ?) " +
          "RETURNING " +
          ENVIRONMENT_COLUMNS,
        repoId,
        name,
        now,
        now,
      )
      .one()
  );
}

/** `updated_at` moved to `now`: a PUT of an environment that has nothing else to change. */
function touchEnvironment(
  sql: SqlStorage,
  name: string,
  now: number,
): Deployments.EnvironmentVal | undefined {
  return sql
    .exec<EnvironmentRow>(
      "UPDATE environments SET updated_at = ? WHERE name = ? RETURNING " +
        ENVIRONMENT_COLUMNS,
      now,
      name,
    )
    .toArray()[0];
}

function deleteEnvironment(
  sql: SqlStorage,
  name: string,
): Deployments.EnvironmentVal | undefined {
  return sql
    .exec<EnvironmentRow>(
      "DELETE FROM environments WHERE name = ? RETURNING " +
        ENVIRONMENT_COLUMNS,
      name,
    )
    .toArray()[0];
}

/** A page of environments by name, and how many there are. */
function listEnvironments(
  sql: SqlStorage,
  limit: number,
  skip: number,
): Deployments.EnvironmentList {
  const items = sql
    .exec<EnvironmentRow>(
      "SELECT " +
        ENVIRONMENT_COLUMNS +
        " FROM environments ORDER BY name, environment_id LIMIT ? OFFSET ?",
      limit,
      skip,
    )
    .toArray();
  const { total } = sql
    .exec<{ total: number }>("SELECT count(*) AS total FROM environments")
    .one();
  // One index walk an environment, at most a page's.
  const newest = items.map((e) => newestIn(sql, e.name) ?? null);
  return { items, newest, total };
}

// ---- Deployments ----

interface DeploymentInsert {
  readonly repoId: number;
  readonly sha: string;
  readonly ref: string;
  readonly task: string;
  readonly payload: Deployments.Payload;
  readonly environment: string;
  readonly description: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly transient: boolean;
  readonly production: boolean;
  readonly createdAt: number;
}

function insertDeployment(
  sql: SqlStorage,
  d: DeploymentInsert,
): Deployments.Val {
  return fromDeploymentRow(
    sql
      .exec<DeploymentRow>(
        "INSERT INTO deployments (repo_id, sha, ref, task, payload, environment, " +
          "original_environment, description, creator_id, creator_owner_id, transient, production, " +
          "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
          DEPLOYMENT_COLUMNS,
        d.repoId,
        d.sha,
        d.ref,
        d.task,
        JSON.stringify(d.payload),
        d.environment,
        d.environment,
        d.description,
        d.creatorId,
        d.creatorOwnerId,
        d.transient ? 1 : 0,
        d.production ? 1 : 0,
        d.createdAt,
        d.createdAt,
      )
      .one(),
  );
}

function selectDeploymentRow(
  sql: SqlStorage,
  deploymentId: number,
): DeploymentRow | undefined {
  return sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments WHERE deployment_id = ?",
      deploymentId,
    )
    .toArray()[0];
}

function selectDeployment(
  sql: SqlStorage,
  deploymentId: number,
): Deployments.Val | undefined {
  const row = selectDeploymentRow(sql, deploymentId);
  return row === undefined ? undefined : fromDeploymentRow(row);
}

/** How many statuses a deployment has: the row's own count. */
function statusCount(sql: SqlStorage, deploymentId: number): number {
  return selectDeploymentRow(sql, deploymentId)?.statuses ?? 0;
}

interface DeploymentPage {
  readonly sha: string | undefined;
  readonly ref: string | undefined;
  readonly task: string | undefined;
  readonly environment: string | undefined;
  readonly before: number | undefined;
  readonly limit: number;
  readonly skip: number;
}

/**
 * A page of deployments, newest first by id, narrowed by each filter given. With an environment or a
 * sha, one range of its index; otherwise the table's own order, filtered.
 */
function listDeployments(
  sql: SqlStorage,
  q: DeploymentPage,
): Deployments.Val[] {
  return sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments WHERE deployment_id < ?1" +
        " AND (?2 IS NULL OR sha = ?2) AND (?3 IS NULL OR ref = ?3)" +
        " AND (?4 IS NULL OR task = ?4) AND (?5 IS NULL OR environment = ?5)" +
        " ORDER BY deployment_id DESC LIMIT ?6 OFFSET ?7",
      q.before ?? Number.MAX_SAFE_INTEGER,
      q.sha ?? null,
      q.ref ?? null,
      q.task ?? null,
      q.environment ?? null,
      q.limit,
      q.skip,
    )
    .toArray()
    .map(fromDeploymentRow);
}

/** The newest deployment to `environment`, if there's one. */
function newestIn(
  sql: SqlStorage,
  environment: string,
): Deployments.Val | undefined {
  const row = sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments WHERE environment = ? ORDER BY deployment_id DESC LIMIT 1",
      environment,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDeploymentRow(row);
}

/** How many deployments are in `environment`. */
function countIn(sql: SqlStorage, environment: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM deployments WHERE environment = ?",
      environment,
    )
    .one().n;
}

/**
 * auto_inactive's: the earlier non-transient deployments in `environment` before `deploymentId`
 * whose state is success. GitHub's docs also leave out production ones, but GitHub marks an earlier
 * production deployment inactive when a newer one succeeds, and what deploys to production relies on
 * it, so we do as GitHub does. Each success marks the ones before it, so at most a few stand at once.
 */
function activeBefore(
  sql: SqlStorage,
  environment: string,
  deploymentId: number,
): Deployments.Val[] {
  return sql
    .exec<DeploymentRow>(
      "SELECT " +
        DEPLOYMENT_COLUMNS +
        " FROM deployments WHERE environment = ? AND deployment_id < ? AND state = 'success'" +
        " AND transient = 0 ORDER BY deployment_id DESC",
      environment,
      deploymentId,
    )
    .toArray()
    .map(fromDeploymentRow);
}

/** A deployment and its statuses removed. */
function deleteDeployment(sql: SqlStorage, deploymentId: number): void {
  sql.exec(
    "DELETE FROM deployment_statuses WHERE deployment_id = ?",
    deploymentId,
  );
  sql.exec("DELETE FROM deployments WHERE deployment_id = ?", deploymentId);
}

// ---- Statuses ----

interface StatusInsert {
  readonly repoId: number;
  readonly deploymentId: number;
  readonly state: Deployments.State;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly createdAt: number;
}

/** A status, and its deployment moved to it: its state, environment and environment_url. */
function insertStatus(sql: SqlStorage, s: StatusInsert): Deployments.StatusVal {
  const made = fromStatusRow(
    sql
      .exec<StatusRow>(
        "INSERT INTO deployment_statuses (repo_id, deployment_id, state, description, " +
          "environment, target_url, log_url, environment_url, creator_id, creator_owner_id, " +
          "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
          STATUS_COLUMNS,
        s.repoId,
        s.deploymentId,
        s.state,
        s.description,
        s.environment,
        s.targetUrl,
        s.logUrl,
        s.environmentUrl,
        s.creatorId,
        s.creatorOwnerId,
        s.createdAt,
      )
      .one(),
  );
  sql.exec(
    "UPDATE deployments SET state = ?, environment = ?, environment_url = ?, " +
      "status_description = ?, log_url = ?, statuses = statuses + 1, updated_at = ? " +
      "WHERE deployment_id = ?",
    s.state,
    s.environment,
    s.environmentUrl,
    s.description,
    s.logUrl,
    s.createdAt,
    s.deploymentId,
  );
  return made;
}

function selectStatus(
  sql: SqlStorage,
  deploymentId: number,
  statusId: number,
): Deployments.StatusVal | undefined {
  const row = sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM deployment_statuses WHERE deployment_id = ? AND status_id = ?",
      deploymentId,
      statusId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromStatusRow(row);
}

/** The newest status of a deployment, if it has one. */
function newestStatus(
  sql: SqlStorage,
  deploymentId: number,
): Deployments.StatusVal | undefined {
  const row = sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM deployment_statuses WHERE deployment_id = ? ORDER BY status_id DESC LIMIT 1",
      deploymentId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromStatusRow(row);
}

/** A deployment's statuses, newest first by id. */
function listStatuses(
  sql: SqlStorage,
  deploymentId: number,
  before: number | undefined,
  limit: number,
  skip: number,
): Deployments.StatusVal[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM deployment_statuses WHERE deployment_id = ? AND status_id < ?" +
        " ORDER BY status_id DESC LIMIT ? OFFSET ?",
      deploymentId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
      skip,
    )
    .toArray()
    .map(fromStatusRow);
}

// ---- What a deploy waits on ----

/**
 * The contexts at `oid` that aren't passing, by name, with their rank (0 failing, 1 pending): its
 * newest commit statuses and check runs (ci's *_latest tables, which a commit holds a bounded number
 * of), at most `limit`. With `only`, just those contexts, and any of them with nothing reported
 * counts as pending.
 */
function unmetContexts(
  sql: SqlStorage,
  oid: string,
  only: readonly string[] | undefined,
  limit: number,
): { readonly context: string; readonly state: "failure" | "pending" }[] {
  const code = ProvenanceSql.codeOf(sql, oid);
  const rows = sql
    .exec<{ context: string; rank: number }>(
      "SELECT context, MIN(rank) AS rank FROM (" +
        "SELECT context, rank FROM ci_status_latest WHERE oid = ?1 " +
        "UNION ALL SELECT name AS context, rank FROM ci_check_latest WHERE head_oid = ?1" +
        ") WHERE (?2 IS NULL OR context IN (SELECT value FROM json_each(?2))) " +
        "GROUP BY context ORDER BY context",
      code,
      only === undefined ? null : JSON.stringify(only),
    )
    .toArray();
  const out: { context: string; state: "failure" | "pending" }[] = rows
    .filter((r) => r.rank < 2)
    .map((r) => ({
      context: r.context,
      state: r.rank === 0 ? "failure" : "pending",
    }));
  if (only !== undefined) {
    const seen = new Set(rows.map((r) => r.context));
    for (const context of only)
      if (!seen.has(context)) out.push({ context, state: "pending" });
  }
  return out.slice(0, limit);
}

export type { DeploymentInsert, StatusInsert, DeploymentPage };
export {
  deploymentsMigrations as migrations,
  selectEnvironment,
  ensureEnvironment,
  touchEnvironment,
  deleteEnvironment,
  listEnvironments,
  insertDeployment,
  selectDeployment,
  statusCount,
  listDeployments,
  newestIn,
  countIn,
  activeBefore,
  deleteDeployment,
  insertStatus,
  selectStatus,
  newestStatus,
  listStatuses,
  unmetContexts,
};
