// The OAuth service routes (routes.ts SERVICE_ROUTES): web's consent page and Settings → Connections,
// for the signed-in person its service claim acts for. The sealed request is what /oauth/authorize
// made (oauth-public.ts); a code is made at the person's Account and goes back on the client's
// redirect. The person's Account holds the grants, reached under auth's own claim for them.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type * as Client from "../client.ts";
import * as ConnectorClient from "../connector/connector-client.ts";
import { personActedFor, requireSignedInFor } from "../route-guard.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import { unseal } from "../signin/seal.ts";
import type { SignInAccess } from "../signin/signin-service.ts";
import {
  REQUEST_SEAL,
  back,
  issuerOf,
  type SealedRequest,
} from "./oauth-public.ts";

const expired = (): HttpError =>
  new HttpError({
    status: 410,
    type: "expired",
    message: "This request has expired: start connecting again from the client",
  });

/** The person a service claim acts for: 403 when it names none. */
function forOf(access: SignInAccess): number {
  const id = personActedFor(access.caller);
  if (id === undefined)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Forbidden",
    });
  return id;
}

const strings = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items: unknown[] = value;
  return items.every((v) => typeof v === "string")
    ? items.flatMap((v) => (typeof v === "string" ? [v] : []))
    : undefined;
};

/** The sealed request, opened: undefined when it's expired, forged or not one. */
async function opened(
  access: SignInAccess,
  sealed: string | null,
): Promise<SealedRequest | undefined> {
  const value = await unseal(
    access.env.AUTH_SEAL_KEYS,
    REQUEST_SEAL,
    sealed ?? undefined,
    Date.now(),
  );
  if (value === undefined) return undefined;
  const {
    clientId,
    clientName,
    redirectUri,
    scopes,
    resource,
    challenge,
    state,
  } = value;
  const scopeList = strings(scopes);
  if (
    typeof clientId !== "string" ||
    typeof clientName !== "string" ||
    typeof redirectUri !== "string" ||
    scopeList === undefined ||
    typeof resource !== "string" ||
    typeof challenge !== "string" ||
    (state !== null && typeof state !== "string")
  )
    return undefined;
  return {
    clientId,
    clientName,
    redirectUri,
    scopes: scopeList,
    resource,
    challenge,
    state,
  };
}

/** GET /service/oauth/request?req=: what the consent page shows (never the PKCE challenge). */
async function getRequest(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  forOf(access);
  const sealed = await opened(
    access,
    new URL(request.url).searchParams.get("req"),
  );
  if (sealed === undefined) throw expired();
  const view: Service.OAuthRequest = {
    clientId: sealed.clientId,
    clientName: sealed.clientName,
    redirectUri: sealed.redirectUri,
    scopes: sealed.scopes,
    resource: sealed.resource,
  };
  return AccountOps.json(view);
}

function parseConsent(body: unknown): Service.OAuthConsent {
  if (!AccountOps.isRecord(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected {request, approve}",
    });
  const { request, approve } = body;
  if (typeof request !== "string" || typeof approve !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "request: the sealed request; approve: true or false",
    });
  return { request, approve };
}

/** auth's claim for the person, for their Account's connector routes. */
async function forPerson(
  access: SignInAccess,
  accountId: number,
  purpose: "consent" | "connections",
): Promise<Client.AccountAccess> {
  const token = await signService({
    keys: access.env.SERVICE_KEYS,
    purpose,
    aud: ["auth"],
    acting: { for: accountId },
    rid: access.rid,
  });
  return { AccountDomain: access.env.AccountDomain, token };
}

/**
 * POST /service/oauth/consent: the person approves or declines. Approval takes a session they signed
 * in to, since the app acts as them after any token is revoked; anyone may decline. It makes a one-use
 * code at their Account (1); either way the answer is where to send the browser, back to the client.
 */
async function postConsent(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  const accountId = forOf(access);
  const consent = parseConsent(await AccountOps.readJson(request));
  const sealed = await opened(access, consent.request);
  if (sealed === undefined) throw expired();
  const iss = issuerOf(access.env);
  if (!consent.approve) {
    const declined: Service.OAuthRedirect = {
      location: back(
        sealed.redirectUri,
        {
          error: "access_denied",
          error_description: "the person declined",
          state: sealed.state,
        },
        iss,
      ),
    };
    return AccountOps.json(declined);
  }
  requireSignedInFor(
    access.caller,
    "Connecting an app takes a session you signed in to: sign out, sign in with a provider, and connect again.",
  );
  const code = await ConnectorClient.createConnectorCode(
    await forPerson(access, accountId, "consent"),
    { accountId },
    {
      clientId: sealed.clientId,
      clientName: sealed.clientName,
      redirectUri: sealed.redirectUri,
      scopes: sealed.scopes,
      resource: sealed.resource,
      codeChallenge: sealed.challenge,
    },
  );
  const approved: Service.OAuthRedirect = {
    location: back(
      sealed.redirectUri,
      { code: code.code, state: sealed.state },
      iss,
    ),
  };
  return AccountOps.json(approved);
}

/** GET /service/connections: the clients the person has authorized (1). */
async function getConnections(access: SignInAccess): Promise<Response> {
  const accountId = forOf(access);
  return AccountOps.json(
    await ConnectorClient.listConnectorGrants(
      await forPerson(access, accountId, "connections"),
      { accountId },
    ),
  );
}

/** DELETE /service/connections/:id: disconnect a client, ending its tokens (1). */
async function deleteConnection(
  access: SignInAccess,
  id: string,
): Promise<Response> {
  const accountId = forOf(access);
  await ConnectorClient.revokeConnectorGrant(
    await forPerson(access, accountId, "connections"),
    { accountId },
    id,
  );
  return new Response(null, { status: 204 });
}

export { deleteConnection, getConnections, getRequest, postConsent };
