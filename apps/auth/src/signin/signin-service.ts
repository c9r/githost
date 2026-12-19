// The signin aspect's typed service routes (backend-service), under /service/signin: what the
// sign-in page shows, the administrators' settings, invitations, and a person's linked identities.
// The fronts call them with a service claim for the person (`for` them, or `on` their seal:
// route-guard's personActedFor); an administrator's route
// asks that person's own Account whether they're one (the seal never says), then reads or writes D1.
import * as BillingStripe from "../billing/billing-stripe.ts";
import * as PlanConfig from "../plan/plan-config.ts";
import { Conflict, Refused, reads } from "@githost/directory/d1";
import { isUpgrading } from "../error-response.ts";
import {
  accountByLogin,
  accountsByIds,
  type DirectoryAccount,
} from "@githost/directory/read";
import { CLAIMS_MS } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { HttpError } from "@githost/lib/http-error";
import * as AccountClient from "../account/account-client.ts";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import {
  personActedFor,
  requireSignedInFor,
  type Caller,
} from "../route-guard.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import { randomToken, sha256b64url } from "./seal.ts";
import * as SignInOps from "./signin-ops.ts";
import * as Providers from "./providers.ts";

/** What a sign-in service route is handed: the Worker's env, the caller, the request's id. */
interface SignInAccess {
  readonly env: Env;
  readonly caller: Caller;
  readonly rid: string;
}

/** The providers on, with the names their buttons say. */
function providerList(env: Env): Service.SignInInfo["providers"] {
  return Providers.resolveAll(env).map((p) => ({
    id: p.provider,
    name: p.name,
  }));
}

/** The providers on, with the issuer each trusts: an identity is a way in only at its issuer. */
function enabledIssuers(
  env: Env,
): { readonly provider: Service.Provider; readonly issuer: string }[] {
  return Providers.resolveAll(env).map((p) => ({
    provider: p.provider,
    issuer: Providers.issuerOf(p),
  }));
}

/** The person a service claim acts for: 403 when it names none. */
function forOf(caller: Caller): number {
  const id = personActedFor(caller);
  if (id === undefined)
    throw new HttpError({ status: 403, message: "Forbidden" });
  return id;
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

/**
 * GET /service/site-admin: 204 when the account the claim acts for is a site administrator, 403
 * otherwise. For a front about to send another Worker an administrator's request (api's
 * /api/admin routes that repo serves): the seal says who, and only auth says what they may do.
 */
async function getSiteAdmin(access: SignInAccess): Promise<Response> {
  await requireSiteAdmin(access);
  return new Response(null, { status: 204 });
}

/** A restore's run id, as the engine names it. */
const RESTORE_ID = /^[0-9a-f-]{36}$/;

/**
 * POST /service/restore-seal: the principal seal a site administrator's restore from a backup writes
 * on (api's admin/instance-restore.ts, which checked with the engine that run `restore` is going and
 * was started by them): their seal, for api, auth and repo, for the minute, as a full credential's,
 * through a credential that names the restore, so what it writes is recorded as theirs. 403 when the
 * account the claim acts for isn't a site administrator (1); its login from the directory (1).
 */
async function postRestoreSeal(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  const accountId = await requireSiteAdmin(access);
  const body: unknown = await request.json().catch(() => undefined);
  const restore: unknown = Reflect.get(Object(body), "restore");
  if (typeof restore !== "string" || !RESTORE_ID.test(restore))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "{restore}: the run's id",
    });
  const account = (
    await accountsByIds(reads(access.env.directory), [accountId])
  ).get(accountId);
  if (account === undefined)
    throw new HttpError({ status: 404, message: "No such account" });
  const key = await importSigningKey(access.env.PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  const now = Date.now();
  const seal = await signClaims(
    key,
    {
      sub: {
        kind: "user",
        id: accountId,
        login: account.login,
        owner: null,
        chain: [],
        grantVersion: null,
        token: null,
        credential: { kind: "instance-restore", restore },
        session: null,
      },
      aud: ["api", "auth", "repo"],
      exp: now + CLAIMS_MS,
      rid: access.rid,
    },
    now,
  );
  return AccountOps.json({ seal });
}

