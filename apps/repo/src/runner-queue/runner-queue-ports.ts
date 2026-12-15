// The RunnerQueue's ports as the Worker wires them: the session-moved queue, and the two Tenant
// reads an owner check may need (an agent's grant version at its home; an org's owners). Each is
// one subrequest; a route makes at most one (runner-queue-routes.ts).
import type { Env } from "../cloudflare.ts";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import { noGrant } from "../tenant/reach/reach-grant.ts";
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

function portsFromEnv(env: Env): Ctx.Ports {
  return {
    async sendMoves(messages) {
      await env.SessionMovedQueue.sendBatch(messages.map((body) => ({ body })));
    },
    async grantVersion(agentId, homeId) {
      try {
        return (
          await TenantClient.grant(
            await tenantAccess(env, homeId, "authorize", agentId),
            { tenantId: homeId },
            agentId,
          )
        ).version;
      } catch (error) {
        // No grant at the agent's home: refused, never read as unrestricted (fail closed).
        if (error instanceof HttpError && error.status === 404) noGrant();
        throw error;
      }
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
  };
}

export { portsFromEnv };
