// The RunnerQueue's ports as the Worker wires them: the session-moved queue, and the Tenant read an
// owner check may need (an org's owners). Each is one subrequest; a route makes at most one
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

function portsFromEnv(env: Env): Ctx.Ports {
  return {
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
  };
}

export { portsFromEnv };
