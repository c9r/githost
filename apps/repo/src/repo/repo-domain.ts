// The Repo Domain's Durable Object (backend-domain): the edge every route passes, the dispatch tree,
// and the alarm that drains the actor queue. Program design: design/repo.md.
//
// The edge, in order: read the claims once (addressed to `r<repoId>`); route; on a constructed Repo,
// the gate answers not-found to a deleting or missing repository on every route but `POST /`;
// errors become responses; an unread body is drained; the `finally` arms the alarm from the queue.
//
// Aspects plug in by their first path segment (ASPECT_ROUTES): each exports a router taking the
// ContextAccess and the rest of the path. Their messages join the union in repo-messages.ts.
//
// Interleaving
// - await getAuthClaims (crypto.subtle.verify): not storage, so the input gate opens: other requests
//   and the alarm may run. After: initContext re-reads the row.
// - await the route: each route's own account (see its ops).
// - await the alarm's drain: one message at a time; requests interleave at each of its awaits.
import { routeSecretScanning } from "../secret-scanning/secret-scanning-http.ts";
import * as SecretScanningSql from "../secret-scanning/secret-scanning-sql.ts";
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { postPitr, postPitrRestart } from "@githost/lib/pitr";
import { whileStopped } from "../while-stopped.ts";
import { ALARM_BUDGETS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import { routeCi } from "../ci/ci-http.ts";
import { routeCodespaces } from "../codespaces/codespaces-repo-http.ts";
import { routeKeys } from "../keys/keys-http.ts";
import { routeMirror } from "../mirror/mirror-http.ts";
import * as MirrorSql from "../mirror/mirror-sql.ts";
import { REPO_RETIRED } from "../retired-migrations.ts";
import { routeProtection } from "../protection/protection-http.ts";
import { routePushHooks } from "../pushhooks/pushhooks-http.ts";
import { routeSpend } from "../spend/spend-http.ts";
import * as SpendSql from "../spend/spend-sql.ts";
import { routeReleases } from "../releases/releases-http.ts";
import { routeDeployments } from "../deployments/deployments-http.ts";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import * as SearchSql from "../search/search-sql.ts";
import { routeSubscriptions } from "../subscriptions/subscriptions-http.ts";
import * as SubscriptionsSql from "../subscriptions/subscriptions-sql.ts";
import { routeWatches } from "../watches/watches-http.ts";
import { routeForks } from "../forks/forks-http.ts";
import { routeWiki } from "../wiki/wiki-http.ts";
import * as WikiOps from "../wiki/wiki-ops.ts";
import * as WikiSql from "../wiki/wiki-sql.ts";
import * as WikiIndexSql from "../wiki/wiki-index-sql.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import { routeExport } from "../export/export-http.ts";
import { routeRestore } from "../export/restore-http.ts";
import * as ExportSql from "../export/export-sql.ts";
import * as ExportOps from "../export/export-ops.ts";
import { routeImports } from "../imports/imports-http.ts";
import * as ImportsSql from "../imports/imports-sql.ts";
import { routeOverlaps } from "../overlaps/overlaps-http.ts";
import * as DefaultChecksOps from "../default-checks/default-checks-ops.ts";
import * as DefaultChecksSql from "../default-checks/default-checks-sql.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as OverlapsSql from "../overlaps/overlaps-sql.ts";
import * as WatchesSql from "../watches/watches-sql.ts";
import { routeDecisions } from "../decisions/decisions-http.ts";
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import { routeSaid } from "../said/said-http.ts";
import * as SaidSql from "../said/said-sql.ts";
import { routeProvenance } from "../provenance/provenance-http.ts";
import { routeRecord } from "../record/record-http.ts";
import * as RecordSql from "../record/record-sql.ts";
import { routeCode } from "../code/code-routes.ts";
import { routePacks } from "../packs/jobs-routes.ts";
import { ownsCommitsPath, routeCommits } from "../commits/commits-http.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as EventsSql from "../events/events-sql.ts";
import { routeIssues } from "../issues/issues-http.ts";
import { routeProjectItems } from "../project-items/project-items-http.ts";
import * as ProjectItemsSql from "../project-items/project-items-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { routePulls } from "../pulls/pulls-http.ts";
import { ownsMergePath, routeMerge } from "../merge/merge-http.ts";
import {
  ownsMergeQueuePath,
  routeMergeQueue,
} from "../merge-queue/merge-queue-http.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsDomain from "../refs/refs-domain.ts";
import * as RetentionSql from "../retention/retention-sql.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as PushHooksSql from "../pushhooks/pushhooks-sql.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
  type OpenedClaims,
} from "@githost/lib/claims";
import { codeVersionOf } from "@githost/lib/code-version";
import { errorText, HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as QueueOps from "@githost/lib/queue-ops";
import * as AuditSql from "@githost/lib/audit-sql";
import * as QueueSql from "@githost/lib/queue-sql";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { portsFromEnv } from "./ports.ts";
import * as RepoActor from "./repo-actor.ts";
import * as Parse from "../issues/issues-parse.ts";
import * as AgentWorkOps from "../agent-work/agent-work-ops.ts";
import * as Messages from "./repo-messages.ts";
import { REPO_ROUTES } from "./repo-routes.ts";
import { can, forgetRoles } from "./can.ts";
import * as MembersOps from "./members-ops.ts";
import * as Members from "./members.ts";
import * as RepoOps from "./repo-ops.ts";
import type * as Repo from "./repo.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as ReplicationSql from "../replication/replication-sql.ts";
import * as RepoSql from "./repo-sql.ts";
import { routeWebhooks } from "../webhooks/webhooks-http.ts";
import * as WebhooksSql from "../webhooks/webhooks-sql.ts";
import * as GitRoutes from "../git/git-routes.ts";
import { routeObjects } from "../objects/objects-http.ts";
import * as ObjectsSql from "../objects/objects-sql.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { RECEIVE_HEADER } from "../git/git-receive.ts";
import { meterRows } from "@githost/lib/row-meter";
import { noteUnnamed } from "@githost/lib/object-name";

/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  // Before every aspect whose triggers write to it.
  ...AuditSql.migrations,
  ...RepoSql.migrations,
  // On the repository's row: after the repo aspect's.
  ...WikiSql.migrations,
  ...WikiIndexSql.migrations,
  ...ActsSql.migrations,
  ...EventsSql.migrations,
  ...RefsSql.migrations,
  ...ProtectionSql.migrations,
  ...IssuesSql.migrations,
  ...ProjectItemsSql.migrations,
  ...PullsSql.migrations,
  ...MergeSql.migrations,
  ...MergeQueueSql.migrations,
  ...DecisionsSql.migrations,
  // Aspects that are gone, their lists kept and ending in a drop (retired-migrations.ts).
  ...REPO_RETIRED,
  ...SaidSql.migrations,
  ...RecordSql.migrations,
  ...CiSql.migrations,
  ...StoredSql.migrations,
  ...ReplicationSql.migrations,
  ...PacksSql.migrations,
  ...ReleasesSql.migrations,
  ...DeploymentsSql.migrations,
  ...WatchesSql.migrations,
  ...SubscriptionsSql.migrations,
  ...OverlapsSql.migrations,
  ...DefaultChecksSql.migrations,
  ...ForksSql.migrations,
  ...ImportsSql.migrations,
  ...ExportSql.migrations,
  ...SearchSql.migrations,
  ...WebhooksSql.migrations,
  ...PushHooksSql.migrations,
  ...SpendSql.migrations,
  ...ObjectsSql.migrations,
  ...RetentionSql.migrations,
  ...MirrorSql.migrations,
  ...SecretScanningSql.migrations,
];

