// A returning sign-in reads its identity from D1 and writes only when something changes
// (signinUnchanged): a new identity, a stamp a day old, a new email. The writes are D1's own
// (src/signin/signin-d1.ts), so what one wrote is on the primary as it returns: an unlink can't be
// signed in with after it.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LAST_USED_STEP_MS, signinUnchanged } from "../src/registry-client";
import type * as SignIn from "../src/signin/signin";
import {
  signinLink,
  signinResolve,
  signinUnlink,
} from "../src/signin/signin-d1";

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
    const me = ext("401", "dee@example.org");
    // Unknown to D1: signinResolve answers.
    expect(await signinUnchanged(env.DB_ACCOUNTS, me)).toBeUndefined();
    expect(
      await signinLink(env, "sd-dee", me, me.email, {
        at: { createdAt: 1000, lastUsedAt: 2000 },
        person: true,
      }),
    ).toBe("ok");
    // Last used long ago: this sign-in stamps it.
    expect(await signinUnchanged(env.DB_ACCOUNTS, me)).toBeUndefined();
    const r = await signinResolve(env, me, { claim: false });
    expect(r).toEqual({ login: "sd-dee", claimed: false });
    // D1's primary has the stamp, so the next sign-in reads D1 alone.
    expect(await signinUnchanged(env.DB_ACCOUNTS, me)).toBe("sd-dee");
    expect(await signinUnchanged(env.DB_ACCOUNTS, { ...me, email: null })).toBe(
      "sd-dee",
    );
    // A new email, or a day on: signinResolve records it.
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

  it("an unlink is gone from D1 as it returns; never the last identity that works", async () => {
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "sd-ula" }),
    });
    expect(u.status).toBe(201);
    const keep = ext("501", null);
    const drop = {
      ...ext("502", null),
      provider: "google",
      issuer: "https://accounts.google.com",
    };
    for (const it of [keep, drop])
      expect(
        await signinLink(env, "sd-ula", it, null, {
          at: { createdAt: 1000, lastUsedAt: null },
          person: true,
        }),
      ).toBe("ok");
    await signinResolve(env, drop, { claim: false });
    expect(await signinUnchanged(env.DB_ACCOUNTS, drop)).toBe("sd-ula");
    const both = [
      { provider: "github", issuer: "https://github.com" },
      { provider: "google", issuer: "https://accounts.google.com" },
    ];
    expect(
      await signinUnlink(
        env,
        "sd-ula",
        { provider: drop.provider, subject: drop.subject },
        both,
      ),
    ).toBe("ok");
    expect(await signinUnchanged(env.DB_ACCOUNTS, drop)).toBeUndefined();
    const row = await env.DB_ACCOUNTS.withSession("first-primary")
      .prepare(
        "SELECT 1 FROM SignInIdentity WHERE provider = ? AND subject = ?",
      )
      .bind(drop.provider, drop.subject)
      .first();
    expect(row).toBeNull();
    // The last one that works stays; gone, it's missing.
    const k = { provider: keep.provider, subject: keep.subject };
    expect(await signinUnlink(env, "sd-ula", k, both)).toBe("last");
    expect(
      await signinUnlink(
        env,
        "sd-ula",
        { provider: drop.provider, subject: drop.subject },
        both,
      ),
    ).toBe("missing");
    // With its provider turned off it's no way in, so it may go.
    expect(await signinUnlink(env, "sd-ula", k, [both[1]!])).toBe("ok");
  });

  it("a link says whose an identity is, and how many a person may have", async () => {
    for (const login of ["sd-one", "sd-two"]) {
      const u = await SELF.fetch("http://h/api/users", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ login }),
      });
      expect(u.status).toBe(201);
    }
    const it1 = ext("701", null);
    expect(await signinLink(env, "sd-one", it1, null)).toBe("ok");
    expect(await signinLink(env, "SD-ONE", it1, null)).toBe("already");
    expect(await signinLink(env, "sd-two", it1, null)).toBe("other");
    expect(
      await signinLink(env, "sd-nobody", ext("702", null), null, {
        person: true,
      }),
    ).toBe("missing");
    for (let i = 1; i < 10; i++)
      expect(await signinLink(env, "sd-one", ext(`71${i}`, null), null)).toBe(
        "ok",
      );
    expect(await signinLink(env, "sd-one", ext("799", null), null)).toBe(
      "full",
    );
  });
});
