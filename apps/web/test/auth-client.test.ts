// web's auth client (src/lib/services/auth-client.ts) against auth's own contract fixtures: each
// verify, sign-in and sign-out fixture a raw credential makes is sent through the client to a stand-in
// Account namespace that answers as the fixture says. The client must call the object, method and
// path the fixture names, with the credential as the bearer and the fixture's body, and read the
// answer (or refusal) back as the fixture has it. auth's own tests replay the same fixtures against
// the real Account, so the two sides meet in them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mint, parse } from "@githost/auth/credential";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import { ACCOUNTS, type Fixture } from "@githost/auth/fixtures/fixture";
import { ApiError } from "../src/lib/api-error.ts";
import {
  endSession,
  openSession,
  verify,
} from "../src/lib/services/auth-client.ts";
import type { DomainNamespace } from "../src/lib/services/domain.ts";
import { answered } from "./fake-domain.ts";

type AnyFixture = Fixture<unknown, unknown>;

interface Seen {
  object: string;
  method: string;
  url: string;
  authorization: string | null;
  body: unknown;
}

/** An Account namespace that answers every call with `f`'s status and answer, and records it. */
function accounts(f: AnyFixture, seen: Seen[]): DomainNamespace {
  return {
    getByName: (object) => ({
      async fetch(url, init) {
        const headers = new Headers(init?.headers);
        const text = typeof init?.body === "string" ? init.body : undefined;
        seen.push({
          object,
          method: init?.method ?? "GET",
          url,
          authorization: headers.get("authorization"),
          body: text === undefined ? undefined : JSON.parse(text),
        });
        return answered(
          f.status === 204 || f.answer === null
            ? new Response(null, { status: f.status })
            : Response.json(f.answer, { status: f.status }),
        );
      },
    }),
  };
}

/** The raw credential a fixture's caller stands for: a real token's text for its account and kind. */
function credentialOf(f: AnyFixture): string | undefined {
  const c = f.caller;
  if (c.kind !== "raw") return undefined;
  const own = ACCOUNTS[c.as];
  switch (c.token) {
    case "session":
      return mint("s", own);
    case "runner":
      return mint("a", own);
    case "tail-swapped": {
      // `as`'s token with its tail changed to the called account's id.
      const real = mint("p", own);
      const called = f.account === null ? own : ACCOUNTS[f.account];
      return real.replace(/\.\d+$/, `.${called}`);
    }
    default:
      return mint("p", own);
  }
}

const access = (f: AnyFixture, seen: Seen[]) => ({
  AccountDomain: accounts(f, seen),
});

/** The client call for a fixture's route, or undefined for a route web doesn't call this way. */
function callFor(
  f: AnyFixture,
  credential: string,
  seen: Seen[],
): Promise<unknown> | undefined {
  if (f.method === "POST" && f.route === "/verify") {
    const b = f.body as Parameters<typeof verify>[2];
    return verify(access(f, seen), credential, b);
  }
  if (f.method === "POST" && f.route === "/sessions")
    return openSession(access(f, seen), credential);
  if (f.method === "DELETE" && f.route === "/sessions/current")
    return endSession(access(f, seen), credential);
  return undefined;
}

void test("the client calls each raw-credential fixture's route as the fixture has it", async () => {
  let ran = 0;
  for (const f of Object.values(CREDENTIAL_FIXTURES) as readonly AnyFixture[]) {
    const credential = credentialOf(f);
    if (credential === undefined) continue;
    const seen: Seen[] = [];
    const call = callFor(f, credential, seen);
    if (call === undefined) continue;
    ran++;
    let answer: unknown;
    let refused: ApiError | undefined;
    try {
      answer = await call;
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      refused = e;
    }
    // Every credential here names an account, so the call reaches it: the object the fixture names.
    assert.equal(seen.length, 1, f.name);
    const s = seen[0]!;
    assert.equal(s.object, `a${parse(credential)!.accountId}`, f.name);
    if (f.account !== null)
      assert.equal(s.object, `a${ACCOUNTS[f.account]}`, f.name);
    assert.equal(s.method, f.method, f.name);
    assert.equal(new URL(s.url).pathname, f.path, f.name);
    assert.equal(s.authorization, `Bearer ${credential}`, f.name);
    if (f.body !== null) assert.deepEqual(s.body, f.body, f.name);
    if (f.status >= 400) {
      assert.ok(refused !== undefined, `${f.name}: refused`);
      assert.equal(refused.status, f.status, f.name);
      if (
        f.answer !== null &&
        typeof f.answer === "object" &&
        "message" in f.answer
      )
        assert.equal(refused.message, f.answer.message, f.name);
    } else {
      assert.equal(refused, undefined, f.name);
      if (f.status !== 204) assert.deepEqual(answer, f.answer, f.name);
    }
  }
  assert.ok(ran >= 6, `only ${ran} fixtures ran`);
});

void test("a cookie that names no account, or a kind verify doesn't take, never leaves web", async () => {
  const seen: Seen[] = [];
  const never: DomainNamespace = {
    getByName: (object) => ({
      fetch: async (url) => {
        seen.push({
          object,
          method: "",
          url,
          authorization: null,
          body: undefined,
        });
        return answered(new Response(null, { status: 500 }));
      },
    }),
  };
  const body = { aud: ["repo" as const], rid: "r", meter: null };
  for (const cookie of [
    "",
    "garbage",
    "ghs_" + "x".repeat(43) + ".1.101",
    // A login-tailed token from before phase 2, a refresh token, a job token's shape.
    "gho_" + "x".repeat(43) + "mona",
    mint("r", 101),
    "v2.e30.sig",
  ]) {
    await assert.rejects(
      verify({ AccountDomain: never }, cookie, body),
      (e: unknown) => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.status, 401);
        return true;
      },
    );
  }
  await endSession({ AccountDomain: never }, "garbage");
  assert.deepEqual(seen, []);
});
