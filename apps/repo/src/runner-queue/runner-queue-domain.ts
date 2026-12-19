// The RunnerQueue Domain's Durable Object (backend-domain): one per registered runner, `r<runnerId>`.
// Program design: design/runner-queue.md; its routes are runner-queue-routes.ts, which drive the
// edge.
//
// The edge, in order: read the claims once (addressed to this object); match the route and check
// the claims against its `accepts`; a queue not constructed answers 404 to everything but `POST /`;
// then the caller is checked against the row: the owner (a person, an org's owner, or the owner's
// agent with a fresh grant), the runner (its seal names this runner and its owner, and the row
// isn't revoked), or a service (whose job names the row's owner). Errors become responses, an
// unread body is drained, and the `finally` arms the alarm from the actor queue.
//
// A person's computer holds a Hibernatable WebSocket (`GET /socket`, link/link-ops.ts) and is handed
// its jobs down it; whether that socket is open is whether it's online, and its closing or going silent
// is how a silent death is seen (MECHANISMS.md §8). A container's githostd still takes over HTTP, and
// api's take waits on `GET /channel`, which says "ready". The fetch path makes no outside call but the owner check's one
// Tenant read. Moves go to the outbox, and only the alarm's drain sends them.
//
// Interleaving
// - await getAuthClaims: not storage, so the input gate opens. After it, initContext re-reads.
// - await the owner check (a Tenant read): after it, initContext re-reads the row.
// - await the alarm's drain: one message at a time; requests interleave at its send.
// - Every write runs in one transactionSync.
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { ALARM_BUDGETS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import {
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
} from "@githost/lib/claims";
import { largerSize } from "@githost/lib/codespace-machines";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import type { WebSocket } from "@cloudflare/workers-types";
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import { isService, matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as BootActor from "./boot/boot-actor.ts";
import * as Minutes from "./boot/minutes.ts";
import * as CutOps from "./boot/cut-ops.ts";
import * as ForgetActor from "./boot/forget-actor.ts";
import * as BootSql from "./boot/boot-sql.ts";
import * as JobsOps from "./jobs/jobs-ops.ts";
import * as JobsSql from "./jobs/jobs-sql.ts";
import * as UnansweredActor from "./jobs/unanswered-actor.ts";
import * as UntakenActor from "./jobs/untaken-actor.ts";
import * as AnswerActor from "./jobs/answer-actor.ts";
import * as MachineOps from "./machine-ops.ts";
import * as DiskOps from "./disk/disk-ops.ts";
import * as LinkActor from "./link/link-actor.ts";
import * as LinkOps from "./link/link-ops.ts";
import * as OutboxActor from "./outbox/outbox-actor.ts";
import * as OutboxSql from "./outbox/outbox-sql.ts";
import type * as Ctx from "./runner-queue-context.ts";
import * as Parse from "./runner-queue-parse.ts";
import { portsFromEnv } from "./runner-queue-ports.ts";
import { RUNNER_QUEUE_ROUTES } from "./runner-queue-routes.ts";
import * as RunnerSql from "./runner-queue-sql.ts";
import * as RunnerQueue from "./runner-queue.ts";
import * as SessionsOps from "./sessions/sessions-ops.ts";
import * as SessionsSql from "./sessions/sessions-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";

/** Every aspect's migrations, in the order they apply. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  ...RunnerSql.migrations,
  ...JobsSql.migrations,
  ...SessionsSql.migrations,
  ...OutboxSql.migrations,
  ...OutboxSql.causesMigrations,
  ...OutboxSql.cutMigrations,
  ...SessionsSql.ranMigrations,
  ...BootSql.migrations,
];

/** The Domain's messages: the outbox's send, and a `container` runner's boot. */
type RunnerQueueMessage =
  | OutboxActor.Message
  | BootActor.Message
  | ForgetActor.Message
  | UntakenActor.Message
  | AnswerActor.Message
  | MachineOps.Message
  | UnansweredActor.Message
  | LinkActor.Message;

async function receive(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: RunnerQueueMessage,
): Promise<void> {
  switch (message.type) {
    case "outbox/send":
      return OutboxActor.receive(access, message);
    case "boot/ask":
      return BootActor.receive(access, message);
    case "boot/forget":
      return ForgetActor.receive(access, message);
    case "jobs/untaken":
      return UntakenActor.receive(access, message);
    case "jobs/answer":
      return AnswerActor.receive(access, message);
    case "machine/tell":
      return MachineOps.receive(access, message);
    case "jobs/unanswered":
      return UnansweredActor.receive(access, message);
    case "link/lost":
      return LinkActor.receive(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const POLICIES: Queue.Policies<RunnerQueueMessage> = {
  ...OutboxActor.policies,
  ...BootActor.policies,
  ...ForgetActor.policies,
  ...UntakenActor.policies,
  ...AnswerActor.policies,
  ...MachineOps.policies,
  ...UnansweredActor.policies,
  ...LinkActor.policies,
};

/** `size` raised to `least`, when either is said. */
const atLeast = (
  size: AgentSize | undefined,
  least: AgentSize | undefined,
): AgentSize | undefined =>
  size === undefined
    ? least
    : least === undefined
      ? size
      : largerSize(size, least);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

class RunnerQueueDomain extends DurableObject<Env> {
  context: Ctx.Context | undefined;
  /** The ports the context carries: built once from env, or given by a test. */
  ports: Ctx.Ports | undefined;
  /** When the runner last asked for work, ms, since this object started: `context.entity` was read before. */
  askedAt: number | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("RunnerQueue", ctx.id);
    this.context = undefined;
    this.ports = undefined;
    this.askedAt = undefined;
    // A runner's ping is answered by the runtime, without waking the object; the watch reads its time.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(LinkOps.PING, LinkOps.PONG),
    );
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 500)
        console.error(error);
      return toHttpErrorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      if (this.context !== undefined) await this.schedule(this.context);
    }
  }

  /** The next alarm: the queue's, or the watch's while a runner is connected. */
  async schedule(context: Ctx.Context, watchAt?: number): Promise<void> {
    const now = Date.now();
    const at =
      watchAt ??
      LinkOps.nextWatch(context, now, await context.storage.getAlarm());
    await QueueOps.scheduleNextAlarm(context, now, at);
  }

  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    let watchAt: number | undefined;
    try {
      watchAt = LinkOps.watch(context, Date.now());
      await QueueOps.drain<Ctx.Context, RunnerQueueMessage>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "runner-queue:" + RunnerQueue.objectName(context.entity),
        ...QueueOps.drainBudget<Ctx.Context, RunnerQueueMessage>(
          ALARM_BUDGETS.RunnerQueueDomain,
          POLICIES,
          receive,
        ),
        policies: POLICIES,
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      await this.schedule(context, watchAt);
    }
  }

  /**
   * The Domain's context if constructed, else undefined. A queue nobody constructed has no schema
   * and gets none here (lib/migrate.ts Schema): a stray request writes nothing and is answered 404.
   */
  initContext(): Ctx.Context | undefined {
    if (!this.schema.built()) return undefined;
    const entity = RunnerSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = SessionsOps.withHeard(entity, this.context.heard);
      return this.context;
    }
    this.ports ??= portsFromEnv(this.env);
    this.context = {
      env: this.env,
      state: this.ctx,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      entity,
      heard: undefined,
      startedAt: Date.now(),
      activeStream: undefined,
      ports: this.ports,
    };
    return this.context;
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, { keys, self: "repo" });
    const { route, params } = matchRoute(
      RUNNER_QUEUE_ROUTES,
      request.method,
      url.pathname,
    );
    requireAccepted(route, opened);
    const key = route.method + " " + route.path;
    if (key === "POST /") return this.construct(request, opened);
    // A `container` runner's first job makes its queue, so it's read before there's one to ask.
    const enqueued =
      key === "POST /jobs"
        ? Parse.parseEnqueue(await readObject(request))
        : undefined;
    if (enqueued !== undefined) this.constructContainer(opened, enqueued);
    if (this.initContext() === undefined) return notFound();
    const kind = opened?.claims.kind;
    if (kind === "runner") this.requireRunner(opened, key !== "GET /");
    else if (!isService(opened)) {
      const row = this.context?.entity;
      if (row === undefined) return notFound();
      await this.requireOwner(opened, row.ownerId, row.ownerType);
    }
    const context = this.initContext();
    if (context === undefined) return notFound();
    const now = Date.now();
    const storage = context.storage;
    switch (key) {
      case "GET /":
        return json(this.view(context));
      case "POST /revoke": {
        // auth's seal, from its actor queue after it revoked the runner's row: for this owner only.
        if (isService(opened) && !this.actsForOwner(opened, context.entity))
          return notFound();
        const entity = storage.transactionSync(() =>
          RunnerSql.revoke(context.sql, now),
        );
        if (entity !== undefined)
          context.entity = SessionsOps.withHeard(entity, context.heard);
        LinkOps.removed(context, now);
        return noContent();
      }
      case "PUT /capacity": {
        const capacity = Parse.parseCapacity(await readObject(request));
        const entity = storage.transactionSync(() =>
          RunnerSql.setCapacity(context.sql, capacity),
        );
        if (entity !== undefined)
          context.entity = SessionsOps.withHeard(entity, context.heard);
        LinkOps.offer(context, Date.now());
        return json(context.entity);
      }
      case "POST /jobs": {
        if (enqueued === undefined) return notFound();
        const answer = storage.transactionSync(() => {
          const queued = JobsOps.enqueue(context, enqueued, now);
          BootActor.queueAsk(context, now);
          if (["start", "resume", "fresh"].includes(enqueued.spec.kind))
            UntakenActor.queueDeadline(context, queued.jobId, now);
          if (["stop", "retire"].includes(enqueued.spec.kind))
            UnansweredActor.queueBound(context, queued.jobId, now);
          return queued;
        });
        LinkOps.offer(context, Date.now());
        return json(answer, 201);
      }
      case "GET /machine/:op":
      case "PUT /machine/file":
      case "POST /machine/down":
        return await this.machine(
          request,
          context,
          opened,
          key === "PUT /machine/file"
            ? "file"
            : key === "POST /machine/down"
              ? "down"
              : (params.op ?? ""),
        );
      case "GET /channel":
        return this.channel(request, context);
      case "GET /socket":
        return this.socket(request, context);
      case "POST /jobs/take": {
        // The size of the container asking, when it says (GITHOST_SIZE): a start asking another waits
        // for one of its size (jobs-ops.ts `resizing`).
        const asked: unknown =
          request.headers.get("Content-Type")?.includes("json") === true
            ? Reflect.get(Object(await readObject(request)), "size")
            : undefined;
        const size = isAgentSize(asked) ? asked : undefined;
        RunnerSql.asked(context.sql, now);
        this.askedAt = now;
        // A githostd asking for work is a container that's up: one whose boot's answer was lost, and whose
        // machine was last told gone, is Starting again, so its reports count (machine-ops.ts noteReport).
        const gone = context.entity.machineState;
        if (gone === "Shutdown" || gone === "Failed")
          await MachineOps.noteAsked(context, now);
        // Before the transaction: a silent socket found here is closed, and its leaving written.
        const connected = LinkOps.online(context, now);
        return json(
          storage.transactionSync(() => {
            // It asked for work, so its container is up: the boot is settled.
            BootSql.settle(context.sql);
            return JobsOps.take(context, now, connected, size);
          }),
        );
      }
      case "POST /jobs/:jobId/ack": {
        const result = Parse.parseResult(await readObject(request));
        const jobId = params.jobId ?? "";
        const answer = storage.transactionSync(() =>
          JobsOps.ack(context, jobId, result, now),
        );
        LinkOps.offer(context, Date.now());
        return json(answer);
      }
      case "PUT /sessions/:sessionId/state": {
        const body = Parse.parseState(await readObject(request));
        const sessionId = params.sessionId ?? "";
        const out = storage.transactionSync(() =>
          body.machineStopped === true
            ? CutOps.stopped(context, sessionId, now)
            : SessionsOps.sessionState(context, sessionId, body, now),
        );
        if (!out.found) return notFound();
        if (out.moved !== undefined) LinkOps.offer(context, Date.now());
        return noContent();
      }
      case "GET /sessions/:sessionId/agent": {
        const s = SessionsSql.selectSession(
          context.sql,
          params.sessionId ?? "",
        );
        return s === undefined ? notFound() : json({ agentId: s.agentId });
      }
      case "POST /report": {
        const report = Parse.parseReport(await readObject(request));
        const out = storage.transactionSync(() =>
          SessionsOps.reconcile(context, report, now),
        );
        if (out.moved.length > 0) LinkOps.offer(context, Date.now());
        if (context.entity.kind === "container") {
          await MachineOps.noteReport(context, report, now);
          await BootActor.renewPlace(context, now);
        }
        if (report.disk_free !== undefined)
          await DiskOps.noteFree(
            context,
            report.disk_free,
            report.disk_total,
            now,
          );
        return json(out.answer);
      }
      case "POST /ran": {
        const ran = Parse.parseRan(
          Reflect.get(await readObject(request), "ran"),
        );
        if (context.entity.agentId !== null)
          await context.ports.chargeMinutes(
            context.entity.ownerId,
            Minutes.minutesCharge(context.entity.runnerId, ran, false),
          );
        return noContent();
      }
      case "POST /ended": {
        const { cut, ran } = Parse.parseEnded(await readObject(request));
        // Its minutes first: a charge that fails answers an error, and the engine tells it again,
        // charged once by its key, before anything here moves.
        if (ran !== undefined && context.entity.agentId !== null)
          await context.ports.chargeMinutes(
            context.entity.ownerId,
            Minutes.minutesCharge(context.entity.runnerId, ran, true),
          );
        const moved = storage.transactionSync(() => {
          // A container's githostd is gone with it, and so is any job it had taken and not answered:
          // offered again now, with a container booted to take it, rather than left until SILENT_MS
          // fails it ("took it and never answered") and its session is left refused. Once for each
          // container: an end told again must not free what the next container has taken since.
          // The next container's wait to be asked for its work starts now, not when the lease lapsed:
          // the end is heard up to SILENT_BUSY_MS after, and it gets its own GIVE_UP_MS to boot.
          if (
            context.entity.kind === "container" &&
            ran !== undefined &&
            RunnerSql.endedFirst(context.sql, ran.start) &&
            // A job it was held back from (another size, jobs-ops.ts `resizing`) was never taken, so
            // it isn't released, but it waits all the same: the next container is booted for it too.
            (JobsOps.releaseHeld(context, now) > 0 ||
              JobsSql.countQueued(context.sql, now) > 0)
          ) {
            BootSql.settle(context.sql);
            BootActor.queueAsk(context, now);
          }
          return [
            // Before the reconcile, which would put them to sleep as if they'd finished.
            ...(cut === undefined ? [] : CutOps.cutOff(context, cut, now)),
            // A container's githostd always has the plugin: what it last said stands.
            ...SessionsOps.reconcile(
              context,
              {
                sessions: [],
                folders: [],
                budgets: context.entity.budgets ?? true,
                conditions: context.entity.conditions,
              },
              now,
            ).moved,
          ];
        });
        if (moved.length > 0) LinkOps.offer(context, Date.now());
        if (context.entity.kind === "container") {
          await MachineOps.noteGone(context, cut !== undefined, now);
          await BootActor.givePlaceBack(context);
        }
        return noContent();
      }
      default:
        return notFound();
    }
  }

  /** `POST /`: the owner registers the runner; the body must name this object. */
  async construct(
    request: Request,
    opened: OpenedClaims | undefined,
  ): Promise<Response> {
    const def = Parse.parseDef(await readObject(request));
    if (
      !isNamed(
        this.env.RunnerQueueDomain,
        this.ctx.id,
        RunnerQueue.objectName(def),
      )
    )
      throw new HttpError({
        status: 400,
        type: "wrong-runner",
        message: "The body names another runner.",
      });
    await this.requireOwner(opened, def.ownerId, def.ownerType);
    this.schema.build();
    const sql = this.ctx.storage.sql;
    const made = this.ctx.storage.transactionSync(() =>
      RunnerSql.insert(sql, def, Date.now()),
    );
    if (made === undefined)
      throw new HttpError({
        status: 409,
        type: "constructed",
        message: "This runner is already registered.",
      });
    this.initContext();
    return json(made, 201);
  }

  /**
   * A person in this container runner's agent's machine (program#394): auth decided they may, and acts
   * for the agent. Only a `container` runner, and only for its own agent; carried to its container. A
   * computer of someone's is theirs to reach: 409 `own-computer`, so the page can say so to whoever auth
   * let in, rather than that the agent isn't theirs.
   */
  async machine(
    request: Request,
    context: Ctx.Context,
    opened: OpenedClaims | undefined,
    op: string,
  ): Promise<Response> {
    const row = context.entity;
    const claims = opened?.claims;
    if (
      opened?.iss !== "auth" ||
      claims?.kind !== "service" ||
      claims.acting.kind !== "for" ||
      row.revokedAt !== null
    )
      return notFound();
    if (row.kind !== "container")
      throw new HttpError({
        status: 409,
        type: "own-computer",
        message: "It runs on someone's own computer, not in a codespace",
      });
    if (row.agentId === null || claims.acting.id !== row.agentId)
      return notFound();
    return await context.ports.machine(
      { runnerId: row.runnerId, agentId: row.agentId },
      op,
      request,
    );
  }

  /**
   * A `container` runner's queue, made with its first job: auth chose the runner at its owner and
   * says whose it is. Nothing when the queue exists, or the job isn't for a container. Anyone else
   * naming one changes nothing, and is answered as for any queue that isn't there.
   */
  constructContainer(
    opened: OpenedClaims | undefined,
    body: RunnerQueue.EnqueueBody,
  ): void {
    const made = body.container;
    if (made === undefined || opened?.iss !== "auth" || !isService(opened))
      return;
    if (
      !isNamed(
        this.env.RunnerQueueDomain,
        this.ctx.id,
        RunnerQueue.objectName(made),
      )
    )
      throw new HttpError({
        status: 400,
        type: "wrong-runner",
        message: "The body names another runner.",
      });
    this.schema.build();
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      const inserted = RunnerSql.insert(
        sql,
        {
          runnerId: made.runnerId,
          ownerId: body.ownerId,
          ownerType: made.ownerType,
          name: made.name,
          kind: "container",
          capacity: 1,
          agentId: body.agentId,
          size: atLeast(made.size, made.sizeAtLeast),
          image: made.image,
        },
        Date.now(),
      );
      // A size or image asked of a container that has one: its next start is that. Only the row's own
      // agent's start may change it, so another's job (refused later) changes nothing. A size it needs
      // at least (its devcontainer's) raises what it has, and never lowers it.
      const row = inserted === undefined ? RunnerSql.select(sql) : undefined;
      if (row !== undefined && row.agentId === body.agentId) {
        const size = atLeast(
          made.size ?? row.size ?? undefined,
          made.sizeAtLeast,
        );
        if (size !== undefined && size !== row.size)
          RunnerSql.setSize(sql, size);
        if (made.image !== undefined) RunnerSql.setImage(sql, made.image);
      }
    });
  }

  /**
   * The owner, or 404: the person on the row, or an owner of the org on the row (one read of its
   * Tenant). Never an agent, even its owner's: a runner runs its owner's agents' sessions, so only
   * the person registers, sizes or revokes it, as auth's runner routes hold (and main's did). The
   * runner itself may revoke only its own queue, on its seal, as it removes itself (requireRunner).
   */
  async requireOwner(
    opened: OpenedClaims | undefined,
    ownerId: number,
    ownerType: "User" | "Organization",
  ): Promise<void> {
    const c = opened?.claims;
    this.ports ??= portsFromEnv(this.env);
    const ports = this.ports;
    if (c?.kind === "user") {
      if (
        ownerType === "User"
          ? c.id === ownerId
          : (await ports.orgOwners(ownerId, [c.id])).includes(c.id)
      )
        return;
    }
    notFound();
  }

  /** Whether a service seal is auth's acting for `row`'s owner. */
  actsForOwner(
    opened: OpenedClaims | undefined,
    row: RunnerQueue.Val,
  ): boolean {
    const c = opened?.claims;
    return (
      opened?.iss === "auth" &&
      c?.kind === "service" &&
      c.acting.kind === "for" &&
      c.acting.id === row.ownerId
    );
  }

  /**
   * The runner: its seal names this runner and the owner on the row (the notebook's conditions;
   * aud was checked when the claims were read). A revoked runner may still read its view, and
   * nothing else.
   */
  requireRunner(opened: OpenedClaims | undefined, live: boolean): void {
    const c = opened?.claims;
    const row = this.context?.entity;
    if (
      c?.kind !== "runner" ||
      row === undefined ||
      c.runner !== row.runnerId ||
      c.owner !== row.ownerId
    )
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "This seal is for another runner",
      });
    if (live && row.revokedAt !== null)
      throw new HttpError({
        status: 403,
        type: "revoked",
        message: "This runner was removed",
      });
  }

  view(context: Ctx.Context): RunnerQueue.ViewAnswer {
    const sql = context.sql;
    return {
      runner: context.entity,
      sessions: SessionsSql.selectLive(sql).map(SessionsSql.view),
      folders: context.heard?.folders ?? SessionsSql.selectFolders(sql),
      jobs: JobsSql.selectRecent(sql, 20).map(JobsSql.stored),
      openJobs: JobsSql.countOpen(sql),
      jobsPrunedBefore: JobsSql.selectPrunedBefore(sql),
      askedAt: this.askedAt ?? context.entity.askedAt,
      online: LinkOps.online(context),
    };
  }

  /** `GET /channel`: accept the runner's socket and hibernate; say at once if work is ready. */
  channel(request: Request, context: Ctx.Context): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError({
        status: 426,
        type: "upgrade",
        message: "The channel is a WebSocket",
      });
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const queued = JobsSql.countQueued(context.sql, Date.now());
    if (queued > 0) {
      const frame: RunnerQueue.ChannelFrame = { kind: "ready", queued };
      server.send(JSON.stringify(frame));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * `GET /socket`: a self-hosted runner's own socket (link-ops.ts), handed its jobs as they're ready.
   * A container's githostd takes over HTTP instead: its liveness is its Container's. A removed
   * runner's is refused 403, as requireRunner refuses it at the edge, here too since connecting hands
   * it what it held: it's never accepted, so it's handed nothing.
   */
  socket(request: Request, context: Ctx.Context): Response {
    if (context.entity.revokedAt !== null)
      throw new HttpError({
        status: 403,
        type: "revoked",
        message: "This runner was removed",
      });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError({
        status: 426,
        type: "upgrade",
        message: "The socket is a WebSocket",
      });
    if (context.entity.kind === "container")
      throw new HttpError({
        status: 409,
        type: "container",
        message: "A container takes its jobs over HTTP",
      });
    const pair = new WebSocketPair();
    const client = pair[0];
    LinkOps.accept(context, pair[1], Date.now());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Nothing the runner says on a socket matters: a ping is answered by the runtime. */
  override webSocketMessage(): void {}

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    await this.socketGone(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.socketGone(ws, 1006, "error");
  }

  async socketGone(ws: WebSocket, code: number, reason: string): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    try {
      LinkOps.closed(context, ws, code, reason, Date.now());
    } finally {
      await this.schedule(context);
    }
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(RunnerQueueDomain);

export { MIGRATIONS, POLICIES, RunnerQueueDomain };
