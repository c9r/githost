// The RunnerQueue's ports as the Worker wires them: the session-moved queue, the engine's container
// for a `container` runner, and the Tenant read an owner check may need (an org's owners). Each is one subrequest; a route makes at most one
// (runner-queue-routes.ts).
import type { Env } from "../cloudflare.ts";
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

async function boot(env: Env, runner: Ctx.Boot): Promise<Ctx.Booted> {
  try {
    const seal = await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "container.boot", for: runner.agentId },
      aud: ["engine"],
      rid: crypto.randomUUID(),
    });
    const res = await env.ContainerDomain.getByName(runner.runnerId).fetch(
      "https://container/boot",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + seal,
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: "agent", ...runner }),
      },
    );
    if (res.ok) {
      const failed: unknown = Reflect.get(Object(await res.json()), "failed");
      return {
        kind: "up",
        error: typeof failed === "string" ? failed.slice(0, 300) : null,
      };
    }
    const error = await refusalText(new Response(res.body, res));
    return { kind: FINAL.has(res.status) ? "refused" : "retry", error };
  } catch (error) {
    console.error("runner-queue boot " + runner.runnerId, error);
    return { kind: "retry", error: "the container service didn't answer" };
  }
}

function portsFromEnv(env: Env): Ctx.Ports {
  return {
    boot: (runner) => boot(env, runner),
    async sendMoves(messages) {
      await env.SessionMovedQueue.sendBatch(messages.map((body) => ({ body })));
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
    async places(tenantId, ask) {
      return await TenantClient.askPlaces(
        await tenantAccess(env, tenantId, "places", null),
        { tenantId },
        ask,
      );
    },
  };
}

export { portsFromEnv };
