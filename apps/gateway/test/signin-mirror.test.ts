// The sign-in settings and identities are mirrored to DB_ACCOUNTS (REGISTRY_MIRROR; registry v5,
// accounts D1 v4), so GET /api/instance (every public front-page view) and /api/me/identities read
// D1 and never the Registry DO (program reads.md, "No request reads a singleton"). Proved with a
// Registry binding that throws on any call: the reads answer from D1 alone, with what the Registry
// holds (and defaults for what D1 doesn't have yet: a new instance's).
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { registry } from "../src/env";
import { signinIdentities, signinSettings } from "../src/registry-client";
import { signInInfo } from "../src/signin/api";

const e = env;
const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
/** An env whose Registry can't be called: any DO call throws. */
const noRegistry = (): Env =>
  ({
    ...e,
    REGISTRY: new Proxy({} as DurableObjectNamespace, {
      get() {
        throw new Error("a Registry DO call");
      },
    }),
  }) as Env;

async function until<T>(
  f: () => Promise<T>,
  good: (v: T) => boolean,
  what: string,
): Promise<T> {
  const t0 = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await f();
      if (good(v)) return v;
      last = v;
    } catch (err) {
      last = err;
    }
    if (Date.now() - t0 > 15_000)
      throw new Error(`timed out: ${what}: ${String(last)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("sign-in settings and identities from D1", () => {
  it("GET /api/instance makes no DO call once the copy is mirrored, and has the administrator's change", async () => {
    const put = await SELF.fetch("http://h/api/admin/instance", {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ name: "Mirror Hall" }),
    });
    expect(put.status).toBe(200);
    // The write's answer carries D1's bookmark (registryWrite), so the administrator reads it back.
    expect(put.headers.get("x-githost-bookmark")).toMatch(/^accounts=/);
    const r = await until(
      () =>
        signInInfo(noRegistry()).then((x) =>
          x.json<{ name: string; join: string }>(),
        ),
      (x) => x.name === "Mirror Hall",
      "the name in D1",
    );
    expect(r.join).toBe((await registry(e).signinSettings()).join);
    // The policy too: one D1 query, the same settings the Registry holds.
    const pol = await SELF.fetch("http://h/api/admin/signin", {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ join: "domains", domains: ["example.org"] }),
    });
    expect(pol.status).toBe(200);
    const s = await until(
      () => signinSettings(noRegistry()),
      (x) => x.join === "domains",
      "the policy in D1",
    );
    expect(s).toEqual(await registry(e).signinSettings());
  });

  it("a person's identities come from D1, oldest first", async () => {
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "sm-ida" }),
    });
    expect(u.status).toBe(201);
    // A write says it called the Registry (tests/api's audit holds every GET to none).
    expect(Number(u.headers.get("x-githost-registry"))).toBeGreaterThan(0);
    const reg = registry(e);
    expect(
      (
        await reg.signinRestoreIdentity("sm-ida", {
          provider: "github",
          issuer: "https://github.com",
          subject: "101",
          login: "sm-ida",
          email: "ida@example.org",
          createdAt: 1000,
          lastUsedAt: null,
        })
      ).value,
    ).toBe("ok");
    expect(
      (
        await reg.signinRestoreIdentity("sm-ida", {
          provider: "google",
          issuer: "https://accounts.google.com",
          subject: "202",
          login: "sm-ida",
          email: null,
          createdAt: 2000,
          lastUsedAt: 3000,
        })
      ).value,
    ).toBe("ok");
    const ids = await until(
      () => signinIdentities(noRegistry(), "SM-IDA"),
      (x) => x.length === 2,
      "identities in D1",
    );
    expect(
      ids.map((i) => [i.provider, i.subject, i.email, i.createdAt]),
    ).toEqual([
      ["github", "101", "ida@example.org", 1000],
      ["google", "202", null, 2000],
    ]);
    expect(ids).toEqual(await reg.signinIdentities("sm-ida"));
  });
  it("without the copy's mirrored marker, the reads still never call the Registry", async () => {
    const db = e.accounts.withSession("first-primary");
    const was = await db
      .prepare("SELECT value FROM SignInSetting WHERE key = 'mirrored'")
      .first<{ value: string }>();
    await db.prepare("DELETE FROM SignInSetting WHERE key = 'mirrored'").run();
    try {
      const s = await signinSettings(noRegistry());
      expect(typeof s.join).toBe("string");
      expect(await signinIdentities(noRegistry(), "nobody-here")).toEqual([]);
    } finally {
      if (was !== null)
        await db
          .prepare(
            "INSERT OR REPLACE INTO SignInSetting (key, value) VALUES ('mirrored', ?)",
          )
          .bind(was.value)
          .run();
    }
  });
});
