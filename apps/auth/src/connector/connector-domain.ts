// The connector aspect's routes (routes.ts): codes, the token exchange, and the person's grants. A
// code or grant is managed only by the person themself (a person's seal: never an agent, and never a
// connector token, which can't grant or list connections) or by auth's service scope acting for
// them (consent, Settings → Connections). The exchange takes the code or refresh token as its bearer.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as ConnectorOps from "./connector-ops.ts";

const FORBIDDEN = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message: "Only the person themself",
  });

/** The person themself, by their own seal, or auth acting for them. */
function requirePersonOrAuth(access: Account.ContextAccess): void {
  const { caller, context } = access;
  const self = context.entity.accountId;
  if (caller.kind !== "claims") throw FORBIDDEN();
  const { claims } = caller.opened;
  if (claims.kind === "service") {
    if (
      caller.opened.iss !== "auth" ||
      claims.acting.kind !== "for" ||
      claims.acting.id !== self
    )
      throw FORBIDDEN();
    return;
  }
  if (claims.kind !== "user" || claims.id !== self) throw FORBIDDEN();
}

/** POST /connector/codes: the person approved a client; a one-use code for it. */
async function postCodes(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requirePersonOrAuth(access);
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

/** GET /connector/grants: the connections that stand. */
function getGrants(access: Account.ContextAccess): Response {
  requirePersonOrAuth(access);
  return AccountOps.json(ConnectorOps.grants(access.context, Date.now()));
}

/** DELETE /connector/grants/:id: end a connection and every token it issued. */
function deleteGrant(access: Account.ContextAccess, id: string): Response {
  requirePersonOrAuth(access);
  ConnectorOps.revoke(access.context, id, Date.now());
  return new Response(null, { status: 204 });
}

export { deleteGrant, getGrants, postCodes, postToken };
