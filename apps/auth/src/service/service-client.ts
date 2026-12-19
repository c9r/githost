// auth's service scope's typed client: the /service routes, through the AuthService binding (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Credential from "../credential/credential.ts";
import type * as Service from "./service.ts";
import type * as Rate from "@githost/lib/ratelimit";

/** `POST /service/credentials/verify`: a raw credential (a token, a session cookie's token, an OAuth bearer) to a principal seal for `aud`: the front's one call for who is asking. */
async function verifyCredential(
  access: Client.ServiceAccess,
  body: Credential.ServiceVerifyBody,
): Promise<Credential.Verified> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/credentials/verify",
    { json: body },
  );
  return response.json<Credential.Verified>();
}

/**
 * `POST /service/rate/charge`: charge a request served on a cached seal to its account (git's,
 * which holds no Account binding); the rate state. 401 once the credential no longer stands.
 */
async function chargeSeal(
  access: Client.ServiceAccess,
  body: { readonly meter: Rate.Meter; readonly credential: string },
): Promise<Rate.State> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/rate/charge",
    { json: body },
  );
  return response.json<Rate.State>();
}

/**
 * `POST /service/credential/leaked`: repo's leaked credentials, ended at the account its claim acts
 * for (S(repo, leaked) for that account): what ended, and how many hashes named nothing live.
 */
async function endLeaked(
  access: Client.ServiceAccess,
  body: Credential.LeakedBody,
): Promise<Credential.LeakedResult> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/credential/leaked",
    { json: body },
  );
  return response.json<Credential.LeakedResult>();
}

/** `POST /service/acceptance/agents`: the acceptance interface's new agent and its token. */
async function createAcceptanceAgent(
  access: Client.ServiceAccess,
  body: Service.AcceptanceAgentBody,
): Promise<Service.AcceptanceAgent> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/acceptance/agents",
    { json: body },
  );
  return response.json<Service.AcceptanceAgent>();
}

/** `GET /service/signin/info`: what the sign-in page shows. */
async function getSignInInfo(
  access: Client.ServiceAccess,
): Promise<Service.SignInInfo> {
  const response = await Client.callService(
    access,
    "GET",
    "/service/signin/info",
    null,
  );
  return response.json<Service.SignInInfo>();
}

/** `GET /service/signin/settings`: the sign-in settings: administrators. */
async function getSignInSettings(
  access: Client.ServiceAccess,
): Promise<Service.SignInSettings> {
  const response = await Client.callService(
    access,
    "GET",
    "/service/signin/settings",
    null,
  );
  return response.json<Service.SignInSettings>();
}

/** `PUT /service/signin/settings`: set the join policy: administrators. */
async function setSignInPolicy(
  access: Client.ServiceAccess,
  body: Service.SignInPolicyChange,
): Promise<Service.SignInPolicy> {
  const response = await Client.callService(
    access,
    "PUT",
    "/service/signin/settings",
    { json: body },
  );
  return response.json<Service.SignInPolicy>();
}

/** `PUT /service/signin/instance`: name the instance: administrators. */
async function setInstanceName(
  access: Client.ServiceAccess,
  body: Service.InstanceName,
): Promise<Service.InstanceName> {
  const response = await Client.callService(
    access,
    "PUT",
    "/service/signin/instance",
    { json: body },
  );
  return response.json<Service.InstanceName>();
}

/** `POST /service/signin/invites`: invite someone by email: administrators. */
async function createInvite(
  access: Client.ServiceAccess,
  body: Service.InviteBody,
): Promise<Service.Invite> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/signin/invites",
    { json: body },
  );
  return response.json<Service.Invite>();
}

/** `DELETE /service/signin/invites/:email`: withdraw an unused invitation: administrators. */
async function deleteInvite(
  access: Client.ServiceAccess,
  email: string,
): Promise<void> {
  await Client.callService(
    access,
    "DELETE",
    "/service/signin/invites/" + segment(email),
    null,
  );
}

/** `POST /service/signin/links`: a one-time sign-in link for an existing person: administrators. */
async function createSignInLink(
  access: Client.ServiceAccess,
  body: Service.SignInLinkBody,
): Promise<Service.SignInLink> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/signin/links",
    { json: body },
  );
  return response.json<Service.SignInLink>();
}

/** `DELETE /service/signin/links/:login`: revoke a person's sign-in link: administrators. */
async function deleteSignInLink(
  access: Client.ServiceAccess,
  login: string,
): Promise<void> {
  await Client.callService(
    access,
    "DELETE",
    "/service/signin/links/" + segment(login),
    null,
  );
}

