// The device aspect's typed client (backend-client): web's /login/device form calls the person's
// Account with their web session's own text (`access.token`), not a seal, as POST /tokens/full does.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type { DeviceRequest } from "./device-ops.ts";

/** `POST /device/look`: the pending request a typed code names; 404 "No such code" otherwise. */
async function lookDevice(
  access: Client.AccountAccess,
  ref: Account.Ref,
  code: string,
): Promise<DeviceRequest> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/device/look",
    {
      json: { code },
    },
  );
  return response.json<DeviceRequest>();
}

/** `POST /device/approve`: gh's token made and held for its poll; the code and the token's name. */
async function approveDevice(
  access: Client.AccountAccess,
  ref: Account.Ref,
  code: string,
  repositories: "all" | readonly number[],
): Promise<{ readonly code: string; readonly tokenName: string }> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/device/approve",
    { json: { code, repositories } },
  );
  return response.json<{ code: string; tokenName: string }>();
}

/** `POST /device/deny`: the client is told access_denied. */
async function denyDevice(
  access: Client.AccountAccess,
  ref: Account.Ref,
  code: string,
): Promise<{ readonly code: string }> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/device/deny",
    {
      json: { code },
    },
  );
  return response.json<{ code: string }>();
}

export type { DeviceRequest };
export { approveDevice, denyDevice, lookDevice };
