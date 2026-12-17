// The Inbox's ports as the Worker wires them: the clock, Web Push (VAPID_KEYS), the wake queue
// (githost-wake, consumed in auth), and the Tenant reads, through plat-git's tenant-client with
// service claims repo mints. Tests give fakes instead (inbox-context.ts).
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { storageKey } from "../git/git-fetch.ts";
import type { Env } from "../cloudflare.ts";
import { reads } from "@githost/directory/d1";
import { answersFor, messageSender, standIns } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import { noGrant } from "../tenant/reach/reach-grant.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as Tenant from "../tenant/tenant.ts";
import * as InboxClient from "./inbox-client.ts";
import type * as Ctx from "./inbox-context.ts";
import type * as Inbox from "./inbox.ts";
import { sendWebPush } from "./push/webpush.ts";

/** repo's service claim for one Tenant route (`authorize`, or `members`), for `forId` (or a signed-out caller). */
async function tenantAccess(
  env: Env,
  ref: Tenant.Ref,
  forId: number | null,
  purpose: "authorize" | "members" | "timeline" = "authorize",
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

/** repo's claim for another Inbox's forwarded routes. */
async function forwardAccess(env: Env): Promise<Inbox.DomainAccess> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "forward", anonymous: true },
    rid: crypto.randomUUID(),
  });
  return { InboxDomain: env.InboxDomain, token };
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
    held: {
      answersFor: (agent, recipient) =>
        answersFor(reads(env.directory), agent, recipient),
      async take(agent) {
        await InboxClient.held(await forwardAccess(env), { accountId: agent });
      },
    },
    heir: {
      async of(accountId) {
        const found = await standIns(reads(env.directory), [accountId]);
        return found.get(accountId) ?? null;
      },
      async sender(accountId) {
        const found = await messageSender(reads(env.directory), accountId);
        // As the directory has them now: no session sends what's passed on.
        return found === null ? null : { ...found, session: null };
      },
      async deliver(accountId, body) {
        await InboxClient.forwardDeliveries(
          await forwardAccess(env),
          { accountId },
          body,
        );
      },
      async message(accountId, body) {
        return InboxClient.forwardMessage(
          await forwardAccess(env),
          { accountId },
          body,
        );
      },
    },
    tenant: {
      async grant(homeId, accountId) {
        const home: Tenant.Ref = { tenantId: homeId };
        try {
          return await TenantClient.grant(
            await tenantAccess(env, home, accountId),
            home,
            accountId,
          );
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
      async together(tenantId, accounts) {
        const ref: Tenant.Ref = { tenantId };
        return TenantClient.together(await tenantAccess(env, ref, null), ref, {
          accounts,
        });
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
      async recordMessages(homeId, body) {
        const ref: Tenant.Ref = { tenantId: homeId };
        return TenantClient.recordMessages(
          await tenantAccess(env, ref, null, "timeline"),
          ref,
          body,
        );
      },
    },
    repo: {
      async mentionsHeard(repoId, heard) {
        const token = await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "mention-heard", anonymous: true },
          rid: crypto.randomUUID(),
        });
        const res = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
          "https://repo/mentions/heard",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ heard }),
          },
        );
        if (!res.ok) throw await fromHttpErrorResponse(res);
        await res.body?.cancel();
      },
    },
  };
}

export { inboxPortsFromEnv as portsFromEnv };
