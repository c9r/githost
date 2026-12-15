// The Repo Domain's ports as the Worker wires them: the payer's Tenant through plat-git's
// tenant-client, and the D1 directory through repo's write module (interim until plat-fetch's
// directory/repos-d1 moves into this Worker; the Port interface stays as it is).
import type { Env } from "../cloudflare.ts";
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryRead from "@githost/directory/read";
import type * as Engine from "./engine-port.ts";
import * as InboxClient from "../inbox/inbox-client.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as TenantTypes from "../tenant/tenant.ts";
import type * as Directory from "./directory-port.ts";
import type * as Inbox from "./inbox-port.ts";
import { engineService } from "@githost/engine/client";
import type { GrantScope } from "@githost/engine/contract";
import { mintPacksGrant, mintRepoSeal } from "./mint.ts";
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
    async teamIds(orgId, slugs) {
      const ref = { tenantId: orgId };
      const answer = await TenantClient.teamsWhich(
        await tenantAccess(env, ref, "teams"),
        ref,
        { slugs },
      );
      return answer.teams;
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
    async codeOwners(ownerId, names) {
      const logins = names.filter((n) => !n.includes("/"));
      const agents = names.filter((n) => n.includes("/"));
      const [accountRows, agentRows, ownerRows] = await DirectoryRead.batch(
        DirectoryRead.reads(env.directory),
        [
          DirectoryRead.accountsByLoginsQuery(logins),
          DirectoryRead.agentsByLoginsQuery(agents),
          DirectoryRead.accountsByIdsQuery([ownerId]),
        ],
      );
      const ids = new Map<string, number>();
      for (const r of accountRows) ids.set(r.asked, r.id);
      for (const r of agentRows) ids.set(r.asked, r.id);
      const owner = ownerRows[0];
      return {
        owner:
          owner === undefined
            ? null
            : {
                login: owner.login,
                organization: owner.type === "Organization",
              },
        ids,
      };
    },
    async logins(ids) {
      const named = await DirectoryRead.namedByIds(
        DirectoryRead.reads(env.directory),
        ids,
      );
      const out = new Map<number, string>();
      for (const [id, a] of named.accounts) out.set(id, a.login);
      for (const [id, g] of named.agents) out.set(id, g.login);
      return out;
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

/**
 * The engine, until EngineDomainClient and the pack grant's minting land (engine-client.ts): every
 * call answers a 503 refusal, so merge/compute records the pull as unknown and nothing reads as
 * mergeable.
 */
/** A job grant for collection under `repo`'s own prefix: it reads and writes that prefix only. */
async function collectAccess(
  env: Env,
  repo: string,
): Promise<{ grant: string; scope: GrantScope }> {
  const scope: GrantScope = { read: [repo], keys: [], forget: [] };
  const grant = await mintPacksGrant(env.SERVICE_KEYS, {
    purpose: "job",
    for: null,
    repo,
    write: repo,
    scope,
    rid: crypto.randomUUID(),
  });
  return { grant, scope };
}

function enginePort(env: Env): Engine.Port {
  return {
    async listPacks(repo, cursor) {
      return engineService.list(
        { EngineService: env.EngineService },
        { ...(await collectAccess(env, repo)), cursor },
      );
    },
    async deletePacks(repo, keys) {
      const { deleted } = await engineService.deleteKeys(
        { EngineService: env.EngineService },
        { ...(await collectAccess(env, repo)), keys: [...keys] },
      );
      return deleted;
    },
    code() {
      // A refusal, not a throw: a throw would hold the drain's head through its retries for every
      // pull opened. merge/compute records it as unavailable, which the gate reads as unknown.
      return Promise.resolve({
        ok: false,
        status: 503,
        message: "the engine isn't connected yet",
      });
    },
  };
}

function portsFromEnv(env: Env): Repo.Ports {
  return {
    tenant: tenantPort(env),
    directory: directoryPort(env),
    engine: enginePort(env),
    inbox: inboxPort(env),
  };
}

export { portsFromEnv };
