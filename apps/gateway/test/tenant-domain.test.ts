// The Tenant Domain's edge (src/tenant/tenant-domain.ts): through its client, the construction
// gate, what a Tenant never constructed answers (404, nothing written), and the refusals before
// any route; and construction itself, driven inside the object with service claims, since until
// the verifier lands (tenant-auth.ts) every credential sent through the edge is refused.
// Owed once the verifier lands: construction, GET and DELETE through the client with a seal.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as TenantClient from "../src/tenant/tenant-client";
import type * as Tenant from "../src/tenant/tenant";
import type { ServiceClaims } from "../src/tenant/tenant-auth";
import {
  constructTenant,
  postTenant,
  type TenantDomain,
} from "../src/tenant/tenant-domain";
import * as TenantSql from "../src/tenant/tenant-sql";
import type { Routing } from "../src/util/routing";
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

  it("a constructed Tenant: an anonymous read is refused, other methods 405, other paths 404", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName("t880004"),
      (domain: TenantDomain) => {
        constructTenant(domain, {
          tenantId: 880_004,
          login: "acme",
          kind: "Organization",
        });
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

  describe("construction (POST /, with service claims)", () => {
    const construct: ServiceClaims = {
      kind: "service",
      from: "a880010",
      purpose: "construct",
      for: null,
    };
    /** POST / with a body, routed as the edge routes it. */
    const post = (body: unknown): Routing => {
      const url = new URL("https://tenant.local/");
      return {
        env,
        url,
        path: url.pathname,
        request: new Request(url, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      };
    };
    /** The status a route answered or threw. */
    const statusOf = async (call: Promise<Response>): Promise<number> => {
      try {
        return (await call).status;
      } catch (error) {
        return (error as { status: number }).status;
      }
    };
    const def: Tenant.Def = {
      tenantId: 880_010,
      login: "Acme",
      kind: "Organization",
    };

    it("a body naming another tenant is a 400, and writes nothing", async () => {
      await runInDurableObject(
        env.TenantDomain.getByName("t880010"),
        async (domain: TenantDomain, state) => {
          const before = state.storage.sql.databaseSize;
          expect(
            await statusOf(
              postTenant(
                domain,
                post({ ...def, tenantId: 880_011 }),
                construct,
              ),
            ),
          ).toBe(400);
          expect(state.storage.sql.databaseSize).toBe(before);
          expect(TenantSql.select(state.storage.sql)).toBe(undefined);
        },
      );
    });

    it("other claims are refused: a principal, or a service call for another purpose", async () => {
      await runInDurableObject(
        env.TenantDomain.getByName("t880010"),
        async (domain: TenantDomain) => {
          expect(
            await statusOf(
              postTenant(domain, post(def), { ...construct, purpose: "views" }),
            ),
          ).toBe(403);
          expect(
            await statusOf(
              postTenant(domain, post(def), {
                kind: "user",
                id: 7,
                login: "ada",
                owner: null,
              }),
            ),
          ).toBe(403);
          expect(await statusOf(postTenant(domain, post(def), undefined))).toBe(
            401,
          );
        },
      );
    });

    it("succeeds once (201, the row, its login lowercased), then 409", async () => {
      await runInDurableObject(
        env.TenantDomain.getByName("t880010"),
        async (domain: TenantDomain, state) => {
          const res = await postTenant(domain, post(def), construct);
          expect(res.status).toBe(201);
          const row = await res.json<Tenant.Val>();
          expect(row).toMatchObject({
            tenantId: 880_010,
            login: "acme",
            kind: "Organization",
          });
          expect(TenantSql.select(state.storage.sql)).toEqual(row);
          expect(domain.context?.entity).toEqual(row);
          expect(await statusOf(postTenant(domain, post(def), construct))).toBe(
            409,
          );
        },
      );
    });

    it("a malformed body is a 400", async () => {
      await runInDurableObject(
        env.TenantDomain.getByName("t880012"),
        async (domain: TenantDomain) => {
          expect(
            await statusOf(
              postTenant(
                domain,
                post({ tenantId: 880_012, login: "x", kind: "Bot" }),
                construct,
              ),
            ),
          ).toBe(400);
        },
      );
    });
  });
});
