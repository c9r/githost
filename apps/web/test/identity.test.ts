// Who a page is for (src/lib/services/identity.ts): a session cookie through auth's verify, and the
// shed for cookies that don't verify. The random-cookie case is platform-lead's: a client that sends
// a fresh cookie each time must never earn a bucket of its own, and once its address is over, must
// stop costing auth a verify.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mint } from "@githost/auth/credential";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import type * as Credential from "@githost/auth/credential";
import { answered } from "./fake-domain.ts";
import {
  ANON_PERIOD_S,
  addressKey,
  identify,
  pageMeter,
  TOKEN_METER,
  tokenOf,
  type AccountNamespace,
  type AnonLimiter,
  type IdentityDeps,
} from "../src/lib/services/identity.ts";

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

/** The verify answer auth's fixtures give for a session, with the seal a stand-in's. */
function sessionAnswer(siteAdmin: boolean): Credential.Verified {
  const f = Object.values(CREDENTIAL_FIXTURES).find(
    (x) =>
      x.route === "/verify" &&
      x.caller.kind === "raw" &&
      x.caller.token === "session",
  );
  assert.ok(f !== undefined && f.answer !== null && "principal" in f.answer);
  return {
    ...f.answer,
    seal: "v2.seal",
    viewer: { siteAdmin, signedIn: true },
  };
}

interface World {
  deps: IdentityDeps;
  verifies: { object: string; bearer: string | null; body: unknown }[];
  charged: string[];
  spent: string[];
}

/** An Account namespace answering verify by `answer`, a limiter that allows `allow` per key. */
function world(answer: (bearer: string) => Response, allow = 60): World {
  const verifies: World["verifies"] = [];
  const charged: string[] = [];
  const spent: string[] = [];
  const counts = new Map<string, number>();
  const AccountDomain: AccountNamespace = {
    getByName: (object) => ({
      async fetch(_url, init) {
        const bearer =
          new Headers(init?.headers)
            .get("authorization")
            ?.replace(/^Bearer /, "") ?? null;
        verifies.push({
          object,
          bearer,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        });
        return answered(answer(bearer ?? ""));
      },
    }),
  };
  const AnonLimiter: AnonLimiter = {
    async limit({ key }) {
      charged.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= allow };
    },
  };
  return {
    deps: {
      AccountDomain,
      AnonLimiter,
      spend: (w) => spent.push(w),
      now: NOW,
      over: new Map(),
    },
    verifies,
    charged,
    spent,
  };
}

const page = (
  cookie: string | null,
  ip = "203.0.113.7",
  method = "GET",
  token = false,
) => ({
  token,
  cookie,
  ip,
  method,
  rid: "rid-1",
});
const refuse = () =>
  Response.json(
    { type: "bad_credentials", message: "Bad credentials" },
    { status: 401 },
  );

void test("no cookie: anonymous, and nothing is asked or charged", async () => {
  const w = world(refuse);
  assert.deepEqual(await identify(page(null), w.deps), {
    kind: "anonymous",
    dropCookie: false,
  });
  assert.deepEqual([w.verifies, w.charged, w.spent], [[], [], []]);
});

void test("a session: one verify at its account, for repo and auth, charging a page view", async () => {
  const session = mint("s", 101);
  const w = world(() => Response.json(sessionAnswer(false)));
  const id = await identify(page(session), w.deps);
  assert.deepEqual(id, {
    kind: "viewer",
    seal: "v2.seal",
    viewer: {
      name: "mona",
      kind: "user",
      admin: false,
      signedIn: true,
      accountId: 101,
    },
  });
  assert.equal(w.verifies.length, 1);
  assert.deepEqual(w.verifies[0], {
    object: "a101",
    bearer: session,
    body: {
      aud: ["repo", "auth"],
      rid: "rid-1",
      meter: pageMeter("GET"),
      page: true,
    },
  });
  assert.deepEqual(w.charged, []);
  assert.deepEqual(w.spent, ["auth verify"]);
  // A form's POST is a write: no page view, but a unit of core and the secondary write limit, as
  // an API client's write.
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const post = world(() => Response.json(sessionAnswer(false)));
    await identify(page(session, undefined, method), post.deps);
    assert.deepEqual(
      (post.verifies[0]!.body as { meter: unknown }).meter,
      { resource: "core", cost: 1, write: true, conditional: false },
      method,
    );
  }
});

