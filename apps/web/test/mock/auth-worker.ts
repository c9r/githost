// test/mock/auth.ts as a Worker beside web, for ui.test and the review serve (review-serve.ts):
// its types stripped, named like auth so web's AuthService and AccountDomain bindings reach it, and
// its answers from auth's own fixtures. One session (SESSION, as ada) and one personal token (TOKEN)
// work; any other is refused.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { mint } from "@githost/auth/credential";
import type * as Credential from "@githost/auth/credential";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import { ACCOUNT_FIXTURES } from "@githost/auth/fixtures/account";
import { RUNNER_FIXTURES } from "@githost/auth/fixtures/runner";
import type * as Runner from "@githost/auth/runner";
import type * as Account from "@githost/auth/account";
import type * as Service from "@githost/auth/service";
import type { startWorkers } from "../../../../scripts/workers.ts";

/** One Worker as scripts/workers.ts takes it. */
type WorkerOptions = Exclude<
  Parameters<typeof startWorkers>[0]["workers"][number],
  { dir: string }
>;

/** The session cookie the stand-in verifies, as ada (an administrator). */
export const SESSION = mint("s", 101);
/** ada's personal token: the stand-in opens SESSION for it at POST /sessions. */
export const TOKEN = mint("p", 101);

/** auth's verify answer for SESSION, from auth's fixtures, as ada. */
function verified(): Credential.Verified {
  const f = Object.values(CREDENTIAL_FIXTURES).find(
    (x) =>
      x.route === "/verify" &&
      x.caller.kind === "raw" &&
      x.caller.token === "session",
  );
  if (f === undefined || f.answer === null || !("principal" in f.answer))
    throw new Error("auth's fixtures have no session verify");
  return {
    ...f.answer,
    seal: "v2.seal",
    principal: { ...f.answer.principal, login: "ada" },
    viewer: { siteAdmin: true },
  };
}

/** ada's Account as she reads it herself (GET /), from auth's fixture of the account itself. */
function account(): Account.Val {
  return {
    ...ACCOUNT_FIXTURES.theAccountItselfSeesEverything.answer,
    accountId: 101,
    login: "ada",
    name: "Ada Lovelace",
    bio: "Writes the first programs.",
    siteAdmin: true,
    createdAt: Date.UTC(2026, 10, 1),
  };
}

/** ada's one runner, r1 ("laptop"), from auth's fixture of a person reading one of theirs. */
function runner(): Runner.View {
  return {
    ...RUNNER_FIXTURES.get.answer,
    createdBy: 101,
    createdAt: Date.UTC(2026, 10, 2),
    lastUsedAt: Date.UTC(2026, 11, 9, 11, 0),
  };
}

/** The stand-in auth Worker, answering `signIn` for the sign-in info. */
export function mockAuth(signIn: Service.SignInInfo): WorkerOptions {
  return {
    config: {
      name: "githost-auth",
      compatibilityDate: "2026-12-01",
      env: {
        VERIFIED: { type: "text", value: JSON.stringify(verified()) },
        SIGN_IN: { type: "text", value: JSON.stringify(signIn) },
        TOKEN: { type: "text", value: TOKEN },
        ACCOUNT: { type: "text", value: JSON.stringify(account()) },
        RUNNER: { type: "text", value: JSON.stringify(runner()) },
        OPENED: {
          type: "text",
          value: JSON.stringify({
            session: SESSION,
            expiresAt: Date.UTC(2030, 0, 1),
            account: { id: 101, login: "ada", type: "User" },
          }),
        },
      },
      exports: { AccountDomain: { type: "durable-object", storage: "sqlite" } },
      manifest: {
        mainModule: "auth.ts",
        modules: {
          "auth.ts": {
            type: "esm",
            contents: stripTypeScriptTypes(
              readFileSync(join(import.meta.dirname, "auth.ts"), "utf8"),
            ),
          },
        },
      },
    },
  };
}
