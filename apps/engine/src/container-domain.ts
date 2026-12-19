// ContainerDomain: one Container githost runs for someone's work, named by that work. An agent's is the
// first kind (program projects/runner/notebooks/hosted.md); its name is its runner's id, so an agent has
// one container at most. The kind decides the image, its size, and what answers it at gateway.internal;
// a CI job could be another (plat-md), which is why nothing here outside `agentStart` says agent.
//
//   POST /boot {kind, runnerId, ownerId, agentId, size?, image?}   have it up (repo's RunnerQueue,
//                  `container.boot`); `size` and `image` are kept, and the container's next start is them
//     200 {failed}   it's up or starting; how the one before it failed, or null
//     422            it can't be started, and asking again won't help: why
//     501            this githost runs no containers
//     503            not now: why
//   POST /forget, the same body    the agent is retired: end it for good and delete its saved folder
//     202            taken; the alarm does it, a page of the folder at a time
//   GET|PUT /machine/<op>?…        a person in the agent's machine (machine-door.ts), under repo's seal
//                  `container.machine` for the agent, who decided they may: carried to githostd's door
//     101 | 2xx     the door's answer (a shell is a WebSocket)
//     409            the machine isn't running
//   POST /machine/down             {stopping}: a person's codespace stop, asked of githostd as an idle
//                  container's is (SIGTERM: it saves and exits); auth sends it only for an asleep agent
//
// The container is on the internet, as its agent would be on a person's computer, and holds no
// lasting secret: what needs one goes through ContainerEgress (agent-egress.ts).
import type { DurableObjectState, Fetcher } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import {
  DEFAULT_AGENT_IMAGE,
  isAgentImage,
  type AgentImage,
} from "@githost/lib/agent-image";
import {
  DEFAULT_AGENT_SIZE,
  isAgentSize,
  type AgentSize,
} from "@githost/lib/agent-size";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { prefixOf } from "./agent-egress.ts";
import type * as AgentGithost from "./agent-githost.ts";
import * as AgentKeys from "./agent-keys.ts";
import * as AgentLogin from "./agent-login.ts";
import * as CodespaceSecrets from "./codespace-secrets.ts";
import type { EngineEnv } from "./cloudflare.ts";
import { GATEWAY_HOST, agentStart, imageOf } from "./agent-start.ts";
import { StartOnce } from "./container-start.ts";
import * as ContainerLife from "./container-life.ts";
import * as MachineDoor from "./machine-door.ts";
import {
  type AgentContainerStandIn,
  SECRET_HEADER,
  standInOf,
} from "./agent-container-stand-in.ts";
import { pipeShell } from "./machine-shell.ts";
import { meterRows } from "@githost/lib/row-meter";

/** repo's seal on a boot, acting for the agent (routes.ts CONTAINER_ROUTES). */
const BOOT = { iss: ["repo"], purpose: "container.boot" } as const;
const FORGET = { iss: ["repo"], purpose: "container.forget" } as const;
const MACHINE = { iss: ["repo"], purpose: "container.machine" } as const;
/** The machine door's key for the container running now (machine-door.ts). */
const DOOR_KEY = "door-key";
/** Set once the agent is retired: "due" until its folder is gone, then "done". */
const FORGOTTEN = "forgotten";
/** Objects deleted at a time: R2's most for one list and one delete. */
const FORGET_PAGE = 1000;
/** Between ending the container and the first page, so its last write has landed. */
const FORGET_AFTER_MS = 10_000;
const FORGET_AGAIN_MS = 60_000;
/** The life's record, in the object's storage. */
const RECORD = "container";
/** The size its next start is, as the last boot that said one asked (lib's agent-size.ts). */
const SIZE = "size";
/** The image its next start runs, as the last boot that said one asked (lib's agent-image.ts). */
const IMAGE = "image";
/**
 * Whose user-level codespace secrets the running container holds (CodespaceSecrets.forStart's userOf), set at
 * every start and deleted when it holds none: a machine call by anyone else is refused (plat-codespaces).
 */
export const SECRETS_OF = "secrets-of";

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
    keys: {
      open: env.KEYS_PRIVATE_KEYS,
      seal: env.KEYS_PUBLIC_KEYS,
    },
    send: (request) => fetch(request),
  };
}

/** Where AgentContainerDoor hands the stand-in's calls out: `/stand-in/egress/<host><path>`. */
const STAND_IN_EGRESS = "/stand-in/egress/";

