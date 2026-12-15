// The account aspect's service scope: POST /service/accounts, a new organization (its creator its
// first owner) or, for a site administrator, a person. auth claims the login and id in the
// directory (D1, 1), then constructs the Account (1), which constructs its Tenant and Inbox in its
// own invocation. A person costs one more: the caller's Account says whether they administer.
import { Conflict, reads } from "@githost/directory/d1";
import { createAccount } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import type { Caller } from "../route-guard.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import * as AccountClient from "./account-client.ts";
import * as AccountOps from "./account-ops.ts";
import { invalidLogin, validLogin } from "./names.ts";

/** Most characters of an account's display name (main's). */
const MAX_NAME = 200;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function parseBody(body: unknown): Service.AccountCreateBody {
  if (!AccountOps.isRecord(body)) throw invalid("The body must be an object");
  const { login, type, name } = body;
  if (typeof login !== "string" || !validLogin(login))
    throw invalid(
      invalidLogin(
        "login: letters, digits, '.', '_' and '-', at most 39, starting with a letter or digit",
        login,
      ),
    );
  if (type !== "User" && type !== "Organization")
    throw invalid("type: User or Organization");
  if (typeof name !== "string" || name.length > MAX_NAME)
    throw invalid("name: at most " + String(MAX_NAME) + " characters");
  return { login, type, name: name === "" ? login : name };
}

/**
 * The person the front acts for: a service claim `for` them, or `on` their seal. A session's
 * token never creates an account, which outlasts it; nor does a fine-grained token, which is
 * narrower than the account it would make (an organization it owns, or a user a site
 * administrator's token would make).
 */
function creatorOf(caller: Caller): number {
  if (caller.kind === "claims" && caller.opened.claims.kind === "service") {
    const { acting } = caller.opened.claims;
    if (acting.kind === "for") return acting.id;
    if (
      acting.kind === "on" &&
      acting.claims.kind === "user" &&
      acting.claims.session === null &&
      acting.claims.token === null
    )
      return acting.claims.id;
  }
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "An account is created for a signed-in person or with a full-access token",
  });
}

async function requireSiteAdmin(
  env: Env,
  rid: string,
  accountId: number,
): Promise<void> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "site-admin",
    aud: ["auth"],
    acting: { for: accountId },
    rid,
  });
  const answer = await AccountClient.getSiteAdmin(
    { AccountDomain: env.AccountDomain, token },
    { accountId },
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  });
  if (answer === null || !answer.siteAdmin)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Must be a site administrator",
    });
}

/** POST /service/accounts: the account made, its id and login. */
async function postAccounts(
  env: Env,
  caller: Caller,
  request: Request,
  rid: string,
): Promise<Response> {
  const body = parseBody(await AccountOps.readJson(request));
  const creator = creatorOf(caller);
  if (body.type === "User") await requireSiteAdmin(env, rid, creator);
  let id: number;
  try {
    const made = await createAccount(
      { reads: reads(env.directory), expected: DIRECTORY_MIGRATIONS.length },
      { login: body.login, type: body.type },
    );
    id = made.id;
  } catch (error) {
    if (!(error instanceof Conflict)) throw error;
    throw new HttpError({
      status: 422,
      type: "already_exists",
      message: "Login is taken",
    });
  }
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "create",
    aud: ["auth"],
    acting: { for: id },
    rid,
  });
  await AccountClient.createAccount(
    { AccountDomain: env.AccountDomain, token },
    { accountId: id },
    body.type === "Organization"
      ? {
          accountId: id,
          login: body.login,
          type: "Organization",
          name: body.name,
          firstOwner: creator,
        }
      : { accountId: id, login: body.login, type: "User", name: body.name },
  );
  const answer: Service.AccountCreated = { accountId: id, login: body.login };
  return AccountOps.json(answer, 201);
}

export { postAccounts };
