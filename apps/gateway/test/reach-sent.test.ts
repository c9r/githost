// A Tenant sends a login's repository count to the directory only when it changed (reach_sent,
// tenant v10), or a day after it last sent it: a re-marked login with the same count makes no
// directory write. Shown by a directory count set wrong behind the Tenant's back: an unchanged
// count leaves it wrong; the day's resend repairs it.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantStub } from "../src/env";
import type { Tenant } from "../src/tenant";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};

describe("repository counts reach the directory only when they change", () => {
  it("an unchanged count isn't sent again within a day", async () => {
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "rs-amy" }),
    });
    expect(u.status).toBe(201);
    const { token } = await u.json<{ token: string }>();
    const made = await SELF.fetch("http://h/api/repos", {
      method: "POST",
      headers: { ...ADMIN, authorization: `Bearer ${token}` },
      body: JSON.stringify({
        owner: "rs-amy",
        name: "one",
        visibility: "public",
      }),
    });
    expect(made.status).toBe(201);
    const where = (await env.DB_ACCOUNTS.prepare(
      "SELECT a.id, t.tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.login_lc = 'rs-amy'",
    ).first<{ id: number; tenant: number }>())!;
    const tenant = tenantStub(env, where.tenant);
    const sentCount = async () =>
      (
        await env.DB_ACCOUNTS.prepare(
          "SELECT repos FROM account_reach WHERE id = ?",
        )
          .bind(where.id)
          .first<{ repos: number }>()
      )?.repos;
    const markDue = () =>
      runInDurableObject(tenant, async (_: Tenant, state) => {
        state.storage.sql.exec(
          "INSERT INTO reach_due (login) VALUES ('rs-amy') ON CONFLICT (login) DO UPDATE SET n = n + 1",
        );
        await state.storage.setAlarm(Date.now());
      });
    // Once the Tenant has the repository (its queue), its alarm sends the first count.
    let real: number | undefined;
    for (let t = Date.now(); Date.now() - t < 15_000;) {
      await markDue();
      await runDurableObjectAlarm(tenant);
      real = await sentCount();
      if (real !== undefined && real >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(real).toBeGreaterThanOrEqual(1);

    // Wrong behind the Tenant's back; marked again, the same count isn't sent.
    await env.DB_ACCOUNTS.prepare(
      "UPDATE account_reach SET repos = 999 WHERE id = ?",
    )
      .bind(where.id)
      .run();
    await markDue();
    await runDurableObjectAlarm(tenant);
    expect(await sentCount()).toBe(999);

    // A day on, it's sent again.
    await runInDurableObject(tenant, (_: Tenant, state) => {
      state.storage.sql.exec(
        "UPDATE reach_sent SET at = 0 WHERE login = 'rs-amy'",
      );
    });
    await markDue();
    await runDurableObjectAlarm(tenant);
    expect(await sentCount()).toBe(real);
  });
});