/** A contributing aspect's routes: the rest of the path after its segment. */
type AspectRouter = (
  access: Repo.ContextAccess,
  routing: Routing<Env>,
) => Promise<Response>;

/**
 * Aspects by their first path segment (design/repo.md, "Routes"). collab's aspects (issues,
 * comments, labels, milestones, pulls, reviews, threads, merge-queue, decisions, record, projects,
 * watches, overlaps) and the shell's (ci, push-hooks, webhooks, deliveries, provenance, tree,
 * search, exports, releases, assets, forks, network, git, packs) add their entries as they land.
 */
const ASPECT_ROUTES: Readonly<Record<string, AspectRouter>> = {
  issues: routeIssues,
  // An agent's Inbox telling it heard the comments that mentioned it (issues-routes.ts).
  mentions: routeIssues,
  subscriptions: routeIssues,
  labels: routeIssues,
  milestones: routeIssues,
  "project-items": routeProjectItems,
  // The merge aspect's routes live under /pulls/:n (merge-routes.ts); the rest are pulls'.
  pulls: (access, routing) =>
    ownsMergePath(routing.url.pathname)
      ? routeMerge(access, routing)
      : ownsMergeQueuePath(routing.url.pathname)
        ? routeMergeQueue(access, routing)
        : routePulls(access, routing),
  "merge-queue": routeMergeQueue,
  decisions: routeDecisions,
  statuses: routeSaid,
  agents: routeSaid,
  record: routeRecord,
  provenance: routeProvenance,
  "push-hooks": routePushHooks,
  spend: routeSpend,
  // POST /commits is the commits aspect's; GET /commits/:oid/pulls is the pulls aspect's.
  commits: (access, routing) =>
    ownsCommitsPath(routing.request.method, routing.url.pathname)
      ? routeCommits(access, routing)
      : routePulls(access, routing),
  git: GitRoutes.routeGit,
  objects: routeObjects,
  code: routeCode,
  ci: routeCi,
  keys: routeKeys,
  codespaces: routeCodespaces,
  mirror: routeMirror,
  packs: routePacks,
  protection: routeProtection,
  rules: routeProtection,
  "secret-scanning": routeSecretScanning,
  releases: routeReleases,
  deployments: routeDeployments,
  environments: routeDeployments,
  watches: routeWatches,
  subscription: routeSubscriptions,
  subscribers: routeSubscriptions,
  overlaps: routeOverlaps,
  forks: routeForks,
  wiki: routeWiki,
  imports: routeImports,
  webhooks: routeWebhooks,
  export: routeExport,
  "export-restore": routeRestore,
};

