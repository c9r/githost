// The deployments aspect's ops: who may see and make deployments, their statuses and environments
// (can(): deployments:read to read; deployments:write to deploy and report; an environment's PUT and
// DELETE are an administrator's, as GitHub's are), and the writes, each one transaction after its
// one can().
//
// Bounds: every op makes at most 1 subrequest, can()'s Tenant call, and a deployment naming a commit
// by its id that no branch or tag is at one more, the engine's reach of it (as a release's target
// does). Everything else is local SQL over one index range.
//
// Interleaving: each write's can() awaits (the Tenant); its transaction re-reads every row it
// depends on.
import { HttpError } from "@githost/lib/http-error";
import { reachOf } from "../objects/objects-own.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { isRefName } from "../refs/refs.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import { authorOf } from "../repo/acting.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as DeploymentsSql from "./deployments-sql.ts";
import type * as Deployments from "./deployments.ts";
import {
  MAX_CONTEXTS,
  MAX_DESCRIPTION,
  MAX_NAME,
  MAX_PAYLOAD,
  MAX_REF,
  MAX_STATUS_DESCRIPTION,
  MAX_STATUSES,
  MAX_URL,
  isActive,
} from "./deployments.ts";

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";
const OID = /^[0-9a-f]{40}$/;
/** The contexts a 409 names, at most. */
const NAMED_CONTEXTS = 10;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "Not Found",
  });
};

/** An environment's or a task's name: 1 to MAX_NAME characters, no control characters, not blank. */
function checkName(field: string, name: string): void {
  if (name.trim() === "" || name.length > MAX_NAME || /\p{Cc}/u.test(name))
    invalid(
      field +
        " must be 1 to " +
        String(MAX_NAME) +
        " characters, without control characters",
    );
}

function checkLength(field: string, value: string, max: number): void {
  if (value.length > max)
    invalid(field + " is too long (maximum is " + String(max) + " characters)");
}

/** An address a page or a client may turn into a link: http or https, or "" for none. */
function checkUrl(field: string, value: string): void {
  checkLength(field, value, MAX_URL);
  if (value === "") return;
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value))
    invalid(field + " must be an http or https URL");
}

/**
 * The commit a deployment's ref names, read inside the transaction: a branch's tip or a tag's commit
 * (by name, a branch first, or by full name), or a 40-hex id that's a branch's tip or `reached`
 * (the engine found it here before the transaction). Undefined for anything else.
 */
function commitOf(
  sql: Repo.Context["sql"],
  ref: string,
  reached: Repo.Oid | undefined,
): Repo.Oid | undefined {
  if (OID.test(ref))
    return ref === reached || ReleasesSql.branchAt(sql, ref) !== undefined
      ? ref
      : undefined;
  const names =
    ref.startsWith(HEADS) || ref.startsWith(TAGS)
      ? [ref]
      : [HEADS + ref, TAGS + ref];
  for (const name of names) {
    const found = isRefName(name) ? RefsSql.select(sql, name) : undefined;
    if (found !== undefined) return found.peeled ?? found.oid;
  }
  return undefined;
}

/**
 * `ref` when it's a commit id no branch is at, which only the engine can say is a commit here: one
 * subrequest when it is, none otherwise.
 */
async function reachedOf(
  context: Repo.Context,
  forId: Repo.AccountId | null,
  ref: string,
): Promise<Repo.Oid | undefined> {
  if (!OID.test(ref) || ReleasesSql.branchAt(context.sql, ref) !== undefined)
    return undefined;
  const reach = await reachOf(context, forId, ref);
  return reach?.kind === "commit" ? ref : undefined;
}

/** `GET /deployments`: newest first by id, narrowed by sha, ref, task and environment. */
async function listDeployments(
  access: Repo.ContextAccess,
  q: Deployments.ListQuery & Deployments.Span,
): Promise<Repo.Page<Deployments.Val>> {
  await can(access, "deployments:read");
  const items = DeploymentsSql.listDeployments(access.context.sql, {
    sha: q.sha,
    ref: q.ref,
    task: q.task,
    environment: q.environment,
    before: q.before,
    limit: q.limit,
    skip: q.skip,
  });
  const last = items.at(-1);
  return {
    items,
    next:
      items.length === q.limit && last !== undefined
        ? String(last.deploymentId)
        : null,
  };
}

/** `GET /deployments/:id`. */
async function getDeployment(
  access: Repo.ContextAccess,
  deploymentId: number,
): Promise<Deployments.Val> {
  await can(access, "deployments:read");
  return (
    DeploymentsSql.selectDeployment(access.context.sql, deploymentId) ??
    notFound()
  );
}