void test("the administrator hint shows; an agent is an agent", async () => {
  const admin = await identify(
    page(mint("s", 103)),
    world(() => Response.json(sessionAnswer(true))).deps,
  );
  assert.ok(admin.kind === "viewer" && admin.viewer.admin);
  const bot = sessionAnswer(false);
  const agent = await identify(
    page(mint("s", 2 ** 40 + 1)),
    world(() =>
      Response.json({
        ...bot,
        principal: { ...bot.principal, type: "Bot", ownerId: 101 },
      } satisfies Credential.Verified),
    ).deps,
  );
  assert.ok(agent.kind === "viewer" && agent.viewer.kind === "agent");
});

void test("an agent's browser session (docs/api/runners.md): a page's viewer as the agent, verified as a page's", async () => {
  const browser = mint("w", 202);
  const w = world(() =>
    Response.json({
      ...sessionAnswer(false),
      principal: { accountId: 202, login: "scout", type: "Bot", ownerId: 101 },
      kind: "w",
      viewer: null,
    } satisfies Credential.Verified),
  );
  assert.deepEqual(await identify(page(browser), w.deps), {
    kind: "viewer",
    seal: "v2.seal",
    viewer: {
      name: "scout",
      kind: "agent",
      admin: false,
      signedIn: false,
      accountId: 202,
    },
  });
  // auth passes one only to a page's verify; a download's Authorization never says it's a page.
  const pageOf = (v: { body: unknown } | undefined): unknown =>
    v !== undefined && typeof v.body === "object" && v.body !== null
      ? Reflect.get(v.body, "page")
      : "no verify";
  assert.equal(pageOf(w.verifies[0]), true);
  const download = world(refuse);
  await identify(page(browser, undefined, "GET", true), download.deps);
  assert.equal(pageOf(download.verifies[0]), undefined);
});

void test("a cookie holding a token that isn't a session is dropped", async () => {
  const w = world(() =>
    Response.json({
      ...sessionAnswer(false),
      kind: "p",
      viewer: null,
    } satisfies Credential.Verified),
  );
  assert.deepEqual(await identify(page(mint("p", 101)), w.deps), {
    kind: "anonymous",
    dropCookie: true,
  });
});

void test("a 401 that isn't auth's word on the credential keeps the cookie, and nothing is charged", async () => {
  for (const type of [
    "claims-invalid",
    "claims-missing",
    "raw-token",
    undefined,
  ]) {
    const w = world(() =>
      Response.json(
        {
          ...(type === undefined ? {} : { type }),
          message: "refused on the way",
        },
        { status: 401 },
      ),
    );
    assert.deepEqual(
      await identify(page(mint("s", 101)), w.deps),
      { kind: "anonymous", dropCookie: false },
      String(type),
    );
    assert.deepEqual(w.charged, [], String(type));
  }
});

void test("over the account's own limit: a 429 with verify's Retry-After", async () => {
  const limited: Credential.Verified = {
    ...sessionAnswer(false),
    seal: null,
    rate: {
      core: { limit: 5000, used: 0, remaining: 5000, reset: 0 },
      graphql: { limit: 5000, used: 0, remaining: 5000, reset: 0 },
      web: { limit: 2000, used: 2000, remaining: 0, reset: 0 },
      resource: "web",
      refused: "secondary",
      retryAfter: 17,
    },
  };
  const w = world(() => Response.json(limited));
  assert.deepEqual(await identify(page(mint("s", 101)), w.deps), {
    kind: "limited",
    by: "account",
    retryAfter: 17,
  });
});

void test("a refused cookie is charged to the address and dropped", async () => {
  const w = world(refuse);
  assert.deepEqual(await identify(page(mint("s", 101)), w.deps), {
    kind: "anonymous",
    dropCookie: true,
  });
  assert.deepEqual(w.charged, ["anon:203.0.113.7"]);
  // One that names no account, or is a kind verify doesn't take, never reaches auth, and is charged
  // the same.
  for (const cookie of [
    "not-a-token",
    "ghs_" + "x".repeat(43) + ".1.101",
    // A login-tailed token from before phase 2, a refresh token, a job token's shape.
    "gho_" + "x".repeat(43) + "mona",
    mint("r", 101),
    "v2.e30.sig",
  ]) {
    const g = world(refuse);
    assert.deepEqual(
      await identify(page(cookie), g.deps),
      { kind: "anonymous", dropCookie: true },
      cookie,
    );
    assert.deepEqual(
      [g.verifies.length, g.charged],
      [0, ["anon:203.0.113.7"]],
      cookie,
    );
  }
});

