// ContainerDomain: one Container githost runs for someone's work, named by that work. An agent's is the
// first kind (program projects/runner/notebooks/hosted.md); its name is its runner's id, so an agent has
// one container at most. The kind decides the image, its size, and what answers it at gateway.internal;
// a CI job could be another (plat-md), which is why nothing here outside `agentStart` says agent.
//
//   POST /boot {kind, runnerId, ownerId, agentId}   have it up (repo's RunnerQueue, `container.boot`)
//     200 {failed}   it's up or starting; how the one before it failed, or null
//     422            it can't be started, and asking again won't help: why
//     501            this githost runs no containers
//     503            not now: why
//
// The container is on the internet, as its agent would be on a person's computer, and holds no
// lasting secret: what needs one goes through ContainerEgress (agent-egress.ts).
import type { DurableObjectState, Fetcher } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import type * as AgentGithost from "./agent-githost.ts";
import type { EngineEnv } from "./cloudflare.ts";
import { GATEWAY_HOST, agentStart } from "./agent-start.ts";
import { StartOnce } from "./container-start.ts";
import * as ContainerLife from "./container-life.ts";

/** repo's seal on a boot, acting for the agent (routes.ts CONTAINER_ROUTES). */
const BOOT = { iss: ["repo"], purpose: "container.boot" } as const;
/** The life's record, in the object's storage. */
const RECORD = "container";

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const isFetcher = (v: unknown): v is Fetcher =>
  (typeof v === "object" || typeof v === "function") &&
  v !== null &&
  typeof Reflect.get(v, "fetch") === "function";

/** The longest an agent's container runs at a stretch, when the setting doesn't say: a day. */
const MAX_MINUTES = 24 * 60;

function maxMsOf(setting: string): number {
  const minutes = setting === "" ? MAX_MINUTES : Number(setting);
  if (!Number.isFinite(minutes) || minutes <= 0)
    throw new Error("AGENT_MAX_MINUTES: a number of minutes, or empty");
  return minutes * 60_000;
}

/** The Worker's own calls out: to githost's public origin, and to Claude. */
function githostOf(env: EngineEnv): AgentGithost.Githost {
  return {
    origin: env.RUNNER_GATEWAY,
    serviceKeys: env.SERVICE_KEYS,
    claudeKeys: env.CLAUDE_KEYS,
    claudeApi: env.CLAUDE_API,
    claudeToken: {
      account: env.CLAUDE_TOKEN_ACCOUNT,
      // A value piped into a secret often ends in a newline. A header drops it, and then the door
      // would look in answers for a token nobody sent.
      token: env.CLAUDE_TOKEN?.trim(),
    },
    send: (request) => fetch(request),
  };
}

class ContainerDomain extends DurableObject<EngineEnv> {
  private readonly starts = new StartOnce();
  /** Undefined where no Container is bound (local development, tests, an instance without them). */
  private readonly life: ContainerLife.ContainerLife | undefined;

  constructor(ctx: DurableObjectState, env: EngineEnv) {
    super(ctx, env);
    const { container } = ctx;
    if (container === undefined) return;
    const { kv } = ctx.storage;
    const life = new ContainerLife.ContainerLife({
      container,
      start: (of, claude) =>
        this.starts.ready(container, {
          name: "ContainerDomain",
          out: { host: GATEWAY_HOST, egress: () => this.egress(of) },
          internet: true,
          options: () =>
            Promise.resolve(
              agentStart(container.images["agent"], env.RUNNER_GATEWAY, claude),
            ),
          idleMs: ContainerLife.INACTIVE_MS,
          healthy: null,
          waitsMs: [],
        }),
      forget: () => {
        this.starts.forget();
      },
      read: () => kv.get<ContainerLife.Record>(RECORD),
      write: (record) => {
        kv.put(RECORD, record);
      },
      alarmAt: (ms) =>
        ms === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(ms),
      now: () => Date.now(),
      maxMs: maxMsOf(env.AGENT_MAX_MINUTES),
      githost: githostOf(env),
    });
    this.life = life;
    // Cloudflare stops a container shortly after its object goes idle unless told otherwise, and a
    // restarted object (a deploy, an eviction) has to say it again.
    void ctx.blockConcurrencyWhile(() => life.resume());
  }

  /** ContainerEgress, knowing whose container calls it. */
  private egress(of: AgentGithost.Of): Fetcher {
    const egress: unknown = Reflect.get(this.ctx.exports, "ContainerEgress");
    const fetcher: unknown =
      typeof egress === "function"
        ? Reflect.apply(egress, undefined, [{ props: { of } }])
        : egress;
    if (!isFetcher(fetcher))
      throw new Error("ContainerDomain: no ContainerEgress in ctx.exports");
    return fetcher;
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const { pathname } = new URL(request.url);
      if (pathname !== "/boot")
        throw new HttpError({ status: 404, message: "Not found" });
      if (request.method !== "POST")
        throw new HttpError({ status: 405, message: "POST only" });
      return await this.boot(request);
    } catch (error) {
      return toHttpErrorResponse(error);
    }
  }

  override async alarm(): Promise<void> {
    await this.life?.check();
  }

  private async boot(request: Request): Promise<Response> {
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const { acting } = requireService(
      await getAuthClaims(request, { keys, self: "engine" }),
      BOOT,
    );
    const of = this.bootOf(await request.json());
    if (acting.kind !== "for" || acting.id !== of.agentId)
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "A boot is for the agent its seal acts for",
      });
    if (this.life === undefined)
      throw new HttpError({
        status: 501,
        type: "no-containers",
        message: "this githost runs no containers",
      });
    const booted = await this.life.boot(of);
    switch (booted.kind) {
      case "up":
        return Response.json({ failed: booted.failed });
      case "refused":
      case "retry":
        return Response.json(
          { message: booted.message },
          { status: booted.kind === "refused" ? 422 : 503 },
        );
    }
  }

  /** The body, for this object's own name and whoever it was first booted for. */
  private bootOf(body: unknown): AgentGithost.Of {
    const part = (name: string): unknown => Reflect.get(Object(body), name);
    const [runnerId, ownerId, agentId] = [
      part("runnerId"),
      part("ownerId"),
      part("agentId"),
    ];
    if (
      part("kind") !== "agent" ||
      typeof runnerId !== "string" ||
      runnerId !== this.ctx.id.name ||
      !isId(ownerId) ||
      !isId(agentId)
    )
      throw new HttpError({
        status: 400,
        type: "contract",
        message:
          "A boot is {kind: agent, runnerId, ownerId, agentId}, for this container",
      });
    const before = this.ctx.storage.kv.get<ContainerLife.Record>(RECORD)?.of;
    if (
      before !== undefined &&
      (before.agentId !== agentId || before.ownerId !== ownerId)
    )
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "This container is another agent's",
      });
    return { runnerId, ownerId, agentId };
  }
}

export { ContainerDomain, githostOf };
