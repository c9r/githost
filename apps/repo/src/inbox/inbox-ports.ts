// The Inbox's ports as the Worker wires them: the clock, Web Push (VAPID_KEYS), the wake queue
// (githost-wake, consumed in auth), and the Tenant reads, through plat-git's tenant-client with
// service claims repo mints. Tests give fakes instead (inbox-context.ts).
import type { Env } from "../cloudflare.ts";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import { noGrant } from "../tenant/reach/reach-grant.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as Tenant from "../tenant/tenant.ts";
import type * as Ctx from "./inbox-context.ts";
import { sendWebPush } from "./push/webpush.ts";

/** repo's service claim for one Tenant route (`authorize`, or `members`), for `forId` (or a signed-out caller). */
async function tenantAccess(
  env: Env,
  ref: Tenant.Ref,
  forId: number | null,
  purpose: "authorize" | "members" = "authorize",
): Promise<Tenant.DomainAccess> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub:
      forId === null
        ? { kind: "service", purpose, anonymous: true }
        : { kind: "service", purpose, for: forId },
    rid: crypto.randomUUID(),
  });
  return { TenantDomain: env.TenantDomain, token };
}

function inboxPortsFromEnv(env: Env): Ctx.Ports {
  return {
    now: () => Date.now(),
    push: {
      send: (address, push, now) => sendWebPush(env, address, push, now),
    },
    wake: {
      async send(message) {
        await env.WakeQueue.send(message);
      },
    },
    tenant: {
      async grantVersion(homeId, accountId) {
        const home: Tenant.Ref = { tenantId: homeId };
        try {
          return (
            await TenantClient.grant(
              await tenantAccess(env, home, accountId),
              home,
              accountId,
            )
          ).version;
        } catch (error) {
          // No grant at the agent's home: refused, never read as unrestricted (fail closed).
          if (error instanceof HttpError && error.status === 404) noGrant();
          throw error;
        }
      },
      async roles(tenantId, body) {
        const ref: Tenant.Ref = { tenantId };
        return TenantClient.roles(
          await tenantAccess(env, ref, null),
          ref,
          body,
        );
      },
      async standing(orgId, personId) {
        const ref: Tenant.Ref = { tenantId: orgId };
        const which = await TenantClient.membersWhich(
          await tenantAccess(env, ref, personId, "members"),
          ref,
          { ids: [personId] },
        );
        if (which.owners.includes(personId)) return "owner";
        return which.members.includes(personId) ? "member" : null;
      },
    },
  };
}

export { inboxPortsFromEnv as portsFromEnv };