/** The fields of a create, checked: 422 for one out of bounds. */
function checkCreate(create: Deployments.Create): void {
  checkLength("ref", create.ref, MAX_REF);
  if (create.ref.trim() === "") invalid("ref must not be blank");
  if (create.task !== undefined) checkName("task", create.task);
  if (create.environment !== undefined)
    checkName("environment", create.environment);
  if (typeof create.description === "string")
    checkLength("description", create.description, MAX_DESCRIPTION);
  if (
    create.payload !== undefined &&
    JSON.stringify(create.payload).length > MAX_PAYLOAD
  )
    invalid("payload is larger than " + String(MAX_PAYLOAD) + " characters");
  if (
    create.requiredContexts !== undefined &&
    create.requiredContexts.length > MAX_CONTEXTS
  )
    invalid("at most " + String(MAX_CONTEXTS) + " required_contexts");
}

/**
 * `POST /deployments`: a deployment of the commit `ref` names to its environment (made when it's
 * new), once the commit's contexts pass: every one when required_contexts is absent, those named
 * when it's given, none for []. 422 for a ref that names no commit here; 409 when a context isn't
 * passing, as GitHub answers. auto_merge is accepted and never merges: the deployment is of the ref
 * as it stands.
 */
async function createDeployment(
  access: Repo.ContextAccess,
  create: Deployments.Create,
  now: number,
): Promise<Deployments.Val> {
  const { context } = access;
  checkCreate(create);
  const answer = await can(access, "deployments:write");
  const actor = authorOf(answer);
  const reached = await reachedOf(context, actor.accountId, create.ref);
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const sha =
      commitOf(sql, create.ref, reached) ??
      invalid("No ref found for: " + create.ref);
    const unmet = DeploymentsSql.unmetContexts(
      sql,
      sha,
      create.requiredContexts,
      NAMED_CONTEXTS,
    );
    if (create.requiredContexts?.length !== 0 && unmet.length > 0)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message:
          "Conflict: Commit status checks failed for " +
          create.ref +
          " (" +
          unmet.map((u) => u.context + ": " + u.state).join(", ") +
          ").",
      });
    const environment = create.environment ?? "production";
    const env = DeploymentsSql.ensureEnvironment(
      sql,
      context.entity.repoId,
      environment,
      now,
    );
    return DeploymentsSql.insertDeployment(sql, {
      repoId: context.entity.repoId,
      sha,
      ref: create.ref,
      task: create.task ?? "deploy",
      payload: create.payload ?? {},
      // As the environment is named, once it's been made: one spelling for one environment.
      environment: env.name,
      description: create.description ?? "",
      creatorId: actor.accountId,
      creatorOwnerId: actor.ownerId,
      transient: create.transientEnvironment ?? false,
      production:
        create.productionEnvironment ?? env.name.toLowerCase() === "production",
      createdAt: now,
    });
  });
}

/**
 * `DELETE /deployments/:id`: an inactive deployment, or the only one in its environment, as GitHub
 * allows; 422 for an active one beside others.
 */
async function deleteDeployment(
  access: Repo.ContextAccess,
  deploymentId: number,
): Promise<void> {
  const { context } = access;
  await can(access, "deployments:write");
  context.storage.transactionSync(() => {
    const d =
      DeploymentsSql.selectDeployment(context.sql, deploymentId) ?? notFound();
    if (
      isActive(d.state) &&
      DeploymentsSql.countIn(context.sql, d.environment) > 1
    )
      invalid(
        "We cannot delete an active deployment unless it is the only deployment in a given environment.",
      );
    DeploymentsSql.deleteDeployment(context.sql, deploymentId);
  });
}

/** `GET /deployments/:id/statuses`: newest first by id. */
async function listStatuses(
  access: Repo.ContextAccess,
  deploymentId: number,
  q: Deployments.StatusListQuery & Deployments.Span,
): Promise<Repo.Page<Deployments.StatusVal>> {
  await can(access, "deployments:read");
  const { sql } = access.context;
  if (DeploymentsSql.selectDeployment(sql, deploymentId) === undefined)
    notFound();
  const items = DeploymentsSql.listStatuses(
    sql,
    deploymentId,
    q.before,
    q.limit,
    q.skip,
  );
  const last = items.at(-1);
  return {
    items,
    next:
      items.length === q.limit && last !== undefined
        ? String(last.statusId)
        : null,
  };
}

/** `GET /deployments/:id/statuses/:statusId`. */
async function getStatus(
  access: Repo.ContextAccess,
  deploymentId: number,
  statusId: number,
): Promise<Deployments.StatusVal> {
  await can(access, "deployments:read");
  return (
    DeploymentsSql.selectStatus(access.context.sql, deploymentId, statusId) ??
    notFound()
  );
}