/** The service claims construction takes: repo's own create (RepoService). */
const CONSTRUCT = { iss: ["repo"], purpose: "construct" } as const;
/** Account's retire hand-back and its deletion saga (auth → repo). */
const FROM_AUTH_RETIRE = { iss: ["auth"], purpose: "retire" } as const;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const methodNotAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method not allowed",
  });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** Read a JSON body, or a contract error (400) when it isn't one. */
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

class RepoDomain extends DurableObject<Env> {
  context: Repo.Context | undefined;
  /** The ports the context carries: built once from env, or given by a test. */
  ports: Repo.Ports | undefined;
  /**
   * The schema, checked once per wake (lib/migrate.ts Schema): a deploy's migrations run with no
   * export snapshot in their way (ExportOps.migrate).
   */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Repo", ctx.id);
    this.context = undefined;
    this.ports = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS, {
      apply: ExportOps.migrate,
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const routing: Routing<Env> = {
      env: this.env,
      url,
      path: url.pathname,
      request,
    };
    try {
      let response: Response;
      try {
        response = await this.route(routing);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status === 500)
          console.error(`${routing.path}: ${errorText(error)}`, error);
        response = toHttpErrorResponse(error);
      } finally {
        if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      }
      return response;
    } finally {
      if (this.context !== undefined)
        await QueueOps.scheduleNextAlarm(this.context, Date.now());
    }
  }

  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    try {
      await QueueOps.drain<Repo.Context, Messages.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "repo:r" + String(context.entity.repoId),
        ...QueueOps.drainBudget<Repo.Context, Messages.Message>(
          ALARM_BUDGETS.RepoDomain,
          Messages.policies,
          Messages.receive,
        ),
        policies: Messages.policies,
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      if (RepoActor.deletionDone(context)) {
        // The delete saga's part 6: every external resource is gone, so the object's own storage
        // goes last (backend-domain), the alarm and the queue with it.
        await this.ctx.storage.deleteAll();
        QueueOps.forget(context);
        this.context = undefined;
        this.schema.forget();
      } else await QueueOps.scheduleNextAlarm(context, Date.now());
    }
  }

  /** The Domain's context if constructed (whatever its state), else undefined. */
  initContext(): Repo.Context | undefined {
    // Never constructed (or wiped): nothing to read, and nothing written; the schema is checked
    // once per wake (lib/migrate.ts Schema).
    if (!this.schema.built()) return undefined;
    const entity = RepoSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = entity;
      return this.context;
    }
    this.context = {
      env: this.env,
      state: this.ctx,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      entity,
      activeStream: undefined,
      ports: this.portsOf(),
    };
    // Once a wake: branches open before overlaps kept rows get theirs. A fetch or alarm arms the alarm.
    OverlapsOps.backfill(this.context, Date.now());
    return this.context;
  }

  /** The ports: the Worker's own, unless a test set fakes before the first call. */
  portsOf(): Repo.Ports {
    this.ports ??= portsFromEnv(this.env, Reflect.get(this.ctx, "exports"));
    return this.ports;
  }

  async route(routing: Routing<Env>): Promise<Response> {
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    // A push's commit may come after its claim's 60 s life: it presents the claim its start
    // recorded, and the claims are read as of that start (signatures still checked).
    const token = bearerOf(routing.request);
    const startedAt = await this.receiveStartedAt(routing, token);
    const opened = await getAuthClaims(routing.request, {
      keys,
      self: "repo",
      whileStopped,
      ...(startedAt === undefined ? {} : { now: startedAt }),
    });
    const [segment, rest] = nextPathSegment(routing.path);
    if (segment === undefined) return this.routeRoot(routing, opened);
    // Which code answers (serving.ts), whatever the repository's state and before it's read.
    if (segment === "version" && isPathEnd(rest)) {
      requireAccepted(
        matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
          .route,
        opened,
      );
      return json(codeVersionOf(this.env.VERSION, this.env.GITHOST_COMMIT));
    }
    if ((segment === "restore" || segment === "purge") && isPathEnd(rest))
      return this.routeDeleted(routing, opened, segment);
    // Point-in-time recovery (S(api, admin)): before the object reads its own state, which may be
    // what went wrong.
    if (segment === "pitr") {
      requireAccepted(
        matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
          .route,
        opened,
      );
      return isPathEnd(rest)
        ? await postPitr(this.ctx, routing.request)
        : postPitrRestart(this.ctx);
    }
    const context = this.initContext();
    if (context === undefined) {
      // A wiki purged already says so: code from before this route answers 404 for a wiki that's there.
      if (routing.path === "/wiki/purge")
        throw new HttpError({ status: 410, type: "gone", message: "Gone" });
      return notFound();
    }
    // Between a repository and its wiki, whatever the state: a deleted one's wiki has to hear it, and
    // hear that it's back, or gone for good. The table's row decides who may call.
    if (BETWEEN_WIKI.has(routing.path))
      return routeWiki(
        { context, claims: opened?.claims, iss: opened?.iss },
        { ...routing, path: rest },
      );
    // A wiki is what its repository is now (1). Forgetting held roles needs none of it.
    if (segment !== "roles") await WikiOps.follow(context);
    if (context.entity.state !== "live") return notFound();
    const access: Repo.ContextAccess = {
      context,
      claims: opened?.claims,
      iss: opened?.iss,
      ...((routing.path === RECEIVE_START ||
        IMPORT_FINISH.test(routing.path)) &&
      token !== undefined
        ? { sealHash: await sha256Hex(token) }
        : {}),
    };
    const next: Routing<Env> = { ...routing, path: rest };
    try {
      return await this.routeLive(segment, access, next, routing, opened);
    } catch (error) {
      // A signed-out caller a route doesn't take learns nothing a missing repository wouldn't tell:
      // a public one's route asks for credentials (401, as GitHub's), any other is 404.
      if (
        opened === undefined &&
        error instanceof HttpError &&
        error.status === 401 &&
        context.entity.visibility !== "public"
      )
        notFound();
      throw error;
    }
  }

  /** A live repository's routes, after its state is read. */
  private async routeLive(
    segment: string,
    access: Repo.ContextAccess,
    next: Routing<Env>,
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
  ): Promise<Response> {
    const { context } = access;
    switch (segment) {
      case "roles":
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        if (routing.path === "/roles/changed") {
          const change = Members.parse(await routing.request.json());
          if (change === null)
            throw new HttpError({
              status: 400,
              type: "validation",
              message: "the body is a collaborator's change",
            });
          MembersOps.changed(context, change, Date.now());
        } else forgetRoles(context);
        return new Response(null, { status: 204 });
      case "facts":
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        context.storage.transactionSync(() => {
          const now = Date.now();
          if (context.entity.settings.archived)
            ReplicationOps.recordFacts(context, now);
          DefaultChecksOps.begin(context, now);
        });
        return new Response(null, { status: 204 });
      case "agent-work": {
        const { route, params } = matchRoute(
          REPO_ROUTES,
          routing.request.method,
          routing.url.pathname,
        );
        requireAccepted(route, opened);
        return json(
          AgentWorkOps.held(access, Parse.numberParam(params, "agentId")),
        );
      }
      case "hand-back": {
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        const body = Messages.parseHandBack(await readJson(routing.request));
        return json(await AgentWorkOps.handBack(access, body, Date.now()));
      }
      case "transfer":
        return this.routeTransfer(access, next, opened);
      case "events":
        return this.routeEvents(access, next);
      case "log":
      case "refs":
        // The table's row decides who may call (route-guard.ts), as for the aspects' routes.
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        return segment === "log"
          ? RefsDomain.routeLog(access, next, opened)
          : RefsDomain.routeRefs(access, next, opened);
    }
    const aspect = Object.hasOwn(ASPECT_ROUTES, segment)
      ? ASPECT_ROUTES[segment]
      : undefined;
    if (aspect === undefined) return notFound();
    return aspect(access, next);
  }

  /**
   * When `POST /git/receive/commit` or an import's `POST /imports/:id/commit` names a live receive
   * (x-githost-receive) whose start recorded this same claim token: that start's time, to read the
   * claims as of. Else undefined (now). An import's engine step outlasts a seal's 60 s as a long
   * push's does.
   */
  private async receiveStartedAt(
    routing: Routing<Env>,
    token: string | undefined,
  ): Promise<number | undefined> {
    if (
      (routing.path !== RECEIVE_COMMIT && !IMPORT_COMMIT.test(routing.path)) ||
      token === undefined
    )
      return undefined;
    const id = routing.request.headers.get(RECEIVE_HEADER);
    if (id === null) return undefined;
    const context = this.initContext();
    if (context === undefined) return undefined;
    const seal = PacksSql.receiveSeal(context.sql, id, Date.now());
    if (seal === undefined) return undefined;
    return seal.sealHash === (await sha256Hex(token))
      ? seal.startedAt
      : undefined;
  }

  /** `/`: construct, view, edit, delete. */
  async routeRoot(
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
  ): Promise<Response> {
    const now = Date.now();
    if (routing.request.method === "POST") {
      requireService(opened, CONSTRUCT);
      this.schema.build();
      const body = await readJson(routing.request);
      const { def, reservationId, fork, act, makers, cause, restorer } =
        Messages.parseConstruct(body);
      const made = RepoOps.constructRepo(
        { storage: this.ctx.storage, sql: this.ctx.storage.sql },
        def,
        reservationId,
        now,
        fork === null ? null : { init: fork, act },
        makers,
        cause,
        restorer,
      );
      const context = this.initContext();
      // The owner's Tenant learns the repository now (1), not on the alarm: until it does, it
      // answers no role here, so an org's member couldn't read what they just created (and a
      // repository the create answers 201 for must read at once). A failure stays queued.
      if (context !== undefined) await ReplicationOps.fanoutNow(context);
      return json(made, 201);
    }
    const context = this.initContext();
    if (context === undefined) return notFound();
    await WikiOps.follow(context);
    if (context.entity.state !== "live") return notFound();
    requireAccepted(
      matchRoute(REPO_ROUTES, routing.request.method, "/").route,
      opened,
    );
    const access: Repo.ContextAccess = {
      context,
      claims: opened?.claims,
      iss: opened?.iss,
    };
    switch (routing.request.method) {
      case "GET":
        return json(await RepoOps.viewRepo(access));
      case "PATCH": {
        const edit = Messages.parseEdit(await readJson(routing.request));
        return json(await RepoOps.editRepo(access, edit, now));
      }
      case "DELETE":
        await RepoOps.removeRepo(access, now);
        return new Response(null, { status: 204 });
      default:
        return methodNotAllowed();
    }
  }

  /** `/restore`, `/purge`: a deleted repository's own routes, past the gate that hides it. */
  async routeDeleted(
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
    segment: "restore" | "purge",
  ): Promise<Response> {
    const context = this.initContext();
    // A wiki is deleted, brought back and purged with its repository, never by itself.
    if (context === undefined || context.entity.wikiOf !== null)
      return notFound();
    requireAccepted(
      matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
        .route,
      opened,
    );
    const access: Repo.ContextAccess = {
      context,
      claims: opened?.claims,
      iss: opened?.iss,
    };
    if (segment === "restore")
      return json(await RepoOps.restoreRepo(access, Date.now()));
    // The name the caller confirmed, when it says one: a stale form never purges another repository.
    const body: unknown =
      routing.request.headers.get("content-type")?.includes("json") === true
        ? await readJson(routing.request)
        : null;
    const named =
      typeof body === "object" && body !== null && "name" in body
        ? body.name
        : undefined;
    await RepoOps.purgeRepo(
      access,
      Date.now(),
      typeof named === "string" ? named : undefined,
    );
    return new Response(null, { status: 202 });
  }

  /** `/transfer`: from a front (an admin's transfer) or from auth (retire's hand-back). */
  async routeTransfer(
    access: Repo.ContextAccess,
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
  ): Promise<Response> {
    if (!isPathEnd(routing.path)) return notFound();
    if (routing.request.method !== "POST") return methodNotAllowed();
    const t = Messages.parseTransfer(await readJson(routing.request));
    if (t.reason === "retire") requireService(opened, FROM_AUTH_RETIRE);
    else
      requireService(opened, {
        iss: ["api", "mcp", "web"],
        purpose: "transfer",
      });
    const bytes = 0;
    return json(await RepoOps.transferRepo(access, t, bytes, Date.now()));
  }

  /**
   * `/events?after=&limit=`: the repository's recent events as recorded, for who may write here
   * (they name commits a forced push or a deletion took back). Readers read the feed's.
   */
  async routeEvents(
    access: Repo.ContextAccess,
    routing: Routing<Env>,
  ): Promise<Response> {
    if (!isPathEnd(routing.path)) return notFound();
    if (routing.request.method !== "GET") return methodNotAllowed();
    await can(access, "contents:write");
    const after = Number(routing.url.searchParams.get("after") ?? "0");
    const limit = Math.min(
      100,
      Number(routing.url.searchParams.get("limit") ?? "100"),
    );
    if (
      !Number.isSafeInteger(after) ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "Bad after or limit",
      });
    const items = EventsSql.selectAfter(access.context.sql, after, limit);
    const last = items.at(-1);
    return json({
      items,
      next:
        items.length === limit && last !== undefined ? String(last.seq) : null,
    });
  }
}

export type { AspectRouter };
// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(RepoDomain);

export { RepoDomain, ASPECT_ROUTES, MIGRATIONS };

/** What passes between a repository and its wiki (wiki-port.ts), whatever the state of either. */
const BETWEEN_WIKI: ReadonlySet<string> = new Set([
  "/wiki/state",
  "/wiki/sync",
  "/wiki/purge",
  "/wiki/shared",
]);
const RECEIVE_START = "/git/receive/start";
const RECEIVE_COMMIT = "/git/receive/commit";
const IMPORT_FINISH =
  /^\/imports\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/finish$/;
const IMPORT_COMMIT =
  /^\/imports\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/commit$/;

/** The bearer token of `request`, if any. */
function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("Authorization");
  const token =
    header === null ? undefined : /^Bearer (.+)$/i.exec(header)?.[1]?.trim();
  return token === undefined || token === "" ? undefined : token;
}

/** SHA-256 of `s`, as hex. */
async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
