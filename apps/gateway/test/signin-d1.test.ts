// A returning sign-in reads its identity from D1 and writes the Registry only when something
// changes (signinUnchanged): a new identity, a stamp a day old, a new email. Because sign-in trusts
// D1's copy, an unlink must reach it before the unlink returns, whatever backlog the mirror has:
// identities drain ahead of every other table (MirrorTable.first).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { registry } from "../src/env";
import type { Registry } from "../src/registry";
import { LAST_USED_STEP_MS, signinUnchanged } from "../src/registry-client";
import { MIRROR_KEYS } from "../src/mirror";
import type * as SignIn from "../src/signin/signin";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const ext = (subject: string, email: string | null): SignIn.External => ({
  provider: "github",
  issuer: "https://github.com",
  subject,
  email,
  emails: email === null ? [] : [email],
  unverifiedEmail: false,
  name: "Dee",
  suggest: "sd-dee",
});

describe("sign-in reads D1, and writes only on change", () => {
  it("a returning sign-in within a day with the same email needs no write; anything else does", async () => {
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "sd-dee" }),
    });
    expect(u.status).toBe(201);
    const reg = registry(env);
    const me = ext("401", "dee@example.org");
    // Unknown to D1: the Registry answers.
    expect(await signinUnchanged(env.DB_ACCOUNTS, me)).toBeUndefined();
    await reg.signinRestoreIdentity("sd-dee", {
      ...me,
      login: "sd-dee",
      createdAt: 1000,
      lastUsedAt: 2000,
    });
    // Last used long ago: this sign-in stamps it.
    expect(await signinUnchanged(env.DB_ACCOUNTS, me)).toBeUndefined();
    const r = await reg.signinResolve(me, { claim: false });
    expect(r.value).toEqual({ login: "sd-dee", claimed: false });
    // The write awaited its flush: D1's primary has the stamp, so the next sign-in reads D1 alone.
    expect(await signinUnchanged(env.DB_ACCOUNTS, me)).toBe("sd-dee");
    expect(await signinUnchanged(env.DB_ACCOUNTS, { ...me, email: null })).toBe(
      "sd-dee",
    );
    // A new email, or a day on: the Registry records it.
    expect(
      await signinUnchanged(env.DB_ACCOUNTS, {
        ...me,
        email: "dee@example.com",
      }),
    ).toBeUndefined();
    expect(
      await signinUnchanged(
        env.DB_ACCOUNTS,
        me,
        Date.now() + LAST_USED_STEP_MS,
      ),
    ).toBeUndefined();
  });

  it("an unlink reaches D1 before it returns, ahead of a mirror backlog", async () => {
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "sd-ula" }),
    });
    expect(u.status).toBe(201);
    const reg = registry(env);
    const keep = ext("501", null);
    const drop = {
      ...ext("502", null),
      provider: "google",
      issuer: "https://accounts.google.com",
    };
    for (const it of [keep, drop])
      await reg.signinRestoreIdentity("sd-ula", {
        ...it,
        login: "sd-ula",
        createdAt: 1000,
        lastUsedAt: null,
      });
    await reg.signinResolve(drop, { claim: false });
    expect(await signinUnchanged(env.DB_ACCOUNTS, drop)).toBe("sd-ula");

    // A backlog longer than one flush drains (8 pages): keys of accounts that don't exist, as a
    // migration's re-queue leaves (their drain deletes nothing that's there).
    const backlog = MIRROR_KEYS * 9;
    await runInDurableObject(reg, (_: Registry, state) => {
      state.storage.sql.exec(
        "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'accounts', json_array(900000000 + n) FROM i",
        backlog,
      );
    });
    try {
      const un = await reg.signinUnlink(
        "sd-ula",
        { provider: drop.provider, subject: drop.subject },
        [
          { provider: "github", issuer: "https://github.com" },
          { provider: "google", issuer: "https://accounts.google.com" },
        ],
      );
      expect(un.value).toBe("ok");
      // Gone from D1 as the unlink returns: sign-in can't find it there.
      expect(await signinUnchanged(env.DB_ACCOUNTS, drop)).toBeUndefined();
      const row = await env.DB_ACCOUNTS.withSession("first-primary")
        .prepare(
          "SELECT 1 FROM SignInIdentity WHERE provider = ? AND subject = ?",
        )
        .bind(drop.provider, drop.subject)
        .first();
      expect(row).toBeNull();
    } finally {
      await runInDurableObject(reg, (_: Registry, state) => {
        state.storage.sql.exec(
          "DELETE FROM mirror_outbox WHERE tbl = 'accounts' AND json_extract(k, '$[0]') > 900000000",
        );
      });
    }
  });
  it("a flush that drains identities first still drains everyone else's keys", async () => {
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "sd-fla" }),
    });
    expect(u.status).toBe(201);
    const reg = registry(env);
    const me = ext("601", null);
    await reg.signinRestoreIdentity("sd-fla", {
      ...me,
      login: "sd-fla",
      createdAt: 1000,
      lastUsedAt: 2000,
    });
    // A setting waits in the outbox (as a claim's does, beside its new identity)...
    await runInDurableObject(reg, (_: Registry, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO SignInSetting (key, value) VALUES ('name', ?)",
        JSON.stringify("Flush Hall"),
      );
    });
    // ...and a write that queues an identity flushes both before it returns.
    await reg.signinResolve(me, { claim: false });
    const row = await env.DB_ACCOUNTS.withSession("first-primary")
      .prepare("SELECT value FROM SignInSetting WHERE key = 'name'")
      .first<{ value: string }>();
    expect(row?.value).toBe(JSON.stringify("Flush Hall"));
  });
});