function checkStatus(create: Deployments.StatusCreate): void {
  if (create.description !== undefined)
    checkLength("description", create.description, MAX_STATUS_DESCRIPTION);
  if (create.environment !== undefined)
    checkName("environment", create.environment);
  for (const [field, url] of [
    ["target_url", create.targetUrl],
    ["log_url", create.logUrl],
    ["environment_url", create.environmentUrl],
  ] as const)
    if (url !== undefined) checkUrl(field, url);
}

/**
 * `POST /deployments/:id/statuses`: a status, which moves its deployment to its state (and to its
 * environment, when it names one; else the newest status's, else the deployment's). log_url sets
 * target_url too, as GitHub's does. A success with auto_inactive (the default) marks inactive each
 * earlier non-transient deployment in that environment that succeeded (DeploymentsSql.activeBefore). 422 past
 * MAX_STATUSES.
 */
async function createStatus(
  access: Repo.ContextAccess,
  deploymentId: number,
  create: Deployments.StatusCreate,
  now: number,
): Promise<Deployments.StatusVal> {
  const { context } = access;
  checkStatus(create);
  const answer = await can(access, "deployments:write");
  const actor = authorOf(answer);
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const d = DeploymentsSql.selectDeployment(sql, deploymentId) ?? notFound();
    if (DeploymentsSql.statusCount(sql, deploymentId) >= MAX_STATUSES)
      invalid("a deployment has at most " + String(MAX_STATUSES) + " statuses");
    const named =
      create.environment ??
      DeploymentsSql.newestStatus(sql, deploymentId)?.environment ??
      d.environment;
    const environment = DeploymentsSql.ensureEnvironment(
      sql,
      context.entity.repoId,
      named,
      now,
    ).name;
    const logUrl = create.logUrl ?? "";
    const targetUrl = create.logUrl ?? create.targetUrl ?? "";
    const made = DeploymentsSql.insertStatus(sql, {
      repoId: context.entity.repoId,
      deploymentId,
      state: create.state,
      description: create.description ?? "",
      environment,
      targetUrl,
      logUrl,
      environmentUrl: create.environmentUrl ?? "",
      creatorId: actor.accountId,
      creatorOwnerId: actor.ownerId,
      createdAt: now,
    });
    if (create.state === "success" && create.autoInactive !== false)
      for (const before of DeploymentsSql.activeBefore(
        sql,
        environment,
        deploymentId,
      ))
        DeploymentsSql.insertStatus(sql, {
          repoId: context.entity.repoId,
          deploymentId: before.deploymentId,
          state: "inactive",
          description: "",
          environment: before.environment,
          targetUrl: "",
          logUrl: "",
          environmentUrl: before.environmentUrl,
          creatorId: actor.accountId,
          creatorOwnerId: actor.ownerId,
          createdAt: now,
        });
    return made;
  });
}

/** `GET /environments`: by name, with how many there are. */
async function listEnvironments(
  access: Repo.ContextAccess,
  q: Deployments.Span,
): Promise<Deployments.EnvironmentList> {
  await can(access, "deployments:read");
  return DeploymentsSql.listEnvironments(access.context.sql, q.limit, q.skip);
}

/** `GET /environments/:name`. */
async function getEnvironment(
  access: Repo.ContextAccess,
  name: string,
): Promise<Deployments.EnvironmentVal> {
  await can(access, "deployments:read");
  return (
    DeploymentsSql.selectEnvironment(access.context.sql, name) ?? notFound()
  );
}

/**
 * `PUT /environments/:name`: the environment made, or its updated_at moved. An administrator's, as
 * GitHub's is. 422 for a protection rule asked for, since none is enforced yet.
 */
async function putEnvironment(
  access: Repo.ContextAccess,
  name: string,
  put: Deployments.EnvironmentPut,
  now: number,
): Promise<Deployments.EnvironmentVal> {
  const { context } = access;
  checkName("name", name);
  await can(access, "members:admin");
  if (put.rules.length > 0)
    invalid(
      "environment protection rules aren't supported here yet (" +
        put.rules.join(", ") +
        ")",
    );
  return context.storage.transactionSync(
    () =>
      DeploymentsSql.touchEnvironment(context.sql, name, now) ??
      DeploymentsSql.ensureEnvironment(
        context.sql,
        context.entity.repoId,
        name,
        now,
      ),
  );
}

/**
 * `DELETE /environments/:name`: the environment goes; its deployments stay, and a new deployment to
 * it makes it again. An administrator's.
 */
async function deleteEnvironment(
  access: Repo.ContextAccess,
  name: string,
): Promise<void> {
  const { context } = access;
  await can(access, "members:admin");
  if (DeploymentsSql.deleteEnvironment(context.sql, name) === undefined)
    notFound();
}

export {
  listDeployments,
  getDeployment,
  createDeployment,
  deleteDeployment,
  listStatuses,
  getStatus,
  createStatus,
  listEnvironments,
  getEnvironment,
  putEnvironment,
  deleteEnvironment,
};