/**
 * `GET /service/site-admin`: resolves when the account the claim acts for is a site administrator;
 * an HttpError 403 when not. One subrequest.
 */
async function checkSiteAdmin(access: Client.ServiceAccess): Promise<void> {
  await Client.callService(access, "GET", "/service/site-admin", null);
}

/**
 * `POST /service/restore-seal`: the principal seal a site administrator's restore writes on, for run
 * `restore` (apps/api/src/admin/instance-restore.ts): 403 when the account the claim acts for isn't a
 * site administrator. One subrequest.
 */
async function restoreSeal(
  access: Client.ServiceAccess,
  body: { readonly restore: string },
): Promise<string> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/restore-seal",
    { json: body },
  );
  return (await response.json<{ seal: string }>()).seal;
}

/**
 * `POST /service/signin/accounts/:login/identities`: a person's identity restored from a backup:
 * administrators.
 */
async function restoreIdentity(
  access: Client.ServiceAccess,
  login: string,
  body: Service.IdentityRestoreBody,
): Promise<Service.IdentityRestored> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/signin/accounts/" + segment(login) + "/identities",
    { json: body },
  );
  return response.json<Service.IdentityRestored>();
}

/** `GET /service/signin/identities`: the signed-in person's linked identities. */
async function listIdentities(
  access: Client.ServiceAccess,
): Promise<Service.IdentityList> {
  const response = await Client.callService(
    access,
    "GET",
    "/service/signin/identities",
    null,
  );
  return response.json<Service.IdentityList>();
}

/** `GET /service/signin/accounts/:login/identities`: a person's identities: administrators. */
async function listIdentitiesOf(
  access: Client.ServiceAccess,
  login: string,
): Promise<Service.IdentityList> {
  const response = await Client.callService(
    access,
    "GET",
    "/service/signin/accounts/" + segment(login) + "/identities",
    null,
  );
  return response.json<Service.IdentityList>();
}

/** `DELETE /service/signin/identities/:provider/:subject`: unlink an identity, unless it's the last way in. */
async function unlinkIdentity(
  access: Client.ServiceAccess,
  provider: string,
  subject: string,
): Promise<void> {
  await Client.callService(
    access,
    "DELETE",
    "/service/signin/identities/" + segment(provider) + "/" + segment(subject),
    null,
  );
}

/** `POST /service/accounts`: a new organization, or for an administrator a person. */
async function registerAccount(
  access: Client.ServiceAccess,
  body: Service.AccountCreateBody,
): Promise<Service.AccountCreated> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/accounts",
    { json: body },
  );
  return response.json<Service.AccountCreated>();
}

/** `GET /service/oauth/request`: the authorization request the consent page shows. */
async function getOAuthRequest(
  access: Client.ServiceAccess,
  q: { readonly req: string },
): Promise<Service.OAuthRequest> {
  const response = await Client.callService(
    access,
    "GET",
    "/service/oauth/request" + query(q),
    null,
  );
  return response.json<Service.OAuthRequest>();
}

/** `POST /service/oauth/consent`: approve or deny; the answer is where to send the browser. */
async function consentOAuth(
  access: Client.ServiceAccess,
  body: Service.OAuthConsent,
): Promise<Service.OAuthRedirect> {
  const response = await Client.callService(
    access,
    "POST",
    "/service/oauth/consent",
    { json: body },
  );
  return response.json<Service.OAuthRedirect>();
}

/** `GET /service/connections`: the OAuth clients the person has authorized. */
async function listConnections(
  access: Client.ServiceAccess,
): Promise<Service.ConnectionList> {
  const response = await Client.callService(
    access,
    "GET",
    "/service/connections",
    null,
  );
  return response.json<Service.ConnectionList>();
}

/** `DELETE /service/connections/:id`: disconnect a client. */
async function disconnect(
  access: Client.ServiceAccess,
  id: string,
): Promise<void> {
  await Client.callService(
    access,
    "DELETE",
    "/service/connections/" + segment(id),
    null,
  );
}

export {
  endLeaked,
  chargeSeal,
  createAcceptanceAgent,
  verifyCredential,
  getSignInInfo,
  getSignInSettings,
  setSignInPolicy,
  setInstanceName,
  createInvite,
  deleteInvite,
  createSignInLink,
  deleteSignInLink,
  checkSiteAdmin,
  restoreSeal,
  listIdentities,
  listIdentitiesOf,
  unlinkIdentity,
  restoreIdentity,
  registerAccount,
  getOAuthRequest,
  consentOAuth,
  listConnections,
  disconnect,
};
