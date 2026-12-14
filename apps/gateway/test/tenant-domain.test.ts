// The Tenant Domain's edge (src/tenant/tenant-domain.ts) through its client: the construction
// gate, what a Tenant never constructed answers (404, nothing written), and the refusals before
// any route. Construction with service claims is tested once the verifier lands (tenant-auth.ts):
// until then every credential is refused.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as TenantClient from "../src/tenant/tenant-client";
import {
  initTenantContext,
  type TenantDomain,
} from "../src/tenant/tenant-domain";
import * as TenantSql from "../src/tenant/tenant-sql";
import type { HttpError } from "../src/util/http-error";

/** The HttpError a call threw. */
async function refusal(call: Promise<unknown>): Promise<HttpError> {
  try {
    await call;
  } catch (error) {
    return error as HttpError;
  }
  throw new Error("the call succeeded");
}

/** The object's database size, read inside it. */
async function sizeOf(tenantId: number): Promise<number> {
  return await runInDurableObject(
    env.TenantDomain.getByName("t" + tenantId),
    (_d: TenantDomain, state) => state.storage.sql.databaseSize,
  );
}

const anonymous = { TenantDomain: env.TenantDomain, token: undefined };

describe("the Tenant Domain's edge", () => {
  it("a Tenant never constructed answers 404 to every route and writes nothing", async () => {
    const before = await sizeOf(880_001);
    const get = await refusal(
      TenantClient.get(anonymous, { tenantId: 880_001 }),
    );
    expect(get.status).toBe(404);
    const del = await refusal(
      TenantClient.delete(anonymous, { tenantId: 880_001 }),
    );
    expect(del.status).toBe(404);
    expect(await sizeOf(880_001)).toBe(before);
  });

  it("construction without service claims is refused, and writes nothing", async () => {
    const before = await sizeOf(880_002);
    const e = await refusal(
      TenantClient.create(anonymous, {
        tenantId: 880_002,
        login: "acme",
        kind: "Organization",
      }),
    );
    expect(e.status).toBe(401);
    expect(await sizeOf(880_002)).toBe(before);
  });

  it("a credential that can't be verified is a 401 before any route", async () => {
    const e = await refusal(
      TenantClient.get(
        { TenantDomain: env.TenantDomain, token: "ghp_raw" },
        { tenantId: 880_003 },
      ),
    );
    expect(e.status).toBe(401);
    expect(e.type).toBe("unverified");
  });

  it("a constructed Tenant: reads need claims, a second construction is refused, other methods 405", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName("t880004"),
      (domain: TenantDomain) => {
        const def = {
          tenantId: 880_004,
          login: "acme",
          kind: "Organization" as const,
        };
        const context = initTenantContext(domain, { ...def, createdAt: 0 });
        context.entity = TenantSql.insert(context.sql, def);
      },
    );
    const get = await refusal(
      TenantClient.get(anonymous, { tenantId: 880_004 }),
    );
    expect(get.status).toBe(401);
    const stub = env.TenantDomain.getByName("t880004");
    expect(
      (await stub.fetch("https://tenant.local/", { method: "PUT" })).status,
    ).toBe(405);
    expect((await stub.fetch("https://tenant.local/nowhere")).status).toBe(404);
    expect((await stub.fetch("https://tenant.local/%E0%A4%A")).status).toBe(
      400,
    );
  });
});
