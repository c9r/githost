// The Repo Domain's ports as the Worker wires them: the payer's Tenant through its routes, and the
// D1 directory through repo's write module. Interim until plat-git's tenant-client.ts and
// plat-fetch's directory/repos-d1 move into this Worker: then each method delegates to them, and the
// Port interfaces stay as they are.
import type { Env } from "../cloudflare.ts";
import { fromHttpErrorResponse } from "../lib/http-error.ts";
import type * as Directory from "./directory-port.ts";
import { mintRepoSeal } from "./mint.ts";
import type * as Repo from "./repo.ts";
import type * as Tenant from "./tenant-port.ts";

/** One Tenant call with repo's service claims for `purpose`, addressed to that Tenant only. */
async function callTenant(
  env: Env,
  tenantId: number,
  purpose: string,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const name = "t" + String(tenantId);
  const seal = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose, for: null },
    aud: [name],
    rid: crypto.randomUUID(),
  });
  const stub = env.TenantDomain.getByName(name);
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + seal);
  const response = await stub.fetch("https://tenant" + path, {
    ...init,
    headers,
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

function tenantPort(env: Env): Tenant.Port {
  return {
    async role(tenantId, repoId, accountId) {
      const r = await callTenant(
        env,
        tenantId,
        "authorize",
        `/reach/role?repoId=${String(repoId)}&accountId=${String(accountId)}`,
        { method: "GET" },
      );
      const body: unknown = await r.json();
      const role: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "role")
          : null;
      const epoch: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "epoch")
          : 0;
      return {
        role:
          role === "read" ||
          role === "triage" ||
          role === "write" ||
          role === "maintain" ||
          role === "admin"
            ? role
            : null,
        epoch: typeof epoch === "number" ? epoch : 0,
      };
    },
    async reserve(tenantId, r) {
      const response = await env.TenantDomain.getByName(
        "t" + String(tenantId),
      ).fetch("https://tenant/usage/reserve", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization:
            "Bearer " +
            (await mintRepoSeal(env.SERVICE_KEYS, {
              sub: { kind: "service", purpose: "admit", for: null },
              aud: ["t" + String(tenantId)],
              rid: crypto.randomUUID(),
            })),
        },
        body: JSON.stringify(r),
      });
      if (response.status === 403) {
        const e = await fromHttpErrorResponse(response);
        if (e.type === "over-limit")
          return { ok: false, reason: "over-limit", message: e.message };
        throw e;
      }
      if (!response.ok) throw await fromHttpErrorResponse(response);
      const body: unknown = await response.json();
      const id: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "reservationId")
          : undefined;
      if (typeof id !== "string")
        throw new Error("Tenant reserve answered no reservationId");
      return { ok: true, reservationId: id };
    },
    async settle(tenantId, s) {
      await callTenant(env, tenantId, "usage", "/usage/settle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(s),
      });
    },
    async unlist(tenantId, repoId) {
      await callTenant(
        env,
        tenantId,
        "unlist",
        `/directory/repos/${String(repoId)}`,
        {
          method: "DELETE",
        },
      );
    },
  };
}

/** directory.repos (design/directory.md): repo is its single writer. Each statement is idempotent. */
function directoryPort(env: Env): Directory.Port {
  return {
    async markDeleting(repoId) {
      await env.directory
        .prepare(
          "UPDATE repos SET state = 'deleting', at = ? WHERE id = ? AND state != 'deleting'",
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
  return { tenant: tenantPort(env), directory: directoryPort(env) };
}

export { portsFromEnv };
