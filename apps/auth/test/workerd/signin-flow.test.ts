// The browser's sign-in, end to end against a fake GitHub (test/fake-github.ts): a start seals the
// flow and sends the browser to the provider; the callback signs a known person in, sends someone
// new to /join or refuses them, and links an identity for someone signed in; a join makes the
// account and signs in, and finishes one that stopped; sign-out ends the session.
import {
  SELF,
  createScheduledController,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as Credential from "../../src/credential/credential.ts";
import { createAccount } from "@githost/directory/accounts";
import { reads } from "@githost/directory/d1";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import worker from "../../src/index.ts";
import {
  JOIN_WINDOW_MS,
  SWEEP_BATCH,
  sweepJoins,
} from "../../src/signin/signin-sweep.ts";
import { sha256b64url } from "../../src/signin/seal.ts";
import { fixtureCode } from "../fake-github.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { makeWorld, rawToken, send } from "./replay.ts";

const ORIGIN = "http://127.0.0.1:8787";
const CLAIM_CODE = "fixture-claim-code-0123456789-abcdef";

/** A browser's cookie jar: what auth set, by name. */
class Jar {
  readonly cookies = new Map<string, string>();
  /** Each cookie's Path, as last set: where the browser would send it. */
  readonly paths = new Map<string, string>();
  /** Each cookie's Max-Age, in seconds, as last set. */
  readonly maxAges = new Map<string, number>();
  take(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      this.paths.set(name, /; Path=([^;]*)/.exec(line)?.[1] ?? "");
      this.maxAges.set(name, Number(/; Max-Age=(\d+)/.exec(line)?.[1] ?? "0"));
      if (/Max-Age=0/.test(line) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => k + "=" + v).join("; ");
  }
}

async function browse(
  jar: Jar,
  method: string,
  path: string,
  fields: Record<string, string> | null = null,
  origin = ORIGIN,
): Promise<{ status: number; location: string }> {
  const response = await SELF.fetch(ORIGIN + path, {
    method,
    redirect: "manual",
    headers: {
      Cookie: jar.header(),
      ...(fields === null
        ? {}
        : {
            Origin: origin,
            "Content-Type": "application/x-www-form-urlencoded",
          }),
    },
    ...(fields === null
      ? {}
      : { body: new URLSearchParams(fields).toString() }),
  });
  jar.take(response);
  await response.body?.cancel();
  return {
    status: response.status,
    location: response.headers.get("Location") ?? "",
  };
}

/** Sign in at GitHub as whoever `code` names: the start, then the provider's return. */
async function signIn(
  jar: Jar,
  code: string,
  fields: Record<string, string> = { next: "/dashboard" },
): Promise<{ status: number; location: string }> {
  const started = await browse(jar, "POST", "/signin/github", fields);
  expect(started.status).toBe(303);
  const to = new URL(started.location);
  expect(to.origin + to.pathname).toBe(
    "https://github.com/login/oauth/authorize",
  );
  expect(to.searchParams.get("code_challenge_method")).toBe("S256");
  const state = to.searchParams.get("state") ?? "";
  return await browse(
    jar,
    "GET",
    "/signin/github/callback?" +
      new URLSearchParams({ code, state }).toString(),
  );
}

/** The session in the jar verifies at its account, as the fronts check it. */
async function sessionWorks(jar: Jar): Promise<boolean> {
  const token = jar.cookies.get("githost_session");
  const parsed = token === undefined ? null : Credential.verifiable(token);
  if (token === undefined || parsed === null) return false;
  const verified = await env.AccountDomain.getByName(
    Account.objectName({ accountId: parsed.accountId }),
  ).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await verified.body?.cancel();
  return verified.status === 200;
}

async function seed(
  sql: string,
  ...values: (string | number)[]
): Promise<void> {
  await env.signin
    .prepare(sql + " RETURNING 1")
    .bind(...values)
    .all();
}

/** Each test's own new person, since the directory keeps its logins across tests. */
let serial = 0;
const newcomer = (): { id: number; login: string; email: string } => {
  serial += 1;
  const login =
    "newcomer" + String(Date.now() % 100_000) + "x" + String(serial);
  return { id: 900_000 + serial, login, email: login + "@example.com" };
};

describe("signing in with GitHub", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0)",
      ACCOUNTS.person,
    );
  });

  it("signs a known person in and sends them on to `next`", async () => {
    const jar = new Jar();
    const done = await signIn(
      jar,
      fixtureCode(583231, "mona", "mona@example.com"),
    );
    expect(done).toEqual({ status: 303, location: "/dashboard" });
    expect(jar.cookies.has("githost_signin")).toBe(false);
    expect(await sessionWorks(jar)).toBe(true);
    // The session slides with use, so the browser keeps its cookie as long as it will.
    expect(jar.maxAges.get("githost_session")).toBe(
      Credential.SESSION_COOKIE_S,
    );
  });

  it("refuses a callback whose state isn't the flow's, and a start from another site", async () => {
    const jar = new Jar();
    await browse(jar, "POST", "/signin/github", { next: "/" });
    const wrong = await browse(
      jar,
      "GET",
      "/signin/github/callback?code=x&state=not-the-state",
    );
    expect(wrong.location).toBe("/signin?error=state");
    const crossSite = await browse(
      new Jar(),
      "POST",
      "/signin/github",
      { next: "/" },
      "https://evil.example",
    );
    expect(crossSite.location).toBe("/signin?error=cross_site");
  });

  it("says why GitHub refused the code", async () => {
    const done = await signIn(new Jar(), "not-a-fixture");
    expect(done.location).toBe("/signin?error=code");
  });

  it("answers 404 for a provider that's off", async () => {
    const off = await browse(new Jar(), "POST", "/signin/google", {
      next: "/",
    });
    expect(off.status).toBe(404);
  });

  it("refuses someone new the policy doesn't admit", async () => {
    const someone = newcomer();
    const done = await signIn(
      new Jar(),
      fixtureCode(someone.id, someone.login, someone.email),
    );
    expect(done.location).toBe(
      "/join/refused?" +
        new URLSearchParams({
          reason: "invite",
          provider: "github",
          as: someone.email,
        }).toString(),
    );
  });

  it("refuses someone new whose email another person signs in with, even where anyone may join", async () => {
    await seed(
      "INSERT INTO settings (key, value) VALUES ('join', '\"open\"') " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
    const someone = newcomer();
    const done = await signIn(
      new Jar(),
      fixtureCode(someone.id, someone.login, "mona@example.com"),
    );
    expect(done.location).toBe(
      "/join/refused?" +
        new URLSearchParams({
          reason: "email_in_use",
          provider: "github",
          as: "mona@example.com",
        }).toString(),
    );
  });

  it("refuses someone new whose GitHub account has no verified email, when the instance asks for one", async () => {
    await seed(
      "INSERT INTO settings (key, value) VALUES ('join', '\"open\"'), ('verifiedEmail', 'true') " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
    const someone = newcomer();
    const done = await signIn(
      new Jar(),
      fixtureCode(someone.id, someone.login, "-"),
    );
    expect(done.location).toBe(
      "/join/refused?" +
        new URLSearchParams({
          reason: "email_unverified",
          provider: "github",
          as: someone.login,
        }).toString(),
    );
    // Nothing was made: no identity for them.
    const made = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first();
    expect(made).toBeNull();
  });

  it("sends someone invited to /join, makes their account, and signs them in", async () => {
    const someone = newcomer();
    await seed(
      "INSERT INTO invites (email, invited_by, created_at) VALUES (?, ?, 0)",
      someone.email,
      ACCOUNTS.admin,
    );
    const jar = new Jar();
    const pending = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
    );
    expect(pending.location).toBe(
      "/join?" +
        new URLSearchParams({
          provider: "github",
          login: someone.login,
          as: someone.email,
        }).toString(),
    );
    expect(jar.cookies.has("githost_join")).toBe(true);
    // Everywhere, so web's /join sees one is pending and shows the form.
    expect(jar.paths.get("githost_join")).toBe("/");
    const joinCookie = jar.cookies.get("githost_join") ?? "";

    const bad = await browse(jar, "POST", "/signin/join", { login: "-no-" });
    expect(new URL(bad.location, ORIGIN).searchParams.get("error")).toBe(
      "invalid",
    );
    const joined = await browse(jar, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(joined).toEqual({ status: 303, location: "/dashboard" });
    expect(jar.cookies.has("githost_join")).toBe(false);
    // Cleared where it was set: a browser keeps a cookie cleared at another path.
    expect(jar.paths.get("githost_join")).toBe("/");
    expect(await sessionWorks(jar)).toBe(true);

    const row = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ account_id: number }>();
    const invite = await env.signin
      .prepare("SELECT used_by FROM invites WHERE email = ?")
      .bind(someone.email)
      .first<{ used_by: number | null }>();
    expect(invite?.used_by).toBe(row?.account_id);

    // A second submit of the same form (a double click) finishes as the first did.
    const again = new Jar();
    again.cookies.set("githost_join", joinCookie);
    const twice = await browse(again, "POST", "/signin/join", {
      login: someone.login + "-other",
    });
    expect(twice).toEqual({ status: 303, location: "/dashboard" });
    expect(await sessionWorks(again)).toBe(true);
  });

  it("links another identity for someone signed in, and refuses one that's someone else's", async () => {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    const other = newcomer();
    const linked = await signIn(jar, fixtureCode(other.id, other.login, null), {
      intent: "link",
      next: "/",
    });
    expect(linked.location).toBe("/settings/sign-in?linked=github");
    const again = await signIn(jar, fixtureCode(other.id, other.login, null), {
      intent: "link",
      next: "/",
    });
    expect(again.location).toBe("/settings/sign-in?error=linked");

    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '777', ?, NULL, 0)",
      ACCOUNTS.admin,
    );
    const theirs = await signIn(jar, fixtureCode(777, "someone", null), {
      intent: "link",
      next: "/",
    });
    expect(theirs.location).toBe("/settings/sign-in?error=linked_other");
  });

  it("links nothing for a session a token opened: the identity would outlive the token", async () => {
    const account = env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS.person }),
    );
    const token = await rawToken("person", "personal", "person");
    const opened = await account.fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
    });
    expect(opened.status).toBe(201);
    const { session } = await opened.json<{ session: string }>();
    const stranger = newcomer();
    const refused = "/settings/sign-in?error=token_session";

    // At the start: it never reaches the provider.
    const jar = new Jar();
    jar.cookies.set("githost_session", session);
    const started = await browse(jar, "POST", "/signin/github", {
      intent: "link",
    });
    expect(started.location).toBe(refused);

    // At the provider's answer: started signed in, then the browser's session is a token's.
    const swapped = new Jar();
    await signIn(swapped, fixtureCode(583231, "mona", "mona@example.com"));
    const begun = await browse(swapped, "POST", "/signin/github", {
      intent: "link",
    });
    const state = new URL(begun.location).searchParams.get("state") ?? "";
    swapped.cookies.set("githost_session", session);
    const answered = await browse(
      swapped,
      "GET",
      "/signin/github/callback?" +
        new URLSearchParams({
          code: fixtureCode(stranger.id, stranger.login, null),
          state,
        }).toString(),
    );
    expect(answered.location).toBe(refused);
    const linked = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(stranger.id))
      .first();
    expect(linked).toBe(null);
  });

  it("sends a link without a session to sign in first", async () => {
    const started = await browse(new Jar(), "POST", "/signin/github", {
      intent: "link",
      next: "/",
    });
    expect(started.location).toBe(
      "/signin?next=" + encodeURIComponent("/settings/sign-in"),
    );
  });

  it("signs out: the session ends and its cookie is cleared", async () => {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    const kept = new Jar();
    kept.cookies.set(
      "githost_session",
      jar.cookies.get("githost_session") ?? "",
    );
    const out = await browse(jar, "POST", "/signin/out", { next: "/bye" });
    expect(out).toEqual({ status: 303, location: "/bye" });
    expect(jar.cookies.has("githost_session")).toBe(false);
    expect(await sessionWorks(kept)).toBe(false);
  });
});

