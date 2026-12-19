// The goal aspect's typed client (backend-client): one function per route in routes.ts, each one
// subrequest. The caller passes the credential the route accepts as `access.token`.
import * as Client from "../client.ts";
import { query } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Goal from "./goal.ts";

/** A body as its sender had it from a caller: the route checks it (goal-ops.ts's parsers). */
type Unchecked = Readonly<Record<string, unknown>>;

/** `GET /goal`: its goal, the last call on one, and whether the caller may call it. */
async function getGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Goal.View> {
  const response = await Client.callAccount(access, ref, "GET", "/goal", null);
  return response.json<Goal.View>();
}

/** `PUT /goal`: set it anew, or clear it (null). */
async function setGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.SetBody | { readonly goal: Unchecked | null },
): Promise<Goal.View> {
  const response = await Client.callAccount(access, ref, "PUT", "/goal", {
    json: body,
  });
  return response.json<Goal.View>();
}

/** `GET /goal/history`: who set, claimed and called its goals, newest first. */
async function goalHistory(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly before: number | null;
    readonly limit: number | null;
  },
): Promise<Goal.History> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/goal/history" + query(q),
    null,
  );
  return response.json<Goal.History>();
}

/** `POST /goal/claim`: the agent itself says its goal is done. */
async function claimGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.ClaimBody | Unchecked,
): Promise<Goal.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/goal/claim",
    { json: body },
  );
  return response.json<Goal.View>();
}

/** `POST /goal/calls`: its supervisor calls it done or not yet. */
async function callGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.CallBody | Unchecked,
): Promise<Goal.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/goal/calls",
    { json: body },
  );
  return response.json<Goal.View>();
}

/** `POST /goal/turn`: the agent's own turn ended; its goal as it stands. */
async function endTurn(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.TurnBody,
): Promise<Goal.Turn> {
  const response = await Client.callAccount(access, ref, "POST", "/goal/turn", {
    json: body,
  });
  return response.json<Goal.Turn>();
}

/** `POST /goal/rest`: the agent rests, its goal unmet. */
async function restOnGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.RestBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/goal/rest", { json: body });
}

export {
  callGoal,
  claimGoal,
  endTurn,
  getGoal,
  goalHistory,
  restOnGoal,
  setGoal,
};
