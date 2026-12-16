// `GET /version` on the Tenant and the Repo (scripts/selfhost/serving.ts polls them through web's
// /healthz/version): answered to anyone, constructed or not, and before anything is read. The Vitest
// pool binds no version metadata, so the answer is nulls here; config/check.ts holds the binding to
// the deployed config.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as RepoClient from "../src/repo/repo-client.ts";
import * as TenantClient from "../src/tenant/tenant-client.ts";

describe("GET /version", () => {
  it("a Tenant answers anyone, constructed or not", async () => {
    const r = await env.TenantDomain.getByName("t424242").fetch(
      "https://tenant.local/version",
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ tag: null, id: null });
    expect(
      await TenantClient.version(
        { TenantDomain: env.TenantDomain, token: undefined },
        { tenantId: 424242 },
      ),
    ).toEqual({ tag: null, id: null });
  });

  it("a Repo answers anyone, whatever its state", async () => {
    const r = await env.RepoDomain.getByName("r424242").fetch(
      "https://repo.local/version",
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ tag: null, id: null });
    expect(
      await RepoClient.version(
        { RepoDomain: env.RepoDomain, token: undefined },
        424242,
      ),
    ).toEqual({ tag: null, id: null });
  });

  it("only GET", async () => {
    for (const [ns, name, host] of [
      [env.TenantDomain, "t424242", "tenant"],
      [env.RepoDomain, "r424242", "repo"],
    ] as const) {
      const r = await ns
        .getByName(name)
        .fetch(`https://${host}.local/version`, { method: "POST" });
      expect(r.status).toBe(405);
    }
  });
});