/** What this object uses of its Container: the platform's has all of it, and so does the stand-in. */
type ContainerOf =
  | NonNullable<DurableObjectState["container"]>
  | AgentContainerStandIn;

class ContainerDomain extends DurableObject<EngineEnv> {
  private readonly starts = new StartOnce();
  private readonly visits = new MachineDoor.Visits();
  /** Undefined where no Container is bound (local development, tests, an instance without them). */
  private readonly life: ContainerLife.ContainerLife | undefined;
  /** Local development's Container, where one is configured (agent-container-stand-in.ts). */
  private readonly standIn: AgentContainerStandIn | undefined;

  /** The platform's Container, or local development's stand-in; undefined with neither. */
  private get container(): ContainerOf | undefined {
    return this.ctx.container ?? this.standIn;
  }

  constructor(ctx: DurableObjectState, env: EngineEnv) {
    super(ctx, env);
    noteUnnamed("Container", ctx.id);
    this.standIn =
      ctx.container === undefined ? standInOf(env, ctx.id.name) : undefined;
    const container: ContainerOf | undefined = ctx.container ?? this.standIn;
    if (container === undefined) return;
    const { kv } = ctx.storage;
    const life = new ContainerLife.ContainerLife({
      container,
      start: (of, claude) =>
        this.starts.ready(container, {
          name: "ContainerDomain",
          out: {
            hosts: [GATEWAY_HOST, AgentLogin.LOGIN_HOST],
            // A fresh boot id for each start of the Container, made only when it starts (startContainer makes the
            // egress then, and never for one already running): the sign-in is given once per start
            // (agent-login.ts), and a rebuilt object keeps the running Container's.
            egress: () => this.egress(of, crypto.randomUUID()),
          },
          internet: true,
          options: async () => {
            // Before the start, so no call goes out before its host is the key door's.
            const saved = await AgentKeys.agentKeys(
              githostOf(env),
              of,
              env.KEYS_PRIVATE_KEYS,
              AgentKeys.answeredElsewhere([env.RUNNER_GATEWAY, env.CLAUDE_API]),
            );
            const secrets = await CodespaceSecrets.forStart(
              githostOf(env),
              of,
              env.KEYS_PRIVATE_KEYS,
            );
            // Held-back codespace secrets (MECHANISMS.md §9): a stand-in each, their hosts on the same door. Only
            // githost's own hosts are kept from them: a person may hold their model login back toward
            // Anthropic's API, which the agent's commands call directly (Claude Code's own calls go to the
            // gateway, never there).
            const heldBack =
              secrets.held.length === 0 || env.KEYS_PRIVATE_KEYS === undefined
                ? { env: {}, hosts: new Map() }
                : await AgentKeys.keysFor(
                    env.KEYS_PRIVATE_KEYS,
                    { kind: "agent", of },
                    secrets.held,
                    AgentKeys.githostHosts([env.RUNNER_GATEWAY]),
                  ).catch((error: unknown) => {
                    console.error("held-back secrets: left out", error);
                    return { env: {}, hosts: new Map() };
                  });
            const keys = AgentKeys.together(saved, heldBack);
            for (const [host, standIns] of keys.hosts)
              await container.interceptOutboundHttps(
                host,
                AgentKeys.keyDoor(this.ctx.exports, {
                  caller: { kind: "agent", of },
                  host,
                  standIns,
                }),
              );
            if (secrets.userOf === null) kv.delete(SECRETS_OF);
            else kv.put(SECRETS_OF, secrets.userOf);
            const door = MachineDoor.newDoorKey();
            kv.put(DOOR_KEY, door);
            return agentStart(
              imageOf(
                container.images,
                kv.get<AgentImage>(IMAGE) ?? DEFAULT_AGENT_IMAGE,
              ),
              env.RUNNER_GATEWAY,
              claude,
              keys.env,
              kv.get<AgentSize>(SIZE) ?? DEFAULT_AGENT_SIZE,
              CodespaceSecrets.besides(secrets, keys.env),
              door,
            );
          },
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
      // Once it's being forgotten the alarm is that work's.
      alarmAt: (ms) =>
        kv.get(FORGOTTEN) !== undefined
          ? Promise.resolve()
          : ms === null
            ? ctx.storage.deleteAlarm()
            : ctx.storage.setAlarm(ms),
      now: () => Date.now(),
      maxMs: maxMsOf(env.AGENT_MAX_MINUTES),
      githost: githostOf(env),
      visiting: () => this.visits.under(Date.now()),
    });
    this.life = life;
    // Cloudflare stops a container shortly after its object goes idle unless told otherwise, and a
    // restarted object (a deploy, an eviction) has to say it again.
    const standIn = this.standIn;
    void ctx.blockConcurrencyWhile(async () => {
      // The stand-in's `running` is what it last heard, so it asks first (the platform's is current).
      await standIn?.refresh().catch((error: unknown) => {
        console.error(
          "agent container stand-in: not asked",
          ctx.id.name,
          error,
        );
      });
      await life.resume();
    });
  }

  /** ContainerEgress, knowing whose container calls it. */
  private egress(of: AgentGithost.Of, boot: string): Fetcher {
    const egress: unknown = Reflect.get(this.ctx.exports, "ContainerEgress");
    const fetcher: unknown =
      typeof egress === "function"
        ? Reflect.apply(egress, undefined, [{ props: { of, boot } }])
        : egress;
    if (!isFetcher(fetcher))
      throw new Error("ContainerDomain: no ContainerEgress in ctx.exports");
    return fetcher;
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith(STAND_IN_EGRESS) && this.standIn !== undefined)
        return await this.standInEgress(request, pathname);
      if (pathname.startsWith("/machine/"))
        return await this.machine(request, pathname.slice("/machine/".length));
      if (pathname !== "/boot" && pathname !== "/forget")
        throw new HttpError({ status: 404, message: "Not found" });
      if (request.method !== "POST")
        throw new HttpError({ status: 405, message: "POST only" });
      return pathname === "/boot"
        ? await this.boot(request)
        : await this.forget(request);
    } catch (error) {
      return toHttpErrorResponse(error);
    }
  }

