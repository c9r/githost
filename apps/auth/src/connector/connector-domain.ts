// The connector aspect's routes (routes.ts): codes, the token exchange, and the person's grants. A
// code or grant is managed only by auth's service scope acting for the person (consent, Settings →
// Connections), which it does for a person signed in on the web: no token of any kind, full,
// fine-grained, an agent's or a connector's, grants or lists connections. The exchange takes the
// code or refresh token as its bearer, and a client gives back its own token the same way.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as ConnectorOps from "./connector-ops.ts";

const FORBIDDEN = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message: "Only the person, signed in, through auth's own pages",
  });

/** Auth acting for the person. */
function requireAuthForPerson(access: Account.ContextAccess): void {
  const { caller, context } = access;
  if (caller.kind !== "claims") throw FORBIDDEN();
  const { claims } = caller.opened;
  if (
    claims.kind !== "service" ||
    caller.opened.iss !== "auth" ||
    claims.acting.kind !== "for" ||
    claims.acting.id !== context.entity.accountId
  )
    throw FORBIDDEN();
}

/** POST /connector/codes: the person approved a client; a one-use code for it. */
async function postCodes(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireAuthForPerson(access);
  const body = ConnectorOps.parseCodeBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await ConnectorOps.issueCode(access.context, body, Date.now()),
    201,
  );
}

/** POST /connector/token: a code or refresh token (the bearer) to the next pair. */
async function postToken(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller } = access;
  if (caller.kind !== "raw")
    throw new HttpError({
      status: 400,
      type: "invalid_grant",
      message: "unknown code",
    });
  const body = ConnectorOps.parseTokenBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await ConnectorOps.exchange(
      access.context,
      caller.credential,
      body,
      Date.now(),
    ),
  );
}

/** POST /connector/revoke: a client gives back its access or refresh token (the bearer). */
async function postRevoke(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller } = access;
  const body = ConnectorOps.parseRevokeBody(await AccountOps.readJson(request));
  if (caller.kind === "raw")
    await ConnectorOps.giveBack(
      access.context,
      caller.credential,
      body,
      Date.now(),
    );
  return new Response(null, { status: 204 });
}

/** GET /connector/grants: the connections that stand. */
function getGrants(access: Account.ContextAccess): Response {
  requireAuthForPerson(access);
  return AccountOps.json(ConnectorOps.grants(access.context, Date.now()));
}

/** DELETE /connector/grants/:id: end a connection and every token it issued. */
function deleteGrant(access: Account.ContextAccess, id: string): Response {
  requireAuthForPerson(access);
  ConnectorOps.revoke(access.context, id, Date.now());
  return new Response(null, { status: 204 });
}

export { deleteGrant, getGrants, postCodes, postRevoke, postToken };
