// A Tenant's resync across its call to the source (program
// projects/platform/notebooks/do-concurrency.md, issues/do-tenant-resync-restart.md).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub, tenantStub } from "../src/env";
import type { Repo } from "../src/repo";
import { repoIdentity } from "../src/events/emit";
import type { Tenant } from "../src/tenant";
import { envOf, patchEnv } from "./interleave";

async function post(path: string, body: unknown, auth: string) {
  const r = await SELF.fetch(`http://h${path}`, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  expect(r.status, `${path}: ${text}`).toBeLessThan(300);
  return JSON.parse(text) as Record<string, unknown>;
}

describe("Tenant: a resync and a restart", () => {
  it("a restart queued while a resync page is fetched survives the page", async () => {
    const owner = await post(
      "/api/users",
      { login: "rr-owner" },
      "Bearer test-admin",
    );
    await post(
      "/api/repos",
      { owner: "rr-owner", name: "svc", visibility: "private" },
      `Bearer ${String(owner.token)}`,
    );
    const rid = await runInDurableObject(
      repoStub(env, "rr-owner/svc"),
      (_r: Repo, s) => repoIdentity(s.storage.sql)?.id ?? 0,
    );
    const t = tenantStub(env, 9_301);
    await runInDurableObject(t, async (inst: Tenant, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO repos (id, repo, owner, visibility) VALUES (?, 'rr-owner/svc', 'rr-owner', 'private')",
        rid,
      );
      sql.exec("DELETE FROM jobs");
      // A resync part way through the collaborators: past "m".
      sql.exec(
        "INSERT INTO jobs (kind, arg, after) VALUES ('sync', ?, ?)",
        String(rid),
        JSON.stringify({ k: "c", a: "m" }),
      );
      // While its page is fetched, a loss is noticed and the resync is started over, as job()
      // does it (ingest's ageGaps, noteLost).
      const real = envOf(inst).REPO;
      let restarted = false;
      patchEnv(inst, {
        REPO: {
          idFromName: (n: string) => real.idFromName(n),
          get: (id: DurableObjectId) => ({
            accessPage: (...args: Parameters<Repo["accessPage"]>) => {
              if (!restarted) {
                restarted = true;
                sql.exec(
                  "INSERT INTO jobs (kind, arg) VALUES ('sync', ?) ON CONFLICT (kind, arg) DO UPDATE SET after = ''",
                  String(rid),
                );
              }
              return real.get(id).accessPage(...args);
            },
          }),
        },
      });
      await s.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(t);
    const after = await runInDurableObject(
      t,
      (_i: Tenant, s) =>
        s.storage.sql
          .exec<{ after: string }>(
            "SELECT after FROM jobs WHERE kind = 'sync' AND arg = ?",
            String(rid),
          )
          .toArray()[0]?.after,
    );
    expect(after, "the restart stands: the resync starts over").toBe("");
  });
});
