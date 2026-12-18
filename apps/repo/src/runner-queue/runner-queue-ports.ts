// The RunnerQueue's ports as the Worker wires them: the session-moved queue, the engine's container
// for a `container` runner, and the Tenant read an owner check may need (an org's owners). Each is one subrequest; a route makes at most one
// (runner-queue-routes.ts).
import type { Env } from "../cloudflare.ts";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as Ctx from "./runner-queue-context.ts";

async function tenantAccess(
  env: Env,
  tenantId: number,
  purpose: string,
  forId: number | null,
): Promise<{
  readonly TenantDomain: Env["TenantDomain"];
  readonly token: string;
}> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub:
      forId === null
        ? { kind: "service", purpose, anonymous: true }
        : { kind: "service", purpose, for: forId },
    rid: crypto.randomUUID(),
  });
  return { TenantDomain: env.TenantDomain, token };
}

/** The engine's answers that mean it never will: the ask is wrong, or no containers run here. */
const FINAL: ReadonlySet<number> = new Set([400, 404, 405, 422, 501]);

/** What an engine's refusal says, or its status when it says nothing. */
async function refusalText(res: Response): Promise<string> {
  const text = (await res.text()).slice(0, 2_000);
  try {
    const message: unknown = Reflect.get(Object(JSON.parse(text)), "message");
    if (typeof message === "string" && message !== "")
      return message.slice(0, 300);
  } catch {
    // Not JSON: its status says it.
  }
  return "the container service answered " + String(res.status);
}

/** Ask the engine about one runner's container, under repo's seal for its agent. */
async function ask(
  env: Env,
  path: "boot" | "forget",
  runner: Ctx.Boot,
): Promise<Response> {
  const seal = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: {
      kind: "service",
      purpose: "container." + path,
      for: runner.agentId,
    },
    aud: ["engine"],
    rid: crypto.randomUUID(),
  });
  const res = await env.ContainerDomain.getByName(runner.runnerId).fetch(
    "https://container/" + path,
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + seal,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "agent", ...runner }),
    },
  );
  return new Response(res.body, res);
}

async function forget(env: Env, runner: Ctx.Boot): Promise<boolean> {
  try {
    const res = await ask(env, "forget", runner);
    const text = await res.text();
    if (!res.ok)
      console.error("runner-queue forget", runner.runnerId, res.status, text);
    return res.ok;
  } catch (error) {
    console.error("runner-queue forget " + runner.runnerId, error);
    return false;
  }
}

async function boot(env: Env, runner: Ctx.Boot): Promise<Ctx.Booted> {
  try {
    const res = await ask(env, "boot", runner);
    if (res.ok) {
      const failed: unknown = Reflect.get(Object(await res.json()), "failed");
      return {
        kind: "up",
        error: typeof failed === "string" ? failed.slice(0, 300) : null,
      };
    }
    const error = await refusalText(res);
    return { kind: FINAL.has(res.status) ? "refused" : "retry", error };
  } catch (error) {
    console.error("runner-queue boot " + runner.runnerId, error);
    return { kind: "retry", error: "the container service didn't answer" };
  }
}

/** A person's call into an agent's machine, carried to its container under repo's seal (machine-door.ts). */
async function machine(
  env: Env,
  runner: { readonly runnerId: string; readonly agentId: number },
  op: string,
  request: Request,
): Promise<Response> {
  const seal = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "container.machine", for: runner.agentId },
    aud: ["engine"],
    rid: crypto.randomUUID(),
  });
  const url = new URL(request.url);
  const headers = new Headers({ authorization: "Bearer " + seal });
  for (const name of [
    "upgrade",
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
    // Who auth let in, for the container's own check (a machine holding a person's secrets).
    "x-githost-by",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return await env.ContainerDomain.getByName(runner.runnerId).fetch(
    "https://container/machine/" + encodeURIComponent(op) + url.search,
    {
      method: request.method,
      headers,
      ...(request.method === "PUT" ? { body: request.body } : {}),
    },
  );
}

function portsFromEnv(env: Env): Ctx.Ports {
  return {
    boot: (runner) => boot(env, runner),
    machine: (runner, op, request) => machine(env, runner, op, request),
    forget: (runner) => forget(env, runner),
    async sendMoves(messages) {
      await env.SessionMovedQueue.sendBatch(messages.map((body) => ({ body })));
    },
    async sendDisk(message) {
      await env.SessionMovedQueue.send(message);
    },
    async sendMachine(message) {
      await env.SessionMovedQueue.send(message);
    },
    async sendRemoved(message) {
      await env.SessionMovedQueue.send(message);
    },
    async orgOwners(orgId, ids) {
      return (
        await TenantClient.membersWhich(
          await tenantAccess(env, orgId, "members", null),
          { tenantId: orgId },
          { ids },
        )
      ).owners;
    },
    async admitMinutes(tenantId) {
      try {
        await TenantClient.admitMinutes(
          await tenantAccess(env, tenantId, "admit", null),
          { tenantId },
        );
        return null;
      } catch (error) {
        if (error instanceof HttpError && error.type === "over-limit")
          return error.message;
        // No answer: what's used is still charged, so the container isn't held up for it.
        console.error("runner-queue admit minutes", tenantId, error);
        return null;
      }
    },
    async askPlace(tenantId, holder, ask) {
      try {
        return await TenantClient.askPlaces(
          await tenantAccess(env, tenantId, "places", null),
          { tenantId },
          {
            kind: "session",
            holder,
            holds: ask.holds ? [holder] : [],
            wants: ask.wants ? [holder] : [],
          },
        );
      } catch (error) {
        console.error("runner-queue place", tenantId, holder, error);
        return undefined;
      }
    },
    async chargeMinutes(tenantId, body) {
      await TenantClient.chargeCi(
        await tenantAccess(env, tenantId, "usage", null),
        { tenantId },
        body,
      );
    },
  };
}

export { portsFromEnv };