/** Whether this account's row says it's a site administrator. */
async function isAdmin(accountId: number): Promise<boolean> {
  const row = await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId })),
    (_instance, state) =>
      state.storage.sql
        .exec<{ siteAdmin: number }>(
          "SELECT siteAdmin FROM Account WHERE accountId = ?",
          accountId,
        )
        .toArray(),
  );
  // The directory's display copy says the same (PUT /site-admin writes it last).
  const listed = await env.directory
    .prepare("SELECT site_admin FROM accounts WHERE id = ?")
    .bind(accountId)
    .first<{ site_admin: number }>();
  expect(listed?.site_admin === 1).toBe(row[0]?.siteAdmin === 1);
  return row[0]?.siteAdmin === 1;
}

describe("claiming the first administrator", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0)",
      ACCOUNTS.person,
    );
  });

  it("lets someone new with the code join an invite-only instance and claim it", async () => {
    const someone = newcomer();
    const jar = new Jar();
    const pending = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
      { intent: "claim", code: CLAIM_CODE },
    );
    expect(new URL(pending.location, ORIGIN).pathname).toBe("/join");
    const joined = await browse(jar, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(joined.location).toBe("/join/claim");
    const claimed = await browse(jar, "POST", "/signin/claim", {});
    expect(claimed).toEqual({
      status: 303,
      location: "/settings/instance/sign-in?claimed=1",
    });
    expect(jar.cookies.has("githost_claim")).toBe(false);

    const row = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ account_id: number }>();
    const accountId = row?.account_id ?? 0;
    expect(await isAdmin(accountId)).toBe(true);
    const listed = await env.signin
      .prepare("SELECT account_id FROM admins WHERE account_id = ?")
      .bind(accountId)
      .first<{ account_id: number }>();
    expect(listed?.account_id).toBe(accountId);

    // Once claimed, the code does nothing for anyone else.
    const mona = new Jar();
    await signIn(mona, fixtureCode(583231, "mona", "mona@example.com"));
    const late = await browse(mona, "POST", "/signin/claim", {
      code: CLAIM_CODE,
    });
    expect(late.location).toBe("/join/claim?error=claimed");
    expect(await isAdmin(ACCOUNTS.person)).toBe(false);
  });

  it("refuses a wrong code at the start and at the claim, and a claim without a session", async () => {
    const start = await browse(new Jar(), "POST", "/signin/github", {
      intent: "claim",
      code: "not-the-code",
    });
    expect(start.location).toBe("/join/claim?error=code");
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    const wrong = await browse(jar, "POST", "/signin/claim", {
      code: "not-the-code",
    });
    expect(wrong.location).toBe("/join/claim?error=code");
    const anonymous = await browse(new Jar(), "POST", "/signin/claim", {
      code: CLAIM_CODE,
    });
    expect(anonymous.location).toBe("/join/claim?error=session");
  });

  it("lets someone signed in claim with the code typed, and again harmlessly", async () => {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    for (let i = 0; i < 2; i++) {
      const claimed = await browse(jar, "POST", "/signin/claim", {
        code: CLAIM_CODE,
      });
      expect(claimed.location).toBe("/settings/instance/sign-in?claimed=1");
    }
    expect(await isAdmin(ACCOUNTS.person)).toBe(true);
  });
});

