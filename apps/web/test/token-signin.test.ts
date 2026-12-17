// Sign in with a name and token (src/lib/services/token-signin.ts): auth opens the session on the
// Account the token names; web checks the name against the account, and sheds refusals on the
// caller's address as identify() sheds cookies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mint } from "@githost/auth/credential";
import type * as Credential from "@githost/auth/credential";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import { answered } from "./fake-domain.ts";
import type { AccountNamespace } from "../src/lib/services/identity.ts";
import { signInWithToken } from "../src/lib/services/token-signin.ts";

interface Call {
  object: string;
  method: string;
  path: string;
  bearer: string | null;
}

/** An Account namespace answering by `answer`, and an address that's under until `allow` refusals. */
function world(answer: (call: Call) => Response, allow = 60) {
  const calls: Call[] = [];
  const spent: string[] = [];
  let charged = 0;
  const AccountDomain: AccountNamespace = {
    getByName: (object) => ({
      async fetch(url, init) {
        const call = {
          object,
          method: init?.method ?? "GET",
          path: new URL(url).pathname,
          bearer:
            new Headers(init?.headers)
              .get("authorization")
              ?.replace(/^Bearer /, "") ?? null,
        };
        calls.push(call);
        return answered(answer(call));
      },
    }),
  };
  return {
    calls,
    spent,
    charged: () => charged,
    deps: {
      AccountDomain,
      spend: (what: string) => spent.push(what),
      chargeAddress: async () => ++charged <= allow,
    },
  };
}

/** Tokens are random: each test's are minted once here. */
const TOKEN = mint("p", 101);
const SESSION = mint("s", 101);

/** auth's answer to a sign-in with mona's full token (its fixture), as `login` and with our session. */
const opened = (login: string) =>
  Response.json({
    ...CREDENTIAL_FIXTURES.signInWithAFullPersonalToken.answer,
    session: SESSION,
    expiresAt: 1_900_000_000_000,
    account: {
      ...CREDENTIAL_FIXTURES.signInWithAFullPersonalToken.answer.account,
      accountId: 101,
      login,
    },
  } satisfies Credential.SessionOpened);
const refuse = () =>
  Response.json(
    { type: "bad_credentials", message: "Bad credentials" },
    { status: 401 },
  );

void test("a personal token: one POST /sessions at the account it names, and the session", async () => {
  const w = world(() => opened("ada"));
  assert.deepEqual(await signInWithToken("ada", TOKEN, w.deps), {
    kind: "session",
    session: SESSION,
    expiresAt: 1_900_000_000_000,
  });
  assert.deepEqual(w.calls, [
    { object: "a101", method: "POST", path: "/sessions", bearer: TOKEN },
  ]);
  assert.deepEqual(w.spent, ["auth session"]);
  assert.equal(w.charged(), 0);
});

void test("the name matches the account's login whatever its case", async () => {
  const w = world(() => opened("Ada"));
  const s = await signInWithToken("ada", TOKEN, w.deps);
  assert.equal(s.kind, "session");
});

void test("another account's token: its session is ended at once, and the name doesn't match", async () => {
  const w = world((c) =>
    c.path === "/sessions"
      ? opened("grace")
      : new Response(null, { status: 204 }),
  );
  assert.deepEqual(await signInWithToken("ada", TOKEN, w.deps), {
    kind: "refused",
  });
  assert.deepEqual(
    w.calls.map((c) => [c.method, c.path, c.bearer]),
    [
      ["POST", "/sessions", TOKEN],
      ["DELETE", "/sessions/current", SESSION],
    ],
  );
  assert.deepEqual(w.spent, ["auth session", "auth session end"]);
});

void test("refused by auth: the address is charged; over its limit, limited", async () => {
  const w = world(refuse, 1);
  assert.deepEqual(await signInWithToken("ada", TOKEN, w.deps), {
    kind: "refused",
  });
  assert.deepEqual(await signInWithToken("ada", TOKEN, w.deps), {
    kind: "limited",
  });
  assert.equal(w.charged(), 2);
});

void test("a token that names no account never reaches auth, and is charged to the address", async () => {
  const w = world(refuse);
  for (const token of ["secret", "", mint("r", 101)])
    assert.deepEqual(await signInWithToken("ada", token, w.deps), {
      kind: "refused",
    });
  assert.deepEqual(w.calls, []);
  assert.equal(w.charged(), 3);
});

void test("auth failing otherwise is the page's error, not a refusal", async () => {
  const w = world(() =>
    Response.json({ type: "internal", message: "boom" }, { status: 500 }),
  );
  await assert.rejects(signInWithToken("ada", TOKEN, w.deps));
  assert.equal(w.charged(), 0);
});
