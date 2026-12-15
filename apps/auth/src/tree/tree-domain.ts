// The tree aspect's routes in the Account Domain (backend-routing): revoke, restore, retire, and
// the creator's child records.
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import { HttpError } from "@githost/lib/http-error";
import * as TreeOps from "./tree-ops.ts";

/** POST /revoke: this account and the agents it made. */
async function postRevoke(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await TreeOps.revoke(access, Date.now()));
}

/** POST /restore: a revoked agent, that agent only, with a new token shown once. */
async function postRestore(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await TreeOps.restore(access, Date.now()));
}

/** POST /retire: an agent ends for good; its hand-back runs after (202). */
async function postRetire(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const reason = AccountOps.isRecord(body) ? body["reason"] : undefined;
  if (reason !== null && reason !== undefined && typeof reason !== "string")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "reason: why, or null",
    });
  await TreeOps.retire(access, Date.now());
  return new Response(null, { status: 202 });
}

/** POST /tree/rechain: a retired creator's child moves up. */
async function postRechain(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = TreeOps.parseRechain(await AccountOps.readJson(request));
  await TreeOps.rechain(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /tree/narrow: the creator's grant narrowed; this agent keeps what lies within it. */
async function postNarrow(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = TreeOps.parseNarrow(await AccountOps.readJson(request));
  await TreeOps.narrow(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** PUT /creator: adopt the agent (TreeOps.adopt). */
async function putCreator(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = TreeOps.parseCreator(await AccountOps.readJson(request));
  return AccountOps.json(await TreeOps.adopt(access, body, Date.now()));
}

const invalidChild = (): HttpError =>
  new HttpError({
    status: 422,
    type: "invalid",
    message: "childId: an account id; tokenId: the token that made it, or null",
  });

/** POST /tree/children: record a child. */
async function postChild(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const childId = AccountOps.isRecord(body) ? body["childId"] : undefined;
  const tokenId = AccountOps.isRecord(body) ? body["tokenId"] : undefined;
  if (
    typeof childId !== "number" ||
    !Number.isSafeInteger(childId) ||
    childId <= 0 ||
    (tokenId !== null && typeof tokenId !== "string")
  )
    throw invalidChild();
  const version = AccountOps.isRecord(body) ? body["grantVersion"] : undefined;
  if (
    version !== undefined &&
    (typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 0)
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "grantVersion: a grant's version, or absent",
    });
  TreeOps.addChild(
    access,
    { childId, tokenId, grantVersion: version },
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/** POST /tree/making: a child this agent is making, checked, recorded and given its budget. */
async function postMaking(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = TreeOps.parseMaking(await AccountOps.readJson(request));
  return AccountOps.json(await TreeOps.startMaking(access, body, Date.now()));
}

/** DELETE /tree/making/:id: a child that wasn't made; 404 when it isn't recorded. */
function deleteMaking(access: Account.ContextAccess, id: string): Response {
  const childId = Number(id);
  if (!Number.isSafeInteger(childId) || childId <= 0) throw invalidChild();
  if (!TreeOps.cancelMaking(access, childId, Date.now()))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return new Response(null, { status: 204 });
}

/** DELETE /tree/children/:id: drop a child; 404 when it isn't one. */
function deleteChild(access: Account.ContextAccess, id: string): Response {
  const childId = Number(id);
  if (!Number.isSafeInteger(childId) || childId <= 0) throw invalidChild();
  if (!TreeOps.dropChild(access, childId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return new Response(null, { status: 204 });
}

export {
  putCreator,
  deleteChild,
  deleteMaking,
  postChild,
  postMaking,
  postNarrow,
  postRechain,
  postRestore,
  postRetire,
  postRevoke,
};
