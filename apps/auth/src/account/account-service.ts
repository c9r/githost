// The account aspect's service scope: POST /service/accounts, a new organization (its creator its
// first owner) or, for a site administrator, a person or an organization with no owner yet (a
// restore's). auth claims the login and id in the directory (D1, 1), then constructs the Account
// (1), which constructs its Tenant and Inbox in its own invocation. A person or an ownerless
// organization costs one more: the caller's Account says whether they administer.
import { Conflict, reads } from "@githost/directory/d1";
import { createAccount, TooManyMade } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import type { Caller } from "../route-guard.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import * as CapsClient from "../caps/caps-client.ts";
import * as AccountClient from "./account-client.ts";
import * as AccountOps from "./account-ops.ts";
import { MAX_BIO } from "./account.ts";
import { invalidLogin, validLogin } from "./names.ts";

/** Most characters of an account's display name (main's). */
const MAX_NAME = 200;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function parseBody(body: unknown): Service.AccountCreateBody {
  if (!AccountOps.isRecord(body)) throw invalid("The body must be an object");
  const { login, type, name, bio, ownerless } = body;
  if (typeof login !== "string" || !validLogin(login))
    throw invalid(
      invalidLogin(
        "login: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
        login,
      ),
    );
  if (type !== "User" && type !== "Organization")
    throw invalid("type: User or Organization");
  if (typeof name !== "string" || name.length > MAX_NAME)
    throw invalid("name: at most " + String(MAX_NAME) + " characters");
  if (bio !== undefined && (typeof bio !== "string" || bio.length > MAX_BIO))
    throw invalid("bio: at most " + String(MAX_BIO) + " characters");
  if (ownerless !== undefined && typeof ownerless !== "boolean")
    throw invalid("ownerless: true or false");
  if (ownerless === true && type !== "Organization")
    throw invalid("ownerless: an organization's only");
  return {
    login,
    type,
    name: name === "" ? login : name,
    bio,
    ownerless: ownerless === true,
  };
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

/**
 * The most organizations `creator` may have made and not deleted: the cap on their Account (an
 * administrator's raise, or the default), read with auth's own claim (1).
 */
async function organizationsCap(
  env: Env,
  rid: string,
  creator: number,
): Promise<number> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "caps",
    aud: ["auth"],
    acting: { for: creator },
    rid,
  });
  const view = await CapsClient.getCaps(
    { AccountDomain: env.AccountDomain, token },
    { accountId: creator },
  );
  return view.caps.organizations.cap;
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
  // A person, or an organization with no owner, only a site administrator makes.
  if (body.type === "User" || body.ownerless === true)
    await requireSiteAdmin(env, rid, creator);
  let id: number;
  try {
    // A person's organizations count against them while they last (docs/using/limits.md): each is
    // a payer of its own, with its own plan.
    const capped = body.type === "Organization" && body.ownerless !== true;
    const made = await createAccount(
      { reads: reads(env.directory), expected: DIRECTORY_MIGRATIONS.length },
      capped
        ? {
            login: body.login,
            type: body.type,
            creatorId: creator,
            maxByCreator: await organizationsCap(env, rid, creator),
          }
        : { login: body.login, type: body.type },
    );
    id = made.id;
  } catch (error) {
    if (error instanceof TooManyMade)
      throw new HttpError({
        status: 422,
        type: "too_many_organizations",
        message:
          "You've made " +
          String(error.max) +
          " organizations, as many as one person may on this githost: delete one you no longer " +
          "need, or ask a site administrator to raise the limit for you",
      });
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
          bio: body.bio,
          firstOwner: body.ownerless === true ? null : creator,
        }
      : {
          accountId: id,
          login: body.login,
          type: "User",
          name: body.name,
          bio: body.bio,
        },
  );
  const answer: Service.AccountCreated = { accountId: id, login: body.login };
  return AccountOps.json(answer, 201);
}

export { postAccounts };
