// The tree aspect's routes in the Account Domain (backend-routing): revoke, restore, and the
// creator's child records.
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

const invalidChild = (): HttpError =>
  new HttpError({
    status: 422,
    type: "invalid",
    message: "childId: an account id",
  });

/** POST /tree/children: record a child. */
async function postChild(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const childId = AccountOps.isRecord(body) ? body["childId"] : undefined;
  if (
    typeof childId !== "number" ||
    !Number.isSafeInteger(childId) ||
    childId <= 0
  )
    throw invalidChild();
  TreeOps.addChild(access, childId, Date.now());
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

export { deleteChild, postChild, postRestore, postRevoke };