/** The directory as auth writes it. */
const directoryWriter = () => ({
  reads: reads(env.directory),
  expected: DIRECTORY_MIGRATIONS.length,
});

/** A join that claimed `login` with `key` and stopped there, as a crash would leave it. */
async function stoppedJoin(
  subject: number,
  login: string,
  key: string,
  at: number,
): Promise<number> {
  await seed(
    "INSERT INTO joins (provider, issuer, subject, join_key, created_at) " +
      "VALUES ('github', 'https://github.com', ?, ?, ?)",
    String(subject),
    key,
    at,
  );
  return (
    await createAccount(directoryWriter(), {
      login,
      type: "User",
      joinKey: key,
    })
  ).id;
}

describe("a join that stopped after claiming its login", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed("INSERT INTO settings (key, value) VALUES ('join', '\"open\"')");
  });

  it("is taken over by the same identity's next join, and by no one else's", async () => {
    const someone = newcomer();
    const claimed = await stoppedJoin(
      someone.id,
      someone.login,
      "key-" + someone.login,
      Date.now(),
    );

    const stranger = newcomer();
    const other = new Jar();
    await signIn(
      other,
      fixtureCode(stranger.id, stranger.login, stranger.email),
    );
    const taken = await browse(other, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(new URL(taken.location, ORIGIN).searchParams.get("error")).toBe(
      "taken",
    );

    const jar = new Jar();
    await signIn(jar, fixtureCode(someone.id, someone.login, someone.email));
    const joined = await browse(jar, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(joined).toEqual({ status: 303, location: "/dashboard" });
    expect(await sessionWorks(jar)).toBe(true);
    const row = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ account_id: number }>();
    expect(row?.account_id).toBe(claimed);
    const left = await env.signin
      .prepare("SELECT count(*) AS n FROM joins WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("is freed by the sweep a day on, while a recent one is kept", async () => {
    const now = Date.now();
    const gone = newcomer();
    const kept = newcomer();
    await stoppedJoin(
      gone.id,
      gone.login,
      "key-" + gone.login,
      now - JOIN_WINDOW_MS - 1,
    );
    const keptId = await stoppedJoin(
      kept.id,
      kept.login,
      "key-" + kept.login,
      now - 60_000,
    );

    const freed = await sweepJoins(env, now);
    expect(freed).toHaveLength(1);
    const logins = await env.directory
      .prepare("SELECT login FROM accounts WHERE login IN (?, ?)")
      .bind(gone.login, kept.login)
      .all<{ login: string }>();
    expect(logins.results.map((r) => r.login)).toEqual([kept.login]);
    expect(freed).not.toContain(keptId);

    // The freed login is anyone's again.
    const jar = new Jar();
    await signIn(jar, fixtureCode(gone.id + 1_000, gone.login + "y", null));
    const joined = await browse(jar, "POST", "/signin/join", {
      login: gone.login,
    });
    expect(joined.location).toBe("/dashboard");
  });

  it("drains a backlog past one run's batch, a batch a run", async () => {
    const old = Date.now() - JOIN_WINDOW_MS - 60_000;
    for (let i = 0; i < 2 * SWEEP_BATCH + 5; i++) {
      const someone = newcomer();
      await stoppedJoin(
        someone.id,
        someone.login,
        "backlog-" + someone.login,
        old,
      );
    }
    const held = async (): Promise<number> =>
      (
        await env.directory
          .prepare(
            "SELECT count(*) AS n FROM accounts WHERE join_key LIKE 'backlog-%'",
          )
          .first<{ n: number }>()
      )?.n ?? -1;

    // Each cron run frees one batch, and the next run goes on where it stopped.
    const left: number[] = [];
    for (let run = 0; run < 3; run++) {
      await worker.scheduled(createScheduledController(), env);
      left.push(await held());
    }
    expect(left).toEqual([SWEEP_BATCH + 5, 5, 0]);
  }, 60_000);
});