  override async alarm(): Promise<void> {
    if (this.ctx.storage.kv.get(FORGOTTEN) === "due")
      await this.forgetPage().catch(async (error: unknown) => {
        console.error("container forget", this.ctx.id.name, error);
        await this.ctx.storage.setAlarm(Date.now() + FORGET_AGAIN_MS);
      });
    else await this.life?.check();
  }

  /** End the container, then delete its folder a page at a time, until a list finds nothing. */
  private async forgetPage(): Promise<void> {
    const { ctx, env, container } = this;
    if (container?.running === true) {
      await container.destroy();
      await ctx.storage.setAlarm(Date.now() + FORGET_AFTER_MS);
      return;
    }
    const name =
      ctx.id.name ??
      ctx.storage.kv.get<ContainerLife.Record>(RECORD)?.of.runnerId;
    if (name === undefined) throw new Error("ContainerDomain: no name");
    const { objects } = await env.folders.list({
      prefix: prefixOf(name),
      limit: FORGET_PAGE,
    });
    if (objects.length === 0) {
      ctx.storage.kv.put(FORGOTTEN, "done");
      return;
    }
    await env.folders.delete(objects.map((object) => object.key));
    await ctx.storage.setAlarm(Date.now());
  }

  private async forget(request: Request): Promise<Response> {
    await this.sealed(request, FORGET);
    const { kv } = this.ctx.storage;
    if (kv.get(FORGOTTEN) === undefined) {
      kv.put(FORGOTTEN, "due");
      await this.ctx.storage.setAlarm(Date.now());
    }
    return new Response(null, { status: 202 });
  }

