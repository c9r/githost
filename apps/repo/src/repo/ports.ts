// The Repo Domain's ports as the Worker wires them: the payer's Tenant through plat-git's
// tenant-client, and the D1 directory through repo's write module (interim until plat-fetch's
// directory/repos-d1 moves into this Worker; the Port interface stays as it is).
import type { Env } from "../cloudflare.ts";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "../inbox/inbox-client.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as TenantTypes from "../tenant/tenant.ts";
import type * as Directory from "./directory-port.ts";
import type * as Inbox from "./inbox-port.ts";
import { mintRepoSeal } from "./mint.ts";
import type * as Repo from "./repo.ts";
import type * as Tenant from "./tenant-port.ts";

/**
 * The access for one Tenant route: repo's service claim for `purpose`. It acts for no principal
 * (`anonymous`): the route's query names who it asks about, and the Tenant answers from its rows.
 */
async function tenantAccess(
  env: Env,
  ref: TenantTypes.Ref,
  purpose: string,
): Promise<TenantTypes.DomainAccess> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose, anonymous: true },
    rid: crypto.randomUUID(),
  });
  return { TenantDomain: env.TenantDomain, token };
}

function tenantPort(env: Env): Tenant.Port {
  return {
    async role(tenantId, q) {
      const ref = { tenantId };
      return TenantClient.role(
        await tenantAccess(env, ref, "authorize"),
        ref,
        q,
      );
    },
    async reserve(tenantId, r) {
      const ref = { tenantId };
      try {
        const held = await TenantClient.reserve(
          await tenantAccess(env, ref, "admit"),
          ref,
          r,
        );
        return { ok: true, reservationId: held.reservationId };
      } catch (error) {
        if (error instanceof HttpError && error.type === "over-limit")
          return { ok: false, reason: "over-limit", message: error.message };
        throw error;
      }
    },
    async settle(tenantId, s) {
      const ref = { tenantId };
      await TenantClient.settle(await tenantAccess(env, ref, "usage"), ref, s);
    },
    async deliver(tenantId, body) {
      const ref = { tenantId };
      return TenantClient.deliver(
        await tenantAccess(env, ref, "replication"),
        ref,
        body,
      );
    },
    async unlist(tenantId, repoId) {
      const ref = { tenantId };
      await TenantClient.unlist(
        await tenantAccess(env, ref, "unlist"),
        ref,
        repoId,
      );
    },
  };
}

/** A principal's Inbox, with repo's `replication` claim acting for no one (the stream names whose). */
function inboxPort(env: Env): Inbox.Port {
  return {
    async deliver(accountId, body) {
      const token = await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "replication", anonymous: true },
        rid: crypto.randomUUID(),
      });
      return InboxClient.replicate(
        { InboxDomain: env.InboxDomain, token },
        { accountId },
        body,
      );
    },
  };
}

/** directory.repos (design/directory.md): repo is its single writer. Each statement is idempotent. */
function directoryPort(env: Env): Directory.Port {
  return {
    // packages/directory's markDeleted and restoreRepo, statement for statement.
    async markDeleted(repoId) {
      await env.directory
        .prepare(
          "UPDATE repos SET state = 'deleted', at = ? WHERE id = ? AND state = 'ready'",
        )
        .bind(Date.now(), repoId)
        .run();
    },
    async restore(repoId) {
      await env.directory
        .prepare(
          "UPDATE repos SET state = 'ready', at = ? WHERE id = ? AND state = 'deleted'",
        )
        .bind(Date.now(), repoId)
        .run();
    },
    async release(repoId) {
      await env.directory.batch([
        env.directory
          .prepare("DELETE FROM repo_redirects WHERE repo_id = ?")
          .bind(repoId),
        env.directory
          .prepare("DELETE FROM repo_tenants WHERE id = ?")
          .bind(repoId),
        env.directory.prepare("DELETE FROM repos WHERE id = ?").bind(repoId),
      ]);
    },
    async move(repoId, ownerId, tenantId) {
      await env.directory.batch([
        env.directory
          .prepare("UPDATE repos SET owner_id = ?, at = ? WHERE id = ?")
          .bind(ownerId, Date.now(), repoId),
        env.directory
          .prepare("UPDATE repo_tenants SET tenant = ? WHERE id = ?")
          .bind(tenantId, repoId),
      ]);
    },
  };
}

function portsFromEnv(env: Env): Repo.Ports {
  return {
    tenant: tenantPort(env),
    directory: directoryPort(env),
    inbox: inboxPort(env),
  };
}

export { portsFromEnv };