/** Issue mona a sign-in link as the administrator: its URL's path and query, on this origin. */
async function issueLink(): Promise<string> {
  const issued = await send(SERVICE_FIXTURES.signInLink);
  expect(issued.status).toBe(201);
  const url: unknown =
    typeof issued.body === "object" && issued.body !== null
      ? Reflect.get(issued.body, "url")
      : undefined;
  if (typeof url !== "string") throw new Error("no link");
  const parsed = new URL(url);
  expect(parsed.origin).toBe(ORIGIN);
  return parsed.pathname + parsed.search;
}

/** Whose an identity is, by GitHub's id. */
async function ownerOf(githubId: number): Promise<number | undefined> {
  const row = await env.signin
    .prepare("SELECT account_id FROM identities WHERE subject = ?")
    .bind(String(githubId))
    .first<{ account_id: number }>();
  return row?.account_id;
}

describe("a one-time sign-in link", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    // Invite only: the link lets its person in all the same.
    await seed(
      "INSERT INTO settings (key, value) VALUES ('join', '\"invite\"') " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
  });

  it("connects whatever provider its person continues with, signs them in, and works once", async () => {
    const link = await issueLink();
    const jar = new Jar();
    const followed = await browse(jar, "GET", link);
    expect(followed).toEqual({ status: 303, location: "/join/link?for=mona" });
    expect(jar.cookies.has("githost_link")).toBe(true);

    const someone = newcomer();
    const done = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
      { intent: "account" },
    );
    expect(done).toEqual({
      status: 303,
      location: "/settings/sign-in?linked=github",
    });
    expect(jar.cookies.has("githost_link")).toBe(false);
    expect(await sessionWorks(jar)).toBe(true);
    expect(await ownerOf(someone.id)).toBe(ACCOUNTS.person);

    // Used up.
    const again = await browse(new Jar(), "GET", link);
    expect(again.location).toBe("/join/link?error=link");
  });

  it("leaves the link usable when the identity is someone else's", async () => {
    const link = await issueLink();
    const taken = newcomer();
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', ?, ?, NULL, 0)",
      String(taken.id),
      ACCOUNTS.stranger,
    );
    const jar = new Jar();
    await browse(jar, "GET", link);
    const refused = await signIn(
      jar,
      fixtureCode(taken.id, taken.login, taken.email),
      { intent: "account" },
    );
    expect(refused.location).toBe("/join/link?error=linked_other");
    expect(await ownerOf(taken.id)).toBe(ACCOUNTS.stranger);
    expect((await browse(new Jar(), "GET", link)).location).toBe(
      "/join/link?for=mona",
    );
  });

  it("is refused once replaced, revoked or expired, and without its cookie", async () => {
    const first = await issueLink();
    const second = await issueLink();
    expect((await browse(new Jar(), "GET", first)).location).toBe(
      "/join/link?error=link",
    );
    const revoked = await send(SERVICE_FIXTURES.signInLinkRevoke);
    expect(revoked.status).toBe(204);
    expect((await browse(new Jar(), "GET", second)).location).toBe(
      "/join/link?error=link",
    );

    const code = "expired-" + String(Date.now());
    await seed(
      "INSERT INTO links (hash, account_id, created_by, created_at, expires_at) " +
        "VALUES (?, ?, ?, 0, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET hash = excluded.hash, expires_at = excluded.expires_at",
      await sha256b64url(code),
      ACCOUNTS.person,
      ACCOUNTS.admin,
      Date.now() - 1,
    );
    expect(
      (await browse(new Jar(), "GET", "/signin/link?code=" + code)).location,
    ).toBe("/join/link?error=link");

    const bare = await browse(new Jar(), "POST", "/signin/github", {
      intent: "account",
    });
    expect(bare.location).toBe("/join/link?error=link");
  });
});