/** GET /service/signin/info: what the sign-in page shows, to anyone. */
async function getInfo(access: SignInAccess): Promise<Response> {
  const settings = await SignInOps.readSettings(reads(access.env.signin));
  const info: Service.SignInInfo = {
    name: settings.name,
    join: settings.join,
    providers: providerList(access.env),
    claimOpen: settings.claimed === null,
    plans: PlanConfig.publicPlans(access.env),
    billing: BillingStripe.stripeConfig(access.env) !== undefined,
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
  const change = SignInOps.parsePolicy(await AccountOps.readJson(request));
  return AccountOps.json(
    await SignInOps.setPolicy(reads(access.env.signin), change),
  );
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
    await SignInOps.invite(reads(access.env.signin), body, admin, Date.now()),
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

/** A person who can sign in, by login (1 subrequest): 404 for an agent, an org or nobody. */
async function personByLogin(
  access: SignInAccess,
  login: string,
): Promise<DirectoryAccount> {
  const account = await accountByLogin(reads(access.env.directory), login);
  if (
    account === undefined ||
    account.type !== "User" ||
    account.revoked ||
    account.retiredAt !== undefined
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No person signs in here as " + login,
    });
  return account;
}

/**
 * POST /service/signin/links: a one-time sign-in link for an existing person, replacing any they
 * had. The code is the link's only secret: in the URL answered once, kept only as its hash. Whoever
 * opens it is that person from then on, so it takes a session the administrator signed in to: a
 * leaked token of theirs would otherwise be everyone, for good.
 */
async function postLink(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  requireSignedInFor(
    access.caller,
    "A sign-in link is made in a session you signed in to.",
  );
  const admin = await requireSiteAdmin(access);
  const body = SignInOps.parseLinkBody(await AccountOps.readJson(request));
  const person = await personByLogin(access, body.login);
  const code = randomToken();
  const now = Date.now();
  const link = await SignInOps.issueLink(reads(access.env.signin), {
    hash: await sha256b64url(code),
    account_id: person.id,
    created_by: admin,
    created_at: now,
    expires_at: now + body.hours * 3_600_000,
  });
  const answer: Service.SignInLink = {
    login: person.login,
    url:
      access.env.PUBLIC_ORIGIN.replace(/\/+$/, "") +
      "/signin/link?code=" +
      code,
    expiresAt: new Date(link.expires_at).toISOString(),
  };
  return AccountOps.json(answer, 201);
}

/** DELETE /service/signin/links/:login: revoke a person's sign-in link. */
async function deleteLink(
  access: SignInAccess,
  login: string,
): Promise<Response> {
  await requireSiteAdmin(access);
  const person = await personByLogin(access, login);
  if (!(await SignInOps.revokeLink(reads(access.env.signin), person.id)))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No sign-in link for " + person.login,
    });
  return new Response(null, { status: 204 });
}

/**
 * POST /service/signin/accounts/:login/identities: a site administrator restores a person's
 * identity from a backup (scripts/backup.ts), as it was linked: they sign in through their
 * provider as before, with no token or session carried over. 404 for no such person; 409 when the
 * identity signs in as someone else here, or the person has as many as they may. Administrators
 * (1), the person in the directory (1), signin (1).
 */
async function postAccountIdentity(
  access: SignInAccess,
  login: string,
  request: Request,
): Promise<Response> {
  await requireSiteAdmin(access);
  const body = SignInOps.parseIdentityRestoreBody(
    await AccountOps.readJson(request),
  );
  const person = await personByLogin(access, login);
  const now = Date.now();
  const refused = await SignInOps.linkAs(reads(access.env.signin), {
    provider: body.provider,
    issuer: body.issuer,
    subject: body.subject,
    accountId: person.id,
    email: body.email,
    createdAt: body.createdAt ?? now,
    lastUsedAt: body.lastUsedAt ?? null,
  });
  if (refused === "linked_other")
    throw new HttpError({
      status: 409,
      type: "linked_other",
      message: "That identity signs in as another account here",
    });
  if (refused === "linked_full")
    throw new HttpError({
      status: 409,
      type: "linked_full",
      message: "That person has as many linked identities as they may",
    });
  const answer: Service.IdentityRestored = {
    provider: body.provider,
    subject: body.subject,
    status: refused === null ? "linked" : "already",
  };
  return AccountOps.json(answer, refused === null ? 201 : 200);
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

/** GET /service/signin/accounts/:login/identities: a person's, for an administrator. */
async function getIdentitiesOf(
  access: SignInAccess,
  login: string,
): Promise<Response> {
  await requireSiteAdmin(access);
  const person = await personByLogin(access, login);
  const answer: Service.IdentityList = {
    identities: await SignInOps.identitiesOf(
      reads(access.env.signin),
      person.id,
    ),
  };
  return AccountOps.json(answer);
}

/**
 * DELETE /service/signin/identities/:provider/:subject: unlink one, never the last way in, in a
 * session the person signed in to: a leaked token mustn't take away how they get back in.
 */
async function deleteIdentity(
  access: SignInAccess,
  provider: string,
  subject: string,
): Promise<Response> {
  const accountId = requireSignedInFor(
    access.caller,
    "Unlinking a sign-in method takes a session you signed in to: sign out, then sign in with a provider.",
  );
  try {
    await SignInOps.unlink(
      reads(access.env.signin),
      accountId,
      { provider, subject },
      enabledIssuers(access.env),
    );
  } catch (error) {
    if (isUpgrading(error)) throw error;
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
  deleteIdentity,
  postAccountIdentity,
  deleteInvite,
  deleteLink,
  getSiteAdmin,
  postLink,
  postRestoreSeal,
  enabledIssuers,
  getIdentities,
  getIdentitiesOf,
  getInfo,
  getSettings,
  postInvite,
  putInstance,
  putSettings,
  requireSiteAdmin,
};