  /**
   * A person in the agent's machine: repo decided they may, and sealed the call for the agent. Carried to
   * the door while the container runs; an asleep agent's machine is woken by repo, never here.
   */
  private async machine(request: Request, op: string): Promise<Response> {
    const own = op === "down";
    if (!own && !MachineDoor.isMachineOp(op))
      throw new HttpError({ status: 404, message: "Not found" });
    if (
      own ? request.method !== "POST" : !MachineDoor.allowed(op, request.method)
    )
      throw new HttpError({ status: 405, message: "Method not allowed" });
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const { acting } = requireService(
      await getAuthClaims(request, { keys, self: "engine" }),
      MACHINE,
    );
    const { kv } = this.ctx.storage;
    const of = kv.get<ContainerLife.Record>(RECORD)?.of;
    if (of === undefined || acting.kind !== "for" || acting.id !== of.agentId)
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "A machine call is for the agent whose container this is",
      });
    const { container } = this;
    const key = kv.get<string>(DOOR_KEY);
    // Answered here, not by the door: a person's stop.
    if (op === "down") {
      const asked = (await this.life?.askStop("visit-stopped")) ?? "down";
      if (asked === "busy")
        throw new HttpError({
          status: 409,
          type: "agent-working",
          message: "its agent is working on its machine",
        });
      return Response.json({ stopping: asked === "stopping" });
    }
    if (!MachineDoor.isMachineOp(op)) throw new Error("unreachable");
    // Into the door: a machine holding a person's own (user-level) codespace secrets opens only for that person (rev-auth,
    // rule 3 on #394): whose they are is what this start opened (SECRETS_OF, set before the container ran),
    // and who's calling is auth's word, carried by repo (MachineDoor.BY_HEADER). Not a number: refused.
    if (
      !MachineDoor.mayOpenHolding(
        kv.get<unknown>(SECRETS_OF),
        request.headers.get(MachineDoor.BY_HEADER),
      )
    )
      throw new HttpError({
        status: 403,
        type: "machine-secrets-person-only",
        message:
          "It holds someone's own codespace secrets, so only they can open its codespace",
      });
    if (container?.running !== true || key === undefined)
      throw new HttpError({
        status: 409,
        type: "not-running",
        message: "its machine isn't running",
      });
    return await MachineDoor.relay(
      container.getTcpPort(MachineDoor.DOOR_PORT),
      key,
      op,
      request,
      this.visits,
      Date.now,
      pipeShell,
    );
  }

  /**
   * One of the stand-in Container's calls out (local development only): AgentContainerDoor checked the
   * host's secret, and the host, the path and the query follow STAND_IN_EGRESS.
   */
  private async standInEgress(
    request: Request,
    pathname: string,
  ): Promise<Response> {
    const standIn = this.standIn;
    if (standIn === undefined)
      throw new HttpError({ status: 404, message: "Not found" });
    if (request.headers.get(SECRET_HEADER) !== this.env.AGENT_CONTAINER_SECRET)
      throw new HttpError({ status: 403, message: "Not the stand-in's host" });
    const rest = pathname.slice(STAND_IN_EGRESS.length);
    const slash = rest.indexOf("/");
    const host = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? "/" : rest.slice(slash);
    const headers = new Headers(request.headers);
    headers.delete(SECRET_HEADER);
    const out = new Request(
      "http://" + host + path + new URL(request.url).search,
      {
        method: request.method,
        headers,
        body: request.body,
        // @ts-expect-error: workerd's RequestInit takes duplex for a streamed body, as Node's does.
        duplex: "half",
      },
    );
    return await standIn.egress(host, out);
  }

  /** Whose container the call is about, its seal checked for this call and that agent, and the body. */
  private async sealed(
    request: Request,
    call: typeof BOOT | typeof FORGET,
  ): Promise<{ readonly of: AgentGithost.Of; readonly body: unknown }> {
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const { acting } = requireService(
      await getAuthClaims(request, { keys, self: "engine" }),
      call,
    );
    const body: unknown = await request.json();
    const of = this.bootOf(body);
    if (acting.kind !== "for" || acting.id !== of.agentId)
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "A boot is for the agent its seal acts for",
      });
    return { of, body };
  }

  private async boot(request: Request): Promise<Response> {
    const { of, body } = await this.sealed(request, BOOT);
    const size: unknown = Reflect.get(Object(body), "size");
    if (size !== undefined && !isAgentSize(size))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "A boot's size is one of lib's agent sizes",
      });
    const image: unknown = Reflect.get(Object(body), "image");
    if (image !== undefined && !isAgentImage(image))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "A boot's image is one of lib's agent images",
      });
    if (this.ctx.storage.kv.get(FORGOTTEN) !== undefined)
      throw new HttpError({
        status: 422,
        type: "retired",
        message: "this agent is retired, and its saved folder deleted",
      });
    if (this.life === undefined)
      throw new HttpError({
        status: 501,
        type: "no-containers",
        message: "this githost runs no containers",
      });
    // Taken at the container's next start: one running now keeps its size until it sleeps.
    if (size !== undefined) this.ctx.storage.kv.put(SIZE, size);
    if (image !== undefined) this.ctx.storage.kv.put(IMAGE, image);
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
      !isNamed(this.env.ContainerDomain, this.ctx.id, runnerId) ||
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

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(ContainerDomain);

export { ContainerDomain, STAND_IN_EGRESS, githostOf };