describe("a browser that's signed in already", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0) " +
        "ON CONFLICT DO NOTHING",
      ACCOUNTS.person,
    );
  });

  async function signedIn(): Promise<Jar> {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    expect(await sessionWorks(jar)).toBe(true);
    return jar;
  }

  it("isn't signed in again: a start, a provider's answer and a join go to /signin", async () => {
    const jar = await signedIn();
    const started = await browse(jar, "POST", "/signin/github", { next: "/" });
    expect(started).toEqual({ status: 303, location: "/signin" });

    // A flow started signed out (another tab), answered once signed in, changes nothing.
    const other = new Jar();
    const flow = await browse(other, "POST", "/signin/github", { next: "/" });
    const state = new URL(flow.location).searchParams.get("state") ?? "";
    const session = jar.cookies.get("githost_session") ?? "";
    other.cookies.set("githost_session", session);
    const someone = newcomer();
    const answered = await browse(
      other,
      "GET",
      "/signin/github/callback?" +
        new URLSearchParams({
          code: fixtureCode(someone.id, someone.login, someone.email),
          state,
        }).toString(),
    );
    expect(answered.location).toBe("/signin");
    expect(other.cookies.get("githost_session")).toBe(session);
    expect(await ownerOf(someone.id)).toBeUndefined();
  });

  it("still links from Settings", async () => {
    const jar = await signedIn();
    const someone = newcomer();
    const linked = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
      { intent: "link" },
    );
    expect(linked.location).toBe("/settings/sign-in?linked=github");
  });
});

describe("a start at another address of the instance", () => {
  it("is sent to start again at the public origin", async () => {
    const elsewhere = "http://localhost:8787";
    const response = await SELF.fetch(elsewhere + "/signin/github", {
      method: "POST",
      redirect: "manual",
      headers: {
        Origin: elsewhere,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "next=%2F",
    });
    await response.body?.cancel();
    expect(response.headers.get("Location")).toBe(
      ORIGIN + "/signin?error=host",
    );
  });
});