void test("random cookies: never a bucket of their own, and once over, no more verifies", async () => {
  const allow = 5;
  const w = world(refuse, allow);
  const outcomes: string[] = [];
  for (let i = 0; i < 40; i++) {
    // A fresh, well-formed session cookie each time, for a different account each time.
    const id = await identify(page(mint("s", 1000 + i)), w.deps);
    outcomes.push(id.kind);
  }
  // Every refusal went to the one address bucket, never a per-cookie one.
  assert.ok(w.charged.every((k) => k === "anon:203.0.113.7"));
  // Under the limit, each costs one verify; the one that goes over is the last to.
  assert.equal(w.verifies.length, allow + 1);
  assert.deepEqual(
    outcomes.slice(0, allow),
    Array<string>(allow).fill("anonymous"),
  );
  assert.ok(outcomes.slice(allow).every((k) => k === "limited"));
  // Another address isn't held back by it.
  const other = await identify(page(mint("s", 9999), "198.51.100.1"), w.deps);
  assert.equal(other.kind, "anonymous");
  // After the period, the address is asked about again.
  const later = { ...w.deps, now: NOW + ANON_PERIOD_S * 1000 + 1 };
  await identify(page(mint("s", 5000)), later);
  assert.equal(w.verifies.length, allow + 3);
});

void test("from an address that went over, even a real session waits out the period", async () => {
  // The address went over on random cookies; this isolate remembers it. A real session from the same
  // address (a shared NAT) is held back for the period too: the cost of not asking auth.
  const w = world(refuse, 0);
  await identify(page(mint("s", 1)), w.deps);
  const id = await identify(page(mint("s", 101)), w.deps);
  assert.deepEqual(id, {
    kind: "limited",
    retryAfter: ANON_PERIOD_S,
    by: "address",
  });
});

void test("a limiter that fails refuses, as main did, without holding the address", async () => {
  const w = world(refuse);
  const deps = {
    ...w.deps,
    AnonLimiter: { limit: () => Promise.reject(new Error("down")) },
  };
  const failing = await identify(page(mint("s", 101)), deps);
  assert.deepEqual(failing, {
    kind: "limited",
    retryAfter: ANON_PERIOD_S,
    by: "address",
  });
  // A failure isn't the address going over: the next request asks the limiter again.
  assert.equal(deps.over.size, 0);
});

void test("an address's key: IPv4 whole, IPv6 by its /64", () => {
  assert.equal(addressKey("203.0.113.7"), "anon:203.0.113.7");
  assert.equal(addressKey("2001:db8:1:2:3:4:5:6"), "anon:2001:db8:1:2::/64");
  assert.equal(addressKey("2001:DB8:0001:0002::9"), "anon:2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8::1"), "anon:2001:db8:0:0::/64");
  assert.equal(addressKey(null), "anon:unknown");
});

void test("a download's token is read from Authorization as the API and git present it", () => {
  assert.equal(tokenOf("Bearer ghp_a.1.2"), "ghp_a.1.2");
  assert.equal(tokenOf("token ghp_a.1.2"), "ghp_a.1.2");
  assert.equal(tokenOf("Basic " + btoa("builder:ghp_a.1.2")), "ghp_a.1.2");
  assert.equal(tokenOf("Basic " + btoa("ghp_a.1.2:")), "ghp_a.1.2");
  assert.equal(tokenOf(null), null);
  assert.equal(tokenOf("Digest x"), null);
  assert.equal(tokenOf("Basic !!!"), null);
});

void test("a download's token: any credential the API takes, charged to core; refused, a 401", async () => {
  const token = mint("p", 101);
  const w = world(() =>
    Response.json({
      ...sessionAnswer(false),
      kind: "p",
    } satisfies Credential.Verified),
  );
  assert.deepEqual(
    await identify(page(token, undefined, "GET", true), w.deps),
    {
      kind: "viewer",
      seal: "v2.seal",
      viewer: {
        name: "mona",
        kind: "user",
        admin: false,
        signedIn: true,
        accountId: 101,
      },
    },
  );
  assert.deepEqual(w.verifies[0]?.body, {
    aud: ["repo", "auth"],
    rid: "rid-1",
    meter: TOKEN_METER,
  });
  // The same token as a page's cookie is dropped: a page takes only a session.
  const asCookie = world(() =>
    Response.json({
      ...sessionAnswer(false),
      kind: "p",
    } satisfies Credential.Verified),
  );
  assert.deepEqual(await identify(page(token), asCookie.deps), {
    kind: "anonymous",
    dropCookie: true,
  });
  const bad = world(refuse);
  assert.deepEqual(
    await identify(page(token, undefined, "GET", true), bad.deps),
    { kind: "refused", message: "Bad credentials" },
  );
  const message = "This agent was revoked at 2026-12-15T22:40:04Z";
  const ended = world(() =>
    Response.json({ type: "agent-revoked", message }, { status: 401 }),
  );
  assert.deepEqual(
    await identify(page(token, undefined, "GET", true), ended.deps),
    { kind: "refused", message },
  );
});
