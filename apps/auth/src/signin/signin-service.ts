// The signin aspect's typed service routes (backend-service), under /service/signin: what the
// sign-in page shows, the administrators' settings, invitations, and a person's linked identities.
// The fronts call them with a service claim naming the person (`for`); an administrator's route
// asks that person's own Account whether they're one (the seal never says), then reads or writes D1.
import { Conflict, Refused, reads } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import * as AccountClient from "../account/account-client.ts";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import type { Caller } from "../route-guard.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import * as SignInOps from "./signin-ops.ts";
import * as Providers from "./providers.ts";

/** What a sign-in service route is handed: the Worker's env, the caller, the request's id. */
interface SignInAccess {
  readonly env: Env;
  readonly caller: Caller;
  readonly rid: string;
}

const PROVIDER_NAMES: Readonly<Record<Service.Provider, string>> = {
  github: "GitHub",
  google: "Google",
  oidc: "",
};

/** The provider secrets as the Worker holds them. */
function secretsOf(env: Env): Providers.Secrets {
  return {
    GITHUB_CLIENT_ID: env.GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: env.GITHUB_CLIENT_SECRET,
    GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET,
    OIDC_CLIENT_ID: env.OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET: env.OIDC_CLIENT_SECRET,
  };
}

/** The providers on, with the names their buttons say. */
function providerList(env: Env): Service.SignInInfo["providers"] {
  return Providers.enabled(secretsOf(env)).map((id) => ({
    id,
    name:
      id === "oidc"
        ? env.AUTH_OIDC_NAME === ""
          ? "Single sign-on"
          : env.AUTH_OIDC_NAME
        : PROVIDER_NAMES[id],
  }));
}

/** The providers on, with the issuer each trusts: an identity is a way in only at its issuer. */
function enabledIssuers(
  env: Env,
): { readonly provider: Service.Provider; readonly issuer: string }[] {
  return Providers.enabled(secretsOf(env)).map((provider) => ({
    provider,
    issuer:
      provider === "github"
        ? env.AUTH_GITHUB_URL === ""
          ? "https://github.com"
          : env.AUTH_GITHUB_URL
        : provider === "google"
          ? "https://accounts.google.com"
          : env.AUTH_OIDC_ISSUER,
  }));
}

/** The person a service claim acts for: 403 when it names none. */
function forOf(caller: Caller): number {
  if (caller.kind !== "claims")
    throw new HttpError({ status: 403, message: "Forbidden" });
  const { claims } = caller.opened;
  if (claims.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({ status: 403, message: "Forbidden" });
  return claims.acting.id;
}

/** The person the claim acts for, when they're a site administrator; 403 otherwise (1 subrequest). */
async function requireSiteAdmin(access: SignInAccess): Promise<number> {
  const accountId = forOf(access.caller);
  const token = await signService({
    keys: access.env.SERVICE_KEYS,
    purpose: "site-admin",
    aud: ["auth"],
    acting: { for: accountId },
    rid: access.rid,
  });
  const answer = await AccountClient.getSiteAdmin(
    { AccountDomain: access.env.AccountDomain, token },
    { accountId },
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 404)
      return { siteAdmin: false };
    throw error;
  });
  if (!answer.siteAdmin)
    throw new HttpError({
      status: 403,
      message: "Must be a site administrator",
    });
  return accountId;
}

/** GET /service/signin/info: what the sign-in page shows, to anyone. */
async function getInfo(access: SignInAccess): Promise<Response> {
  const settings = await SignInOps.readSettings(reads(access.env.signin));
  const info: Service.SignInInfo = {
    name: settings.name,
    join: settings.join,
    providers: providerList(access.env),
    claimOpen: settings.claimed === null,
    // Plans and billing come with the plan aspect.
    plans: null,
    billing: false,
  };
  return AccountOps.json(info);
}

/** GET /service/signin/settings: the policy, the name, the invitations and the claim. */
async function getSettings(access: SignInAccess): Promise<Response> {
  await requireSiteAdmin(access);
  const { settings, invites } = await SignInOps.readSettingsAndInvites(
    reads(access.env.signin),
  );
  const answer: Service.SignInSettings = {
    join: settings.join,
    domains: settings.domains,
    verifiedEmail: settings.verifiedEmail,
    name: settings.name,
    claimed: settings.claimed,
    invites,
    providers: providerList(access.env),
  };
  return AccountOps.json(answer);
}

/** PUT /service/signin/settings: set the join policy. */
async function putSettings(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  await requireSiteAdmin(access);
  const policy = SignInOps.parsePolicy(await AccountOps.readJson(request));
  await SignInOps.setPolicy(reads(access.env.signin), policy);
  return AccountOps.json(policy);
}

/** PUT /service/signin/instance: name the instance. */
async function putInstance(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  await requireSiteAdmin(access);
  const body = SignInOps.parseInstanceName(await AccountOps.readJson(request));
  await SignInOps.setInstanceName(reads(access.env.signin), body.name);
  return AccountOps.json(body);
}

/** POST /service/signin/invites: invite someone by email. */
async function postInvite(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  const admin = await requireSiteAdmin(access);
  const body = SignInOps.parseInviteBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await SignInOps.invite(
      reads(access.env.signin),
      body.email,
      admin,
      Date.now(),
    ),
    201,
  );
}

/** DELETE /service/signin/invites/:email: withdraw an unused invitation. */
async function deleteInvite(
  access: SignInAccess,
  email: string,
): Promise<Response> {
  await requireSiteAdmin(access);
  const normalized = SignInOps.normalizeEmail(email);
  if (normalized === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such invitation",
    });
  await SignInOps.withdrawInvite(reads(access.env.signin), normalized);
  return new Response(null, { status: 204 });
}

/** GET /service/signin/identities: the person's linked identities. */
async function getIdentities(access: SignInAccess): Promise<Response> {
  const accountId = forOf(access.caller);
  const answer: Service.IdentityList = {
    identities: await SignInOps.identitiesOf(
      reads(access.env.signin),
      accountId,
    ),
  };
  return AccountOps.json(answer);
}

/** DELETE /service/signin/identities/:provider/:subject: unlink one, never the last way in. */
async function deleteIdentity(
  access: SignInAccess,
  provider: string,
  subject: string,
): Promise<Response> {
  const accountId = forOf(access.caller);
  try {
    await SignInOps.unlink(
      reads(access.env.signin),
      accountId,
      { provider, subject },
      enabledIssuers(access.env),
    );
  } catch (error) {
    if (error instanceof Refused || error instanceof Conflict)
      throw new HttpError({
        status: 409,
        type: "changed",
        message: "Your identities changed meanwhile: try again",
      });
    throw error;
  }
  return new Response(null, { status: 204 });
}

export type { SignInAccess };
export {
  secretsOf,
  deleteIdentity,
  deleteInvite,
  enabledIssuers,
  getIdentities,
  getInfo,
  getSettings,
  postInvite,
  putInstance,
  putSettings,
  requireSiteAdmin,
};
